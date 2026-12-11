import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** The folder that holds every slice's detached checkout of its base while verify checks proofs there (4.6). */
export const proofBaseRoot = (driveDir: string): string => path.join(driveDir, "proof-base");

/** `<drive>/proof-base/<slice>`: where verify checks a slice's failed proofs again at its base (4.6 MF7). */
export const proofBaseDir = (driveDir: string, sliceId: string): string =>
  path.join(proofBaseRoot(driveDir), sliceId);

/** What `sweepProofBases` removed, and what it could not do, one line each. */
export interface SweepResult {
  removed: string[];
  failed: string[];
}

/**
 * N4: removes each `<drive>/proof-base/` a crashed or killed driver left, then has git forget the worktrees
 * whose folders are gone (`git worktree prune`). Call it only while this process holds the repo's driver lock:
 * a live driver's verify makes and removes these checkouts under that lock. A symlinked `proof-base` is removed
 * as a link, never followed. Never throws (nit 6): a removal or prune that fails is a `failed` line.
 */
export function sweepProofBases(repoRoot: string, driveDirs: readonly string[], git = "git"): SweepResult {
  const out: SweepResult = { removed: [], failed: [] };
  for (const dir of driveDirs.map(proofBaseRoot)) {
    try {
      fs.lstatSync(dir);
    } catch {
      continue;
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      out.removed.push(dir);
    } catch (e) {
      out.failed.push(`can't remove ${dir}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (out.removed.length === 0) return out;
  const r = spawnSync(git, ["-C", repoRoot, "worktree", "prune"], { encoding: "utf8", timeout: 60_000 });
  if (r.status !== 0)
    out.failed.push(
      `git worktree prune in ${repoRoot} failed: ${(r.stderr || r.error?.message || "").trim()}`,
    );
  return out;
}
