import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** The folder that holds every slice's detached checkout of its base while verify checks proofs there (4.6). */
export const proofBaseRoot = (driveDir: string): string => path.join(driveDir, "proof-base");

/** `<drive>/proof-base/<slice>`: where verify checks a slice's failed proofs again at its base (4.6 MF7). */
export const proofBaseDir = (driveDir: string, sliceId: string): string =>
  path.join(proofBaseRoot(driveDir), sliceId);

/**
 * N4: removes each `<drive>/proof-base/` a crashed or killed driver left, then has git forget the worktrees
 * whose folders are gone (`git worktree prune`). Call it only while this process holds the repo's driver lock:
 * a live driver's verify makes and removes these checkouts under that lock. A symlinked `proof-base` is removed
 * as a link, never followed. Returns the folders it removed. Throws when git fails.
 */
export function sweepProofBases(repoRoot: string, driveDirs: readonly string[], git = "git"): string[] {
  const swept = driveDirs.map(proofBaseRoot).filter((dir) => {
    try {
      fs.lstatSync(dir);
    } catch {
      return false;
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  });
  if (swept.length === 0) return swept;
  const r = spawnSync(git, ["-C", repoRoot, "worktree", "prune"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git worktree prune in ${repoRoot} failed: ${(r.stderr ?? "").trim()}`);
  return swept;
}
