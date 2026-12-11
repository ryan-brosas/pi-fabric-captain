import { withDriverLock } from "../service/driver-lock.js";
import type { CaptainStore } from "../store.js";
import type { MissionRecord } from "../types.js";
import { runStep, type StepOptions, type StepResult } from "./runner.js";
import { beatLeases, leaseHolder } from "./slot.js";
import type { Wake } from "./wake.js";

export interface MissionRunOptions extends StepOptions {
  wait?: (ms: number) => Promise<void>;
  /** Wait between steps while workers run. Default 60 s. */
  intervalMs?: number;
  /**
   * Ends that wait early when a worker finishes (`HcEventWake`); `intervalMs` stays the backup timer.
   * When set, `wait` is not used.
   */
  wake?: Wake;
  /** Throws past this many steps. Default: no limit. */
  maxSteps?: number;
  /** Called after each step, before any wait, with the mission it stepped. */
  onStep?: (result: StepResult, slug: string) => void;
  /** How often the heartbeat beats this process's leases while the run lasts. Default `slots.ttlMs / 6`. */
  heartbeatMs?: number;
  /** Starts the heartbeat timer and returns its stop. Default: an unref'd `setInterval`. Tests drive it by hand. */
  every?: (beat: () => void, ms: number) => () => void;
}

/** Picks the missions one pass steps. `driveMissions` calls it again at the start of every pass. */
export type MissionSelector = (store: CaptainStore) => readonly string[];

export interface DriveResult {
  results: StepResult[];
  /** The missions the last pass stepped. */
  stepped: string[];
}

/**
 * Runs steps for one mission until it has nothing left to do (`driveMissions` with that one slug). Like
 * `driveMissions`, it holds the repo's driver lock while it runs (ADR 0001). It throws
 * `another Captain is driving this repo (pid N)` when another process holds it, and
 * `a step loop in this process (pid N) is already driving this repo` while another loop runs in this one.
 */
export async function runMission(
  store: CaptainStore,
  slug: string,
  options: MissionRunOptions,
): Promise<StepResult[]> {
  // One loop: it calls `drive` itself, since a second `withDriverLock` inside this one would be refused.
  const run = async () => (await drive(store, () => [slug], options)).results;
  return withDriverLock(store.repoRoot, { unit: false, slug }, run);
}

/**
 * The one step loop. Each pass re-reads `select` and runs one step for each mission it names, so
 * one mission's live workers never hold another back. Passes again at once after a pass where any step
 * changed something. After an idle pass it waits `intervalMs` (or the wake) while any mission has live
 * workers, a start waiting for a slot, or is an active mission with a token cap whose settled workers'
 * tokens are still pending a read: until a read succeeds or `TOKEN_READ_FAILURE_LIMIT` failures pause it.
 * With no token cap nothing pauses on failed reads, so it does not wait for them: their tokens stay pending
 * for a later run. A step whose effects all failed is idle, so a stuck effect waits instead of spinning. It
 * returns after an idle pass with nothing to wait for, unless `select` now names a mission that pass did
 * not step.
 *
 * It holds the repo's driver lock while it runs (ADR 0001): it borrows the lock when this process already
 * holds it (`run`, `run --unit`), else takes it, and throws `another Captain is driving this repo (pid N)`
 * when another process holds it. A second loop running at the same time in this process is refused too (re-check
 * N2), so two loops never share the lock. `runStep` is the low-level single step and takes no lock.
 *
 * With a slot pool, each mission joins the run's heartbeat just before its first step (its start sweep),
 * and one timer beats every joined mission's leases while the loop lasts. A beat's first error is
 * rethrown before the next step, so the run ends as an error (`RUN_EXIT.error`, which the unit restarts),
 * never mid-step.
 */
export async function driveMissions(
  store: CaptainStore,
  select: MissionSelector,
  options: MissionRunOptions,
): Promise<DriveResult> {
  return withDriverLock(store.repoRoot, { unit: false, slug: null }, () => drive(store, select, options));
}

async function drive(
  store: CaptainStore,
  select: MissionSelector,
  options: MissionRunOptions,
): Promise<DriveResult> {
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const intervalMs = options.intervalMs ?? 60_000;
  const maxSteps = options.maxSteps ?? Number.POSITIVE_INFINITY;
  const results: StepResult[] = [];
  const beat = new Heartbeat(store, options);
  try {
    for (;;) {
      const stepped = [...select(store)];
      let progressed = false;
      let busy = false;
      for (const slug of stepped) {
        if (beat.failure) throw beat.failure.error;
        if (results.length >= maxSteps)
          throw new Error(`Mission ${slug} still had work after ${maxSteps} steps`);
        beat.join(slug);
        const r = await runStep(store, slug, options);
        results.push(r);
        options.onStep?.(r, slug);
        progressed ||= r.progressed;
        // A start waiting for a slot waits for a later step; it never ends the run.
        busy ||= r.live > 0 || r.slotWaits > 0 || awaitingTokens(store, slug, options);
      }
      if (beat.failure) throw beat.failure.error;
      if (progressed) continue;
      if (!busy) {
        if (select(store).every((slug) => stepped.includes(slug))) return { results, stepped };
        continue;
      }
      if (options.wake) await options.wake.next(intervalMs);
      else await wait(intervalMs);
    }
  } finally {
    beat.stop();
  }
}

const everyInterval = (beat: () => void, ms: number): (() => void) => {
  const timer = setInterval(beat, ms);
  timer.unref();
  return () => clearInterval(timer);
};

type Holder = Pick<MissionRecord, "repoRoot" | "slug">;

/**
 * One drive's heartbeat over every mission it has joined (a lease holder is per mission: `leaseHolder`).
 * When a mission joins, nothing of it is in flight but its live workers, so every other lease of its holder
 * is freed (any kind): the start sweep, run once per mission per drive, when it first joins. Then one timer,
 * started at the first join, beats each joined mission's leases independent of steps, so a long step keeps
 * them and only a dead service lets them expire. A beat never throws out of the timer (that would exit 1,
 * the blocked code): it keeps the first error, records `slot.beat_error` on that mission, and the loop
 * rethrows it. A busy pool is not an error.
 */
class Heartbeat {
  failure: { error: unknown } | null = null;
  private readonly joined = new Map<string, Holder>();
  private stopTimer: (() => void) | null = null;

  constructor(
    private readonly store: CaptainStore,
    private readonly options: MissionRunOptions,
  ) {}

  join(slug: string): void {
    const { store, options } = this;
    const pool = options.slots;
    if (!pool || this.joined.has(slug)) return;
    const mission = store.getMission(slug);
    if (!mission) return;
    const now = options.now ?? Date.now;
    const live = store.listUnsettledWorkers(slug).map((w) => w.id);
    if (!pool.freeHolder(leaseHolder(mission), live)) {
      store.meter.slotEvent(slug, "slot.busy", { what: "start", at: now() });
    }
    this.joined.set(slug, { repoRoot: mission.repoRoot, slug: mission.slug });
    if (this.stopTimer) return;
    const ms = options.heartbeatMs ?? Math.max(1, Math.floor(pool.ttlMs / 6));
    this.stopTimer = (options.every ?? everyInterval)(() => this.tick(), ms);
  }

  stop(): void {
    this.stopTimer?.();
    this.stopTimer = null;
  }

  private tick(): void {
    const pool = this.options.slots;
    if (!pool) return;
    const now = this.options.now ?? Date.now;
    for (const mission of this.joined.values()) {
      try {
        beatLeases(this.store, mission, pool, now());
      } catch (error) {
        if (this.failure) continue;
        this.failure = { error };
        const message = error instanceof Error ? error.message : String(error);
        try {
          this.store.meter.slotEvent(mission.slug, "slot.beat_error", { error: message, at: now() });
        } catch {
          // The store may be failing too; the kept error still ends the run.
        }
      }
    }
  }
}

/**
 * An active mission with a token cap and a token source still has settled workers whose tokens no read
 * has charged. Without a token cap a source that stays down never pauses it, so waiting could not end.
 */
function awaitingTokens(store: CaptainStore, slug: string, options: StepOptions): boolean {
  if ((options.tokenSources ?? []).length === 0) return false;
  const mission = store.getMission(slug);
  if (mission?.status !== "active" || mission.caps.tokens === null) return false;
  return store.meter.tokensPending(slug).length > 0;
}
