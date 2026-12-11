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

function run(cwd: string, args: string[]): Run {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: res.status === 0, stdout: res.stdout ?? "", stderr: (res.stderr ?? "").trim() };
}

function must(cwd: string, args: string[]): string {
  const res = run(cwd, args);
  if (!res.ok) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/**
 * Repo config a worker can edit must not run code or change the replay: no hooks, no signing prompt,
 * no autosquash, no autostash, no other branch moved along (`--update-refs`).
 */
const REBASE = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "commit.gpgSign=false",
  "rebase",
  "--no-verify",
  "--no-autosquash",
  "--no-autostash",
  "--no-update-refs",
];

/** A rebase (merge or apply backend) is in progress in this worktree. */
export function rebaseInProgress(worktree: string): boolean {
  return ["rebase-merge", "rebase-apply"].some((dir) => {
    const p = run(worktree, ["rev-parse", "--git-path", dir]);
    return p.ok && fs.existsSync(path.resolve(worktree, p.stdout.trim()));
  });
}

/**
 * Aborts a rebase a crash left in the worktree. git moves the branch only when a rebase finishes, so the
 * abort puts the branch and worktree back where they were. Throws when the rebase can't be cleared.
 */
export function recoverRebase(worktree: string): boolean {
  if (!rebaseInProgress(worktree)) return false;
  const res = run(worktree, ["rebase", "--abort"]);
  if (rebaseInProgress(worktree)) {
    throw new Error(`A rebase in ${worktree} could not be aborted (${res.stderr}); clear it by hand`);
  }
  return true;
}

function replay(mission: MissionRecord, worktree: string, branch: string): RebaseOutcome {
  recoverRebase(worktree);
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
  recoverRebase(worktree);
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
  const worktree = slice.worktreePath;
  let outcome: RebaseOutcome;
  try {
    const branch = slice.branchName ?? "";
    if (refKind(mission, branch) !== "slice" || !mayWrite("slice")) {
      throw new Error(
        `Captain may not write ${branch || "(no branch)"}: it is not a captain/${slug}/slice/* branch`,
      );
    }
    if (slice.status !== "completed") throw new Error(`Slice ${sliceId} is ${slice.status}, not completed`);
    if (!worktree || !fs.existsSync(path.join(worktree, ".git"))) {
      throw new Error(`Slice ${sliceId} has no worktree`);
    }
    outcome = replay(mission, worktree, branch);
  } catch (err) {
    if (!worktree || !fs.existsSync(worktree) || !rebaseInProgress(worktree)) {
      store.endRebase(slug, sliceId, { kind: "failed" });
    }
    throw err;
  }
  store.endRebase(
    slug,
    sliceId,
    outcome.clean ? { kind: "clean" } : { kind: "conflict", files: outcome.conflictFiles },
  );
  return outcome;
}
