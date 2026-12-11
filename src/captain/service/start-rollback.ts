import fs from "node:fs";
import path from "node:path";
import { type CommandResult, firstLine } from "./exec.js";
import type { Refusal } from "./types.js";
import type { Recovery } from "./worktree-recovery.js";

/** What `systemctl is-active` prints, with exit 3, for a unit that is still changing state (auto-restart prints "activating"). */
export const BUSY_STATES: readonly string[] = ["activating", "deactivating", "reloading", "refreshing"];

export type Systemctl = (...args: string[]) => CommandResult;

/**
 * Whether the unit may run, from `systemctl --user is-active <unit>` run without `--quiet`: exit 0, or
 * exit 3 while it is still changing state (a unit waiting out RestartSec exits 3 and prints "activating").
 */
export function mayRun(r: CommandResult): boolean {
  return r.status === 0 || (r.status === 3 && BUSY_STATES.includes(r.stdout.trim()));
}

/** Set once start stops an active unit, or is about to restart it on a new unit file; a later failure must bring the old unit back. */
export interface Undo {
  name: string;
  unitPath: string;
  current: string | null;
  wrote: boolean;
  /** start ran stop or restart on the unit. */
  stopped: boolean;
  /** A daemon-reload succeeded after the new unit file was written. */
  loaded: boolean;
}

/** What a rollback needs from the start that calls it. */
export interface RollbackScope {
  err: (line: string) => void;
  systemctl: Systemctl;
  undo: Undo | null;
  recovered: Recovery[];
}

type UnitState = "running" | "stopped" | "unknown";

/** Why putting the old unit back failed (`why` null when it did not), and what that left behind. */
interface Trouble {
  why: string | null;
  leftNew: boolean;
  reloadFailed: boolean;
}

/** Replaces the unit file itself, never what a symlink at its path points to. */
export function writeUnitFile(unitPath: string, text: string): void {
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  const tmp = `${unitPath}.tmp-${process.pid}`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
  fs.renameSync(tmp, unitPath);
}

/** What systemd says the unit is now: 0 is active, 3 is not running unless it is still changing state, anything else is unknown. */
function askState(systemctl: Systemctl, name: string): { state: UnitState; note: string } {
  const r = systemctl("is-active", name);
  if (r.status === 0) return { state: "running", note: "" };
  const said = r.stdout.trim();
  // A unit waiting out RestartSec exits 3 too, but prints "activating": systemd will start it again.
  if (mayRun(r)) return { state: "unknown", note: ` (systemd says ${said}, so it may run again)` };
  if (r.status === 3) return { state: "stopped", note: "" };
  return { state: "unknown", note: ` (systemctl --user is-active ${name} failed: ${firstLine(r)})` };
}

/** Puts the old unit file back (or removes a new one) and reloads, if start wrote one. */
function restoreUnitFile(systemctl: Systemctl, u: Undo): Trouble {
  const fine: Trouble = { why: null, leftNew: false, reloadFailed: false };
  if (!u.wrote) return fine;
  try {
    if (u.current === null) fs.rmSync(u.unitPath, { force: true });
    else writeUnitFile(u.unitPath, u.current);
    const reload = systemctl("daemon-reload");
    if (reload.status !== 0)
      return {
        why: `systemctl --user daemon-reload failed: ${firstLine(reload)}`,
        leftNew: false,
        reloadFailed: true,
      };
  } catch (e) {
    return {
      why: `could not put the old unit file back: ${e instanceof Error ? e.message : String(e)}`,
      leftNew: true,
      reloadFailed: false,
    };
  }
  return fine;
}

/** Restores the old unit file, then starts the old unit again. */
function putBackOldUnit(systemctl: Systemctl, u: Undo): Trouble {
  const t = restoreUnitFile(systemctl, u);
  if (t.why !== null) return t;
  systemctl("reset-failed", u.name);
  const again = systemctl("start", u.name);
  if (again.status !== 0)
    return { ...t, why: `systemctl --user start ${u.name} failed: ${firstLine(again)}` };
  return t;
}

/** Says what state the old unit was left in after a failed rollback, and what that means for the next start. */
function reportStuck(scope: RollbackScope, u: Undo, why: string, t: Trouble): UnitState {
  const { state, note } = askState(scope.systemctl, u.name);
  const what = state === "unknown" ? "in an unknown state" : state;
  const how = u.stopped
    ? "start stopped it, then failed, and could not start it again"
    : "start failed and could not finish putting the old unit back";
  scope.err(`${u.name} is ${what}${note}: ${how} (${why})`);
  if (t.leftNew)
    scope.err(
      `the new unit file is still at ${u.unitPath}${
        u.loaded
          ? " and systemd has loaded it, so the next start or restart runs the new unit"
          : "; systemd loads it at the next daemon-reload"
      }`,
    );
  if (t.reloadFailed && u.loaded)
    scope.err(
      `the old unit file is back at ${u.unitPath}, but systemd still has the new unit loaded until a daemon-reload, so a restart before then runs the new unit`,
    );
  return state;
}

/** Once start has touched an active unit: puts the old unit file back, starts the old unit, and says whether it runs (exit 2). */
export function rollback(scope: RollbackScope, line: string, refusals: Refusal[] = []) {
  const u = scope.undo as Undo;
  scope.err(line);
  for (const r of refusals) scope.err(`  ${r.rule}: ${r.reason}`);
  const t = putBackOldUnit(scope.systemctl, u);
  if (t.why === null) {
    scope.err(`${u.name} is ${u.stopped ? "running again" : "still running"} on its old unit`);
    return { code: 2 as const, refusals, recovered: scope.recovered, unitState: "running" as UnitState };
  }
  const state = reportStuck(scope, u, t.why, t);
  return { code: 2 as const, refusals, recovered: scope.recovered, unitState: state };
}
