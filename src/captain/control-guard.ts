import { refuseFencedCwd } from "../herdr/spawn-fence.js";

/**
 * Refuses a Captain control from a cwd at or under a `.herdr-spawn-fence`: a Captain worker's own session
 * or shell (slice worktrees sit under `.pi/captains/`). Pi's controls, `pi-fabric-captain cards answer`
 * and the CLI's `start` and `run` share this message.
 */
export function refuseMissionFolder(cwd: string): void {
  try {
    refuseFencedCwd(cwd);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`Captain controls are refused inside a Captain mission folder (${why})`);
  }
}
