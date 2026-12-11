/** Why pre-flight refused a start. One rule per spec bullet, plus the carried path and worktree checks. */
export type PreflightRule =
  | "cyclic-graph"
  | "unknown-dependency"
  | "slice-without-scope"
  | "caps-unset"
  | "not-linux"
  | "old-git"
  | "old-node"
  | "node-range-unreadable"
  | "tool-missing"
  | "tool-fails"
  | "unit-code-in-repo"
  | "path-outside-drive"
  | "broken-worktree"
  | "unit-invalid"
  | "not-confirmed"
  | "mission-finished"
  | "repo-mismatch"
  | "bad-build"
  | "env-sets-path"
  | "env-file-unreadable"
  | "no-slices"
  | "proof-fails"
  | "law-unread"
  | "law-bom";

/**
 * What `run` exits with. The unit restarts on any failure except `blocked` and `paused` (a mission
 * paused at a cap, 4.3), which would only loop until a human acts.
 */
export const RUN_EXIT = { merged: 0, blocked: 1, error: 2, paused: 3 } as const;

export interface Refusal {
  rule: PreflightRule;
  reason: string;
}

/** Where the service lives on this machine. Tests point every field at a temp dir. */
export interface ServicePaths {
  /** `~/.config/systemd/user`: where the unit file is installed. */
  unitDir: string;
  /** `~/.config/pi-fabric-captain/env`: optional, the user maintains it, Captain never writes it. */
  envFile: string;
  /** `~/.local/share/pi-fabric-captain/releases`: one immutable snapshot of the CLI per git SHA. */
  releasesRoot: string;
}

/** One tool the unit may run, pinned to the absolute path found at start. */
export interface ToolPin {
  name: string;
  path: string;
}

/** The exact environment the unit runs in; probes run inside the same one. */
export interface UnitEnv {
  workingDirectory: string;
  envFile: string;
  /** The fixed `PATH`: the pinned tools' folders, then `/usr/bin:/bin`. */
  pathEnv: string;
}
