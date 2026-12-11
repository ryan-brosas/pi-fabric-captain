import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { refKind } from "./git-refinery.js";
import { mayWrite } from "./kernel.js";
import type { CaptainStore } from "./store.js";
import type { MissionRecord } from "./types.js";

/** What a rebase of a slice branch onto the integration head did. */
export type RebaseOutcome =
  | { clean: true; onto: string; fromSha: string; headSha: string }
  /** Aborted: the branch and worktree are back at `fromSha`. */
  | { clean: false; onto: string; fromSha: string; conflictFiles: string[] };

interface Run {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** Every git call here runs with `core.fsmonitor` off, so repo config can't run a monitor in Captain's process. */
const NO_FSMONITOR = ["-c", "core.fsmonitor=false"];

/** Hooks off for git calls that move HEAD or write commits. */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

/**
 * Output cap for git calls here. A rebase prints a CONFLICT line per file and `diff --name-only` lists every
 * conflicted name; Node's default 1 MiB would kill git on a big conflict. 64 MiB is far above any realistic
 * repo and still bounded. Past it git is killed, the call fails, and its partial stdout is kept; a rebase
 * killed after its state dir exists is read as a conflict, then aborted.
 */
const MAX_BUFFER = 64 * 1024 * 1024;

function run(cwd: string, args: string[]): Run {
  const res = spawnSync("git", [...NO_FSMONITOR, ...args], { cwd, encoding: "utf8", maxBuffer: MAX_BUFFER });
  return { ok: res.status === 0, stdout: res.stdout ?? "", stderr: (res.stderr ?? "").trim() };
}

function must(cwd: string, args: string[]): string {
  const res = run(cwd, args);
  if (!res.ok) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/**
 * What Captain's rebase turns off that repo config, which a builder can edit, would otherwise turn on:
 * hooks (`core.hooksPath=/dev/null` and `--no-verify`), commit signing, `core.fsmonitor` (off on every git
 * call in this file), autosquash, autostash, replaying merges (`--no-rebase-merges`), and moving other
 * branches along (`--no-update-refs`). Filters (`filter.*.smudge`/`clean`) and merge drivers set in repo
 * config or `.gitattributes` still run, as they do in the refinery's own merge: builders aren't sandboxed,
 * and verify runs repo commands anyway.
 */
const REBASE = [
  ...NO_HOOKS,
  "-c",
  "commit.gpgSign=false",
  "rebase",
  "--no-verify",
  "--no-autosquash",
  "--no-autostash",
  "--no-update-refs",
  "--no-rebase-merges",
];

/** A rebase (merge or apply backend) is in progress in this worktree. */
export function rebaseInProgress(worktree: string): boolean {
  return ["rebase-merge", "rebase-apply"].some((dir) => {
    const p = run(worktree, ["rev-parse", "--git-path", dir]);
    return p.ok && fs.existsSync(path.resolve(worktree, p.stdout.trim()));
  });
}

/** The branch the rebase in progress in this worktree replays (`refs/heads/...`), or null when unknown. */
export function rebasingBranch(worktree: string): string | null {
  for (const dir of ["rebase-merge", "rebase-apply"]) {
    const p = run(worktree, ["rev-parse", "--git-path", `${dir}/head-name`]);
    const file = p.ok ? path.resolve(worktree, p.stdout.trim()) : "";
    if (file && fs.existsSync(file)) return fs.readFileSync(file, "utf8").trim() || null;
  }
  return null;
}

/**
 * Aborts a rebase of `branch` a crash left in the worktree. git moves the branch only when a rebase
 * finishes, so the abort puts the branch and worktree back where they were. Refuses a rebase of any other
 * branch, and throws when the rebase can't be cleared.
 */
export function recoverRebase(worktree: string, branch: string): boolean {
  if (!rebaseInProgress(worktree)) return false;
  const rebasing = rebasingBranch(worktree);
  if (rebasing !== `refs/heads/${branch}`) {
    throw new Error(
      `The rebase in progress in ${worktree} is of ${rebasing ?? "an unknown branch"}, not ${branch}; clear it by hand`,
    );
  }
  const res = run(worktree, [...NO_HOOKS, "rebase", "--abort"]);
  if (rebaseInProgress(worktree)) {
    throw new Error(`A rebase in ${worktree} could not be aborted (${res.stderr}); clear it by hand`);
  }
  return true;
}

/** The integration branch's head commit, or null when it can't be read. Reads only. */
export function integrationHead(mission: MissionRecord): string | null {
  const res = run(mission.repoRoot, [
    "rev-parse",
    "--verify",
    `refs/heads/${mission.integrationBranch}^{commit}`,
  ]);
  return res.ok ? res.stdout.trim() : null;
}

/**
 * The slice worktree's real path, which must sit under the mission's `worktrees` folder: a symlink or an
 * edited row that leads anywhere else (the user's checkout) is refused before git runs there.
 */
export function sliceWorktree(mission: MissionRecord, worktree: string | null, sliceId: string): string {
  if (!worktree || !fs.existsSync(path.join(worktree, ".git")))
    throw new Error(`Slice ${sliceId} has no worktree`);
  const root = fs.realpathSync(path.join(mission.driveDir, "worktrees"));
  const real = fs.realpathSync(worktree);
  if (!real.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Slice ${sliceId} worktree ${worktree} is not under ${root}`);
  }
  return real;
}

function replay(mission: MissionRecord, worktree: string, branch: string): RebaseOutcome {
  recoverRebase(worktree, branch);
  const head = run(worktree, ["symbolic-ref", "-q", "HEAD"]).stdout.trim();
  if (head !== `refs/heads/${branch}`) {
    throw new Error(`Slice worktree has ${head || "a detached HEAD"} checked out, not ${branch}`);
  }
  if (must(worktree, ["status", "--porcelain"]) !== "") {
    throw new Error("Slice worktree has uncommitted changes");
  }
  const onto = must(mission.repoRoot, [
    "rev-parse",
    "--verify",
    `refs/heads/${mission.integrationBranch}^{commit}`,
  ]);
  const fromSha = must(worktree, ["rev-parse", "HEAD"]);
  const res = run(worktree, [...REBASE, onto]);
  if (res.ok && !rebaseInProgress(worktree)) {
    return { clean: true, onto, fromSha, headSha: must(worktree, ["rev-parse", "HEAD"]) };
  }
  if (!rebaseInProgress(worktree)) throw new Error(`git rebase failed: ${res.stderr}`);
  const conflictFiles = run(worktree, ["diff", "--name-only", "--diff-filter=U", "-z"])
    .stdout.split("\0")
    .filter(Boolean);
  recoverRebase(worktree, branch);
  const back = must(worktree, ["rev-parse", "HEAD"]);
  if (back !== fromSha) throw new Error(`Aborting the rebase left ${branch} at ${back}, not ${fromSha}`);
  return { clean: false, onto, fromSha, conflictFiles };
}

/**
 * Rebases a completed slice's branch onto the integration head, in the slice worktree. Writes only the
 * slice branch, through `refKind` and `kernel.mayWrite`. A conflicted rebase is aborted. The store marks
 * the rebase before git runs and clears the mark when it ends, so the next step recovers a crash mid-rebase.
 */
export function rebaseSlice(store: CaptainStore, slug: string, sliceId: string): RebaseOutcome {
  const mission = store.getMission(slug);
  if (!mission) throw new Error(`Unknown mission: ${slug}`);
  const slice = store.getSlice(slug, sliceId);
  if (!slice) throw new Error(`Unknown slice: ${sliceId}`);
  store.beginRebase(slug, sliceId);
  let worktree: string | null = null;
  let outcome: RebaseOutcome;
  try {
    const branch = slice.branchName ?? "";
    if (refKind(mission, branch) !== "slice" || !mayWrite("slice")) {
      throw new Error(
        `Captain may not write ${branch || "(no branch)"}: it is not a captain/${slug}/slice/* branch`,
      );
    }
    if (slice.status !== "completed") throw new Error(`Slice ${sliceId} is ${slice.status}, not completed`);
    worktree = sliceWorktree(mission, slice.worktreePath, sliceId);
    outcome = replay(mission, worktree, branch);
  } catch (err) {
    // The mark stays set only while the slice's own, contained worktree is still mid-rebase.
    if (!worktree || !fs.existsSync(worktree) || !rebaseInProgress(worktree)) {
      store.endRebase(slug, sliceId, { kind: "failed" });
    }
    throw err;
  }
  store.endRebase(
    slug,
    sliceId,
    outcome.clean
      ? { kind: "clean" }
      : { kind: "conflict", files: outcome.conflictFiles, onto: outcome.onto },
  );
  return outcome;
}

/**
 * Clears the rebase mark of a slice reopened while it was still set (a retry, or by hand): aborts the
 * slice's own rebase left in its worktree first, so no builder starts on a detached mid-rebase HEAD.
 * Throws, leaving the mark set, when the worktree is not the slice's or the rebase can't be cleared.
 */
export function recoverSliceRebase(store: CaptainStore, slug: string, sliceId: string): void {
  const mission = store.getMission(slug);
  if (!mission) throw new Error(`Unknown mission: ${slug}`);
  const slice = store.getSlice(slug, sliceId);
  if (!slice) throw new Error(`Unknown slice: ${sliceId}`);
  if (slice.worktreePath && fs.existsSync(slice.worktreePath)) {
    const branch = slice.branchName ?? "";
    if (refKind(mission, branch) !== "slice" || !mayWrite("slice")) {
      throw new Error(
        `Captain may not write ${branch || "(no branch)"}: it is not a captain/${slug}/slice/* branch`,
      );
    }
    recoverRebase(sliceWorktree(mission, slice.worktreePath, sliceId), branch);
  }
  store.endRebase(slug, sliceId, { kind: "recovered" });
}
