import fs from "node:fs";
import path from "node:path";
import type { MissionRecord, SliceRecord } from "../types.js";
import { type CommandRunner, firstLine } from "./exec.js";
import { isBelow, realish, unsafeBelow } from "./paths.js";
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

/** A broken slice worktree that start will move out of the way, once the user confirms. */
export interface PlannedMove {
  sliceId: string;
  state: WorktreeState;
  detail: string;
  dir: string;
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

/**
 * `git` is the pinned git; start never runs a bare `git` from its own PATH. With `repoRoot`, a linked
 * worktree whose gitdir is not under that repo's `<git-common-dir>/worktrees` belongs to another repo: foreign.
 */
export function inspectWorktree(
  dir: string,
  run: CommandRunner,
  git = "git",
  repoRoot?: string,
): WorktreeInspection {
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
  if (repoRoot !== undefined) {
    const common = run(git, ["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (common.status !== 0)
      return { state: "foreign", detail: `could not read ${repoRoot}'s git dir: ${firstLine(common)}` };
    const own = path.join(common.stdout.trim(), "worktrees");
    if (!isBelow(gitdir, own))
      return {
        state: "foreign",
        detail: `it is a worktree of another repo (its gitdir ${gitdir} is not under ${own})`,
      };
  }
  if (!fs.existsSync(gitdir)) return { state: "half-checkout", detail: `its gitdir ${gitdir} is gone` };
  const locked = path.join(gitdir, "locked");
  if (fs.existsSync(locked) && fs.readFileSync(locked, "utf8").trim() === "initializing")
    return { state: "half-checkout", detail: "checkout never finished (locked: initializing)" };
  if (!fs.existsSync(path.join(gitdir, "index")))
    return { state: "half-checkout", detail: "it has no index" };
  if (run(git, ["-C", dir, "rev-parse", "--verify", "-q", "HEAD"]).status !== 0)
    return { state: "half-checkout", detail: "its HEAD does not resolve" };
  return { state: "healthy", detail: "ok" };
}

/** True when `git worktree list` still names `dir`, by the path given or its real path. */
export function stillRegistered(repoRoot: string, dir: string, run: CommandRunner, git = "git"): boolean {
  const r = run(git, ["-C", repoRoot, "worktree", "list", "--porcelain"]);
  const names = new Set([`worktree ${dir}`, `worktree ${realish(dir)}`]);
  return r.stdout.split("\n").some((l) => names.has(l));
}

/**
 * Read-only: which slice worktrees are half-made and can be moved aside, and which Captain must refuse.
 * Nothing changes on disk, so a refused or declined start leaves the repo as it found it.
 */
export function planRecovery(
  mission: MissionRecord,
  slices: readonly SliceRecord[],
  run: CommandRunner,
  git: string,
): { moves: PlannedMove[]; refusals: Refusal[] } {
  const moves: PlannedMove[] = [];
  const refusals: Refusal[] = [];
  for (const slice of slices) {
    const dir = sliceWorktreePath(mission, slice);
    const seen = inspectWorktree(dir, run, git, mission.repoRoot);
    const refuse = (why: string) =>
      refusals.push({ rule: "broken-worktree", reason: `slice ${slice.id} worktree ${dir}: ${why}` });
    if (seen.state === "absent" || seen.state === "empty" || seen.state === "healthy") continue;
    if (seen.state === "foreign") refuse(`${seen.detail}; move it away by hand`);
    else if (!isBelow(dir, mission.driveDir))
      refuse(`${seen.detail}, and it is outside ${mission.driveDir}, so Captain won't move it`);
    else {
      const unsafe = unsafeBelow(recoveredDir(mission), mission.driveDir);
      if (unsafe) refuse(`${seen.detail}, but Captain won't move it: ${unsafe}`);
      else moves.push({ sliceId: slice.id, state: seen.state, detail: seen.detail, dir });
    }
  }
  return { moves, refusals };
}

/** Where broken worktrees are moved: inside the drive, never through a symlink. */
export const recoveredDir = (mission: MissionRecord): string => path.join(mission.driveDir, "recovered");

/**
 * Moves each planned worktree to `<driveDir>/recovered/<slice>-<now>` (nothing is deleted), unlocks and
 * prunes its git registration, and refuses with a reason when it can't.
 * Commits stay on the slice branch, so the next claim checks it out again.
 */
export function applyRecovery(
  mission: MissionRecord,
  moves: readonly PlannedMove[],
  run: CommandRunner,
  now: number,
  git: string,
): { recovered: Recovery[]; refusals: Refusal[] } {
  const recovered: Recovery[] = [];
  const refusals: Refusal[] = [];
  for (const m of moves) {
    const movedTo = path.join(recoveredDir(mission), `${m.sliceId}-${now}`);
    let moved = false;
    try {
      // Checked again here: the recovered folder may have become a symlink since pre-flight.
      const unsafe = unsafeBelow(movedTo, mission.driveDir);
      if (unsafe) throw new Error(`won't move it to ${movedTo}: ${unsafe}`);
      run(git, ["-C", mission.repoRoot, "worktree", "unlock", m.dir]);
      fs.mkdirSync(path.dirname(movedTo), { recursive: true });
      fs.renameSync(m.dir, movedTo);
      moved = true;
      const prune = run(git, ["-C", mission.repoRoot, "worktree", "prune"]);
      if (prune.status !== 0) throw new Error(`git worktree prune failed: ${firstLine(prune)}`);
      if (stillRegistered(mission.repoRoot, m.dir, run, git))
        throw new Error("git still lists it after prune; run `git worktree remove --force` on it");
      recovered.push({ sliceId: m.sliceId, state: m.state, detail: m.detail, movedTo });
    } catch (e) {
      refusals.push({
        rule: "broken-worktree",
        reason: `slice ${m.sliceId} worktree ${m.dir}: ${m.detail}; recovery failed: ${e instanceof Error ? e.message : String(e)}${moved ? `; the folder was already moved to ${movedTo}` : ""}`,
      });
    }
  }
  return { recovered, refusals };
}
