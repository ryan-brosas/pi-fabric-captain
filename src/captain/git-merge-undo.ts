import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { refKind } from "./git-refinery.js";
import { mayWrite } from "./kernel.js";
import type { CaptainStore } from "./store.js";
import type { MergeInFlight } from "./store-merges.js";
import type { MissionRecord } from "./types.js";

/** What `undoMerge` did to the integration branch. */
export type MergeUndo = { outcome: "undone" } | { outcome: "nothing" } | { outcome: "left"; reason: string };

/** One merge in flight that a step found and settled: undone, nothing on the branch, or left (logged). */
export type MergeRecovery = MergeUndo & { sliceId: string };

function tryGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: res.status === 0, stdout: (res.stdout ?? "").trim(), stderr: (res.stderr ?? "").trim() };
}

/**
 * Undoes the merge `row` started: resets the integration branch to `row.preHead`, but only while its tip is
 * that merge, a commit whose parents are exactly `[preHead, sliceHead]`, checked out in the integration
 * worktree, and only when `kernel.mayWrite` allows the ref. A tip still at `preHead` has nothing to undo.
 * Any other tip moved on (another merge landed on top), so the branch is left alone and the reason returned.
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
 * Settles every merge of the mission that was started and never recorded: the process died between
 * `git merge` and `markSliceIntegrated` (the post-merge checks included) or between a refused record and its
 * undo. Runs at the start of each step, ended missions included, before anything is decided. Each such merge
 * is undone while the tip is still it; a slice that may still merge merges again later in the step. A merge
 * the tip moved past stays, recorded as event `merge.left` and returned here for the run to print.
 */
export function recoverMerges(store: CaptainStore, slug: string, at: number): MergeRecovery[] {
  const mission = store.getMission(slug);
  if (!mission) return [];
  const out: MergeRecovery[] = [];
  for (const row of store.merges.list(slug)) {
    // A recorded merge clears its row in the same transaction, so this is only a guard: never undo it.
    const recorded = store.getSlice(slug, row.sliceId)?.status === "integrated";
    const undo: MergeUndo = recorded ? { outcome: "nothing" } : undoMerge(mission, row);
    store.merges.settle(row, undo, at);
    out.push({ ...undo, sliceId: row.sliceId });
  }
  return out;
}
