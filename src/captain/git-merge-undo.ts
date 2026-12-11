import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { refKind } from "./git-refinery.js";
import { mayWrite } from "./kernel.js";
import { writerState } from "./merge-writer.js";
import type { CaptainStore } from "./store.js";
import type { MergeInFlight } from "./store-merges.js";
import type { MissionRecord } from "./types.js";

/** What `undoMerge` did to the integration branch. */
export type MergeUndo = { outcome: "undone" } | { outcome: "nothing" } | { outcome: "left"; reason: string };

/**
 * One merge in flight that a step found: settled (undone, nothing on the branch, or left and logged), or
 * skipped and kept because its writer still runs or /proc can't tell (never undo a merge not proven orphaned).
 */
export type MergeRecovery = (MergeUndo | { outcome: "skipped"; reason: string }) & { sliceId: string };

function tryGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: res.status === 0, stdout: (res.stdout ?? "").trim(), stderr: (res.stderr ?? "").trim() };
}

/**
 * Undoes the merge `row` started: resets the integration branch to `row.preHead`, but only while its tip is
 * that merge, a commit whose parents are exactly `[preHead, sliceHead]`, checked out in the integration
 * worktree, and only when `kernel.mayWrite` allows the ref. A tip still at `preHead` has nothing to undo.
 * Any other tip moved on (another merge landed on top), so the branch is left alone and the reason returned.
 * The reset discards uncommitted tracked edits in the integration worktree, as the old `HEAD~1` reset did.
 */
export function undoMerge(mission: MissionRecord, row: MergeInFlight): MergeUndo {
  const left = (reason: string): MergeUndo => ({ outcome: "left", reason });
  const dir = mission.integrationDir;
  const branch = mission.integrationBranch;
  if (!fs.existsSync(dir)) return left(`the integration worktree ${dir} is missing`);
  const checkedOut = tryGit(dir, ["symbolic-ref", "-q", "HEAD"]).stdout;
  if (checkedOut !== `refs/heads/${branch}`) {
    return left(`the integration worktree has ${checkedOut || "a detached HEAD"} checked out, not ${branch}`);
  }
  const tip = tryGit(dir, ["rev-parse", "HEAD"]).stdout;
  if (tip === row.preHead) return { outcome: "nothing" };
  const parents = tryGit(dir, ["rev-parse", `${tip}^@`]).stdout.split("\n");
  if (parents.join(" ") !== `${row.preHead} ${row.sliceHead}`) {
    return left(
      `${branch} moved on to ${tip}, which is not the merge of ${row.sliceHead} onto ${row.preHead}`,
    );
  }
  const kind = refKind(mission, branch);
  if (kind !== "integration" || !mayWrite(kind)) return left(`Captain may not write ${branch} (${kind})`);
  const reset = tryGit(dir, ["reset", "--hard", row.preHead]);
  if (!reset.ok) return left(`git reset --hard ${row.preHead} failed: ${reset.stderr || reset.stdout}`);
  return { outcome: "undone" };
}

/**
 * Settles every merge of the mission that was started and never recorded, unless its writer process still
 * runs on this boot (another run's live merge, mid post-merge checks) or /proc can't tell: those rows are
 * skipped and kept, never undone. Otherwise the writer died between
 * `git merge` and `markSliceIntegrated` (the post-merge checks included) or between a refused record and its
 * undo. Runs at the start of each step, ended missions included, before anything is decided. Each such merge
 * is undone while the tip is still it; a slice that may still merge merges again later in the step. A merge
 * the tip moved past stays, recorded as event `merge.left` and returned here for the run to print.
 */
export function recoverMerges(
  store: CaptainStore,
  slug: string,
  at: number,
  proc = "/proc",
): MergeRecovery[] {
  const mission = store.getMission(slug);
  if (!mission) return [];
  const out: MergeRecovery[] = [];
  for (const row of store.merges.list(slug)) {
    const writer = writerState(row.writer, proc);
    if (writer.state !== "gone") {
      out.push({ outcome: "skipped", reason: writer.why, sliceId: row.sliceId });
      continue;
    }
    // A recorded merge clears its row in the same transaction, so this is only a guard: never undo it.
    const recorded = store.getSlice(slug, row.sliceId)?.status === "integrated";
    const undo: MergeUndo = recorded ? { outcome: "nothing" } : undoMerge(mission, row);
    store.merges.settle(row, undo, at);
    out.push({ ...undo, sliceId: row.sliceId });
  }
  return out;
}

/**
 * The merge `row` made can't be recorded: the integration tip isn't `mergeSha` any more, or another run
 * settled its row. Undoes it while the tip is still it, then releases the slice. A branch back at the pre-merge
 * head holds nothing of it, so the slice goes back to `completed`; any other tip may still hold it, so the
 * slice blocks (with a card) and event `merge.left` records why. Returns the reason: the step escalates it
 * as a refused merge, so a judge or you decide whether it merges again.
 */
export function releaseLostMerge(
  store: CaptainStore,
  mission: MissionRecord,
  row: MergeInFlight,
  why: string,
): string {
  const undo = undoMerge(mission, row);
  const held = undo.outcome === "left";
  const reason = held
    ? `${why}; the merge was not recorded and may stay on the branch: ${undo.reason}`
    : `${why}; the merge was not recorded and the integration branch holds none of it, so it waits for a retry to merge it again`;
  const released = store.releaseSlice(mission.slug, row.sliceId, reason, held ? "blocked" : "completed");
  if (held || !released.ok) store.merges.settle(row, undo, Date.now());
  return released.ok ? reason : `${reason}; ${released.reason}`;
}
