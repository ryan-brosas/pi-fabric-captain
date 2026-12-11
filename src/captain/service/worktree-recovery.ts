import fs from "node:fs";
import path from "node:path";
import type { MissionRecord, SliceRecord } from "../types.js";
import { type CommandRunner, firstLine } from "./exec.js";
import { isBelow } from "./paths.js";
import type { Refusal } from "./types.js";

/**
 * What a crash can leave where a slice worktree should be. `no-git` and `half-checkout` come from a
 * `git worktree add` that died part way; Captain can move them aside. `foreign` it never touches.
 */
export type WorktreeState = "absent" | "empty" | "healthy" | "no-git" | "half-checkout" | "foreign";

export interface WorktreeInspection {
  state: WorktreeState;
  detail: string;
}

/** A broken slice worktree moved out of the way, so the next claim adds it again. */
export interface Recovery {
  sliceId: string;
  state: WorktreeState;
  detail: string;
  movedTo: string;
}

/** Where the slice's worktree is or will be (same default as `prepareSliceWorktree`). */
export function sliceWorktreePath(mission: MissionRecord, slice: SliceRecord): string {
  return slice.worktreePath ?? path.join(mission.driveDir, "worktrees", slice.id);
}

export function inspectWorktree(dir: string, run: CommandRunner): WorktreeInspection {
  if (!fs.existsSync(dir)) return { state: "absent", detail: "no folder" };
  if (!fs.statSync(dir).isDirectory()) return { state: "foreign", detail: "is a file, not a folder" };
  const dotGit = path.join(dir, ".git");
  if (!fs.existsSync(dotGit)) {
    return fs.readdirSync(dir).length === 0
      ? { state: "empty", detail: "empty folder" }
      : { state: "no-git", detail: "non-empty folder with no .git" };
  }
  if (fs.statSync(dotGit).isDirectory())
    return { state: "foreign", detail: "has its own .git folder, so it is a repo, not a worktree" };
  const link = /^gitdir: (.+)$/m.exec(fs.readFileSync(dotGit, "utf8"));
  if (!link?.[1]) return { state: "half-checkout", detail: ".git does not name a gitdir" };
  const gitdir = path.resolve(dir, link[1].trim());
  if (!fs.existsSync(gitdir)) return { state: "half-checkout", detail: `its gitdir ${gitdir} is gone` };
  const locked = path.join(gitdir, "locked");
  if (fs.existsSync(locked) && fs.readFileSync(locked, "utf8").trim() === "initializing")
    return { state: "half-checkout", detail: "checkout never finished (locked: initializing)" };
  if (!fs.existsSync(path.join(gitdir, "index")))
    return { state: "half-checkout", detail: "it has no index" };
  if (run("git", ["-C", dir, "rev-parse", "--verify", "-q", "HEAD"]).status !== 0)
    return { state: "half-checkout", detail: "its HEAD does not resolve" };
  return { state: "healthy", detail: "ok" };
}

function stillRegistered(repoRoot: string, dir: string, run: CommandRunner): boolean {
  const r = run("git", ["-C", repoRoot, "worktree", "list", "--porcelain"]);
  return r.stdout.split("\n").some((l) => l === `worktree ${dir}`);
}

/**
 * Moves each half-made slice worktree to `<driveDir>/recovered/<slice>-<now>` (nothing is deleted),
 * unlocks and prunes its git registration, and refuses with a reason when it can't.
 * Commits stay on the slice branch, so the next claim checks it out again.
 */
export function recoverSliceWorktrees(
  mission: MissionRecord,
  slices: readonly SliceRecord[],
  run: CommandRunner,
  now: number,
): { recovered: Recovery[]; refusals: Refusal[] } {
  const recovered: Recovery[] = [];
  const refusals: Refusal[] = [];
  for (const slice of slices) {
    const dir = sliceWorktreePath(mission, slice);
    const seen = inspectWorktree(dir, run);
    const refuse = (why: string) =>
      refusals.push({ rule: "broken-worktree", reason: `slice ${slice.id} worktree ${dir}: ${why}` });
    if (seen.state === "absent" || seen.state === "empty" || seen.state === "healthy") continue;
    if (seen.state === "foreign") {
      refuse(`${seen.detail}; move it away by hand`);
      continue;
    }
    if (!isBelow(dir, mission.driveDir)) {
      refuse(`${seen.detail}, and it is outside ${mission.driveDir}, so Captain won't move it`);
      continue;
    }
    const movedTo = path.join(mission.driveDir, "recovered", `${slice.id}-${now}`);
    try {
      run("git", ["-C", mission.repoRoot, "worktree", "unlock", dir]);
      fs.mkdirSync(path.dirname(movedTo), { recursive: true });
      fs.renameSync(dir, movedTo);
      const prune = run("git", ["-C", mission.repoRoot, "worktree", "prune"]);
      if (prune.status !== 0) throw new Error(`git worktree prune failed: ${firstLine(prune)}`);
      if (stillRegistered(mission.repoRoot, dir, run))
        throw new Error("git still lists it after prune; run `git worktree remove --force` on it");
      recovered.push({ sliceId: slice.id, state: seen.state, detail: seen.detail, movedTo });
    } catch (e) {
      refuse(`${seen.detail}; recovery failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { recovered, refusals };
}
