import { unsafeBelow } from "../fs-paths.js";
import { onStopSignal } from "../process-group.js";
import { sweepProofBases } from "../proof-base.js";
import { sliceOutcomes } from "../scope.js";
import { driveMissions, type MissionRunOptions } from "../step/drive.js";
import type { CaptainStore } from "../store.js";
import { type CommandRunner, firstLine } from "./exec.js";
import { checkDrivePaths } from "./preflight.js";
import { RUN_EXIT } from "./types.js";

/** What `disableWhenDone` did. */
export type DisableOutcome =
  | { kind: "kept"; unfinished: string[] }
  | { kind: "disabled"; unit: string }
  | { kind: "failed"; reason: string };

/** A unit name `start` writes: `pi-fabric-captain@<escaped path>.service`, one word, no slash. */
export const UNIT_NAME = /^pi-fabric-captain@[^/\s]+\.service$/;

/**
 * The repo's missions the service still has to drive, by slug: started ones (`start` launched it, or a driver
 * already made a worker for it: `startedMissions`), active or paused, with no slice yet or some slice not done (merged, or split with
 * every part merged). A blocked slice is not done, so its mission stays unfinished until a human answers its
 * card. An empty mission is unfinished too. Completed and aborted missions are finished. A mission Pi
 * created but never started is not the service's yet: it stays untouched until `start` runs for it.
 */
export function unfinishedMissions(store: CaptainStore): string[] {
  const started = store.meter.startedMissions();
  return store
    .listMissions()
    .filter((m) => serviceDrives(store, m.slug, started))
    .map((m) => m.slug)
    .sort();
}

/**
 * Whether the unit drives a mission, and if not, why (re-check 2 N1): `ended` (completed or aborted),
 * `done` (it has slices and every one is done or dropped), `manual` (run by hand and not started since: it
 * stays yours, Q50), `not-started` (no `mission.started`, or no such mission), else `drives`.
 */
export type ServiceDrive = "drives" | "not-started" | "manual" | "done" | "ended";

/**
 * The one rule `unfinishedMissions` applies to each mission (above), with the reason it fails. The wake's note
 * after a card answer or a resume reads this very function, so it stays true if the rule changes (re-check
 * N1). `started` saves re-reading `startedMissions` per mission.
 */
export function serviceDrive(
  store: CaptainStore,
  slug: string,
  started: ReadonlySet<string> = store.meter.startedMissions(),
): ServiceDrive {
  const m = store.getMission(slug);
  if (!m) return "not-started";
  if (m.status !== "active" && m.status !== "paused") return "ended";
  const outcomes = [...sliceOutcomes(store.listSlices(m.slug)).values()];
  // A slice you dropped from a card counts as accepted, as in `missionExit`.
  if (outcomes.length > 0 && outcomes.every((o) => o === "done" || o === "dropped")) return "done";
  if (started.has(m.slug)) return "drives";
  return store.meter.manualMissions().has(m.slug) ? "manual" : "not-started";
}

/** Whether the unit drives `slug`: `serviceDrive` says `drives`. */
export const serviceDrives = (store: CaptainStore, slug: string, started?: ReadonlySet<string>): boolean =>
  serviceDrive(store, slug, started) === "drives";

/** One of `RUN_EXIT`'s codes. */
export type RunExitCode = (typeof RUN_EXIT)[keyof typeof RUN_EXIT];

/**
 * Prints where one mission stands and returns its code: `merged` only when it has slices and every one
 * is done or dropped from a card, or it was ended from its card; `paused` when it is paused with work left
 * (and why); else `blocked`, which an empty mission is too.
 */
export function missionExit(store: CaptainStore, slug: string, out: (line: string) => void): RunExitCode {
  const slices = store.listSlices(slug);
  const counts = new Map<string, number>();
  for (const s of slices) counts.set(s.status, (counts.get(s.status) ?? 0) + 1);
  out(`mission ${slug}: ${[...counts].map(([status, n]) => `${n} ${status}`).join(", ") || "no slices"}`);
  const outcome = sliceOutcomes(slices);
  for (const s of slices.filter((x) => x.status === "split")) {
    const parts = slices.filter((x) => x.parentSliceId === s.id).map((x) => `${x.id} ${x.status}`);
    out(`split ${s.id} (${outcome.get(s.id)}): ${parts.join(", ") || "no parts"}`);
  }
  const unmerged = slices.filter((s) => s.status !== "split" && outcome.get(s.id) !== "done");
  for (const s of unmerged) out(`${s.status} ${s.id}: ${s.lastError ?? "no reason recorded"}`);
  // A slice you dropped from a card counts as accepted.
  const accepted = (id: string) => outcome.get(id) === "done" || outcome.get(id) === "dropped";
  if (slices.length > 0 && slices.every((s) => accepted(s.id))) return RUN_EXIT.merged;
  if (store.getMission(slug)?.status === "aborted") {
    out(`ended ${slug} early from its card; its branches stay`);
    return RUN_EXIT.merged;
  }
  if (store.getMission(slug)?.status === "paused") {
    out(`paused ${slug}: ${store.meter.lastPause(slug)?.reason ?? "no reason recorded"}`);
    return RUN_EXIT.paused;
  }
  if (slices.length === 0) out(`blocked ${slug}: it has no slices to drive`);
  return RUN_EXIT.blocked;
}

/**
 * Plan: the service disables itself when its repo has no unfinished missions. Runs
 * `systemctl --user disable <unit>` without `--now`: the caller is the unit's own process and exits
 * next, so the unit stops on its own and no boot starts it again. `start` enables it again for the next
 * mission. With any mission unfinished the unit stays enabled, so a reboot comes back to it.
 */
export function disableWhenDone(store: CaptainStore, unit: string, run: CommandRunner): DisableOutcome {
  const unfinished = unfinishedMissions(store);
  if (unfinished.length > 0) return { kind: "kept", unfinished };
  const r = run("systemctl", ["--user", "disable", unit]);
  if (r.status === 0) return { kind: "disabled", unit };
  return { kind: "failed", reason: `systemctl --user disable ${unit} failed: ${firstLine(r)}` };
}

/**
 * What the unit steps each pass (ADR 0001: one service drives every mission of its repo): every
 * unfinished mission that is active, plus a paused one that still has unsettled workers, so its cap
 * grace can stop them and the meter keeps counting them. A manual mission's live workers (a manual run
 * ended by Ctrl-C leaves its `hc` workers running) join the same way, but only to be watched (`watched`).
 */
export function repoMissions(store: CaptainStore): string[] {
  const driven = unfinishedMissions(store).filter(
    (slug) => store.getMission(slug)?.status === "active" || store.listUnsettledWorkers(slug).length > 0,
  );
  const manual = [...store.meter.manualMissions()].filter(
    (slug) => watched(store, slug) && store.listUnsettledWorkers(slug).length > 0,
  );
  return [...driven, ...manual].sort();
}

/**
 * Whether the unit only watches `slug` (Q50): a mission run by hand stays yours until `start`, so the unit
 * settles and meters its live workers and enforces its caps, and starts, merges and answers nothing.
 */
export const watched = (store: CaptainStore, slug: string): boolean => serviceDrive(store, slug) === "manual";

/** The unit's exit over all its missions: blocked if any is, else paused if any is, else merged. */
export function combineExits(codes: readonly RunExitCode[]): RunExitCode {
  if (codes.includes(RUN_EXIT.blocked)) return RUN_EXIT.blocked;
  if (codes.includes(RUN_EXIT.paused)) return RUN_EXIT.paused;
  return RUN_EXIT.merged;
}

export interface DriveRepoOptions extends MissionRunOptions {
  /** The unit's own name, for `disableWhenDone`. */
  unit: string;
  /** Runs `systemctl`. */
  run: CommandRunner;
  out: (line: string) => void;
  err: (line: string) => void;
}

/**
 * `run --unit <name> <repo>`: drives every mission of the repo through the one step loop
 * (`driveMissions` over `repoMissions`), then prints each open mission and disables the unit when
 * nothing is unfinished. Returns `RUN_EXIT`: `combineExits` over the active and paused missions, or
 * `error` when the disable fails (the unit restarts and tries again, bounded by its start limit).
 * A mission that appears after the last pass is not left behind: it drives on when the selector names
 * a mission the last pass did not step, and when one appears just as it disables the unit, it enables
 * the unit again and drives on (review nit: the start race).
 */
export async function driveRepo(store: CaptainStore, options: DriveRepoOptions): Promise<number> {
  const { unit, run, out, err } = options;
  for (;;) {
    // driveMissions returns only once a pass has stepped every mission repoMissions names.
    await driveMissions(store, repoMissions, { ...options, watch: watched });
    const started = store.meter.startedMissions();
    const open = store
      .listMissions()
      .filter((m) => started.has(m.slug) && (m.status === "active" || m.status === "paused"));
    const code = combineExits(open.map((m) => missionExit(store, m.slug, out)));
    const done = disableWhenDone(store, unit, run);
    if (done.kind === "failed") {
      err(done.reason);
      return RUN_EXIT.error;
    }
    if (done.kind === "disabled") {
      const late = unfinishedMissions(store);
      if (late.length === 0) {
        out(`no unfinished missions left; disabled ${unit}`);
        return code;
      }
      const again = run("systemctl", ["--user", "enable", unit]);
      if (again.status !== 0) {
        err(`systemctl --user enable ${unit} failed after ${late.join(", ")} appeared: ${firstLine(again)}`);
        return RUN_EXIT.error;
      }
      out(`${late.join(", ")} appeared as ${unit} disabled; enabled it again`);
      continue;
    }
    out(`${unit} stays enabled: unfinished missions ${done.unfinished.join(", ")}`);
    return code;
  }
}

/**
 * On SIGTERM, SIGINT or SIGHUP (`onStopSignal`), kills verify's live check groups, runs `close` (the wake's
 * `hc events` child, the store), then raises the same signal again with its default action, so the process
 * still ends by that signal and systemd and the shell see it. A foreground `kill <pid>` or Ctrl-C would
 * otherwise skip `finally` and leave `hc events` and a running proof or verify command behind.
 * Returns the function that removes the handlers.
 */
export function closeOnSignal(close: () => void, proc: NodeJS.Process = process): () => void {
  return onStopSignal(close, proc);
}

/**
 * N4 at the unit's (or a foreground run's) boot, under the driver lock: sweeps each mission's
 * `<drive>/proof-base`, but only for a drive `checkDrivePaths` accepts with no symlink from the repo down to it
 * (nit 8), so a link is never followed. A failure is a warning and the run goes on (nit 6): exiting 2 would
 * only make the unit restart into the same failure.
 */
export function sweepAtBoot(
  store: CaptainStore,
  root: string,
  out: (l: string) => void,
  err: (l: string) => void,
  git = "git",
): void {
  const dirs: string[] = [];
  for (const m of store.listMissions()) {
    const why =
      checkDrivePaths(m, store.listSlices(m.slug))[0]?.reason ?? unsafeBelow(m.driveDir, m.repoRoot);
    if (why) err(`warning: left mission ${m.slug}'s proof-base checkouts alone: ${why}`);
    else dirs.push(m.driveDir);
  }
  const r = sweepProofBases(root, dirs, git);
  for (const dir of r.removed) out(`removed ${dir}, a proof check's checkout a stopped Captain left`);
  for (const line of r.failed) err(`warning: ${line}; the run goes on`);
}
