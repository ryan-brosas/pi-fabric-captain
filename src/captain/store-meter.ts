import type { DatabaseSync } from "node:sqlite";
import { resolveCaps } from "./caps.js";
import { TOKEN_ERROR_MAX } from "./step/tokens.js";
import type { Caps, Spend, WorkerRecord } from "./types.js";

/**
 * Tables for 4.3 metering. `createSchema` runs this on a new database only, so any change here bumps
 * `SCHEMA_VERSION` (nothing migrates while v0.2 is a pre-release). `tokens_final`: a token read
 * succeeded after the worker settled, so its tokens are fully charged. `token_failures`: token reads in a
 * row that failed for the worker, running or settled (see `TOKEN_READ_FAILURE_LIMIT`).
 */
export const METER_SCHEMA = `
    CREATE TABLE worker_meter (
      worker_id TEXT PRIMARY KEY REFERENCES workers(id) ON DELETE CASCADE,
      mission_slug TEXT NOT NULL,
      seconds INTEGER NOT NULL DEFAULT 0,
      tokens INTEGER NOT NULL DEFAULT 0,
      tokens_final INTEGER NOT NULL DEFAULT 0,
      token_failures INTEGER NOT NULL DEFAULT 0,
      metered_at INTEGER NOT NULL
    );
    CREATE INDEX worker_meter_mission ON worker_meter (mission_slug);

    CREATE TABLE mission_pauses (
      mission_slug TEXT PRIMARY KEY REFERENCES missions(slug) ON DELETE CASCADE,
      cause TEXT NOT NULL,
      reason TEXT NOT NULL,
      paused_at INTEGER NOT NULL
    );
`;

/** What one worker has been charged to the mission's spend so far: totals, not deltas. */
export interface Charged {
  seconds: number;
  tokens: number;
}

/**
 * Slot pool events (4.3b). `slot.lost`: a live worker's lease was reclaimed and no slot was free, so the step
 * stops it. `slot.busy`: the pool stayed locked past its busy timeout, so a sync, heartbeat or release was skipped.
 * `slot.beat_error`: the heartbeat timer caught another error; the run rethrows it before its next step.
 */
export type SlotEventKind = "slot.lost" | "slot.busy" | "slot.beat_error";

/**
 * Why a mission stopped starting workers. `caps`: a cap was reached (4.3b's card answers it). `pi`: a Pi
 * session paused it (`captain.pause`); its reason names who.
 */
export type PauseCause = "caps" | "pi";

/** The spend caps `captain.set_caps` may change. Tokens and minutes stay set (pre-flight needs both). */
export type CapsChange = Partial<Pick<Caps, "tokens" | "minutes" | "dollarCents">>;

/** The last pause of a mission. Read it while `mission.status` is `paused`. */
export interface MissionPause {
  missionSlug: string;
  cause: PauseCause;
  /** For a cap: `startRefusal`'s text, for example `Cap reached: tokens 120/100`. */
  reason: string;
  pausedAt: number;
}

/**
 * `before` with a `captain.set_caps` change applied, or a RangeError: token and minute caps stay whole
 * numbers of at least 1, the dollar cap is whole cents, and every cap must fit the kernel once scaled.
 * Answering a cap card's `raise-caps` checks its values with this too.
 */
export function changedCaps(before: Caps, change: CapsChange): Caps {
  for (const key of ["tokens", "minutes"] as const) {
    const v = change[key];
    if (v !== undefined && (typeof v !== "number" || v < 1))
      throw new RangeError(`caps.${key} must stay set to a whole number of at least 1, got ${String(v)}`);
  }
  return resolveCaps(change, before);
}

/** What `MeterTable` needs from `CaptainStore`. */
export interface MeterStore {
  recordEvent(missionSlug: string, kind: string, payload: unknown, sliceId?: string): void;
  wholeNumber(what: string, n: unknown): number;
  transaction<T>(fn: () => T): T;
  addSpend(missionSlug: string, spend: Partial<Spend>): unknown;
  writeSnapshot(missionSlug: string): unknown;
  toWorker(row: Record<string, unknown>): WorkerRecord;
  /** Opens the card of a pause the service set by itself; called in the pause's transaction. */
  openPauseCard(missionSlug: string, reason: string, at: number): unknown;
  /** Cancels an open pause card: the mission was resumed another way. */
  cancelPauseCard(missionSlug: string, why: string, at: number): void;
  /** Cancels every open card of a mission; called in `end`'s transaction. */
  cancelOpenCards(missionSlug: string, why: string, at: number): unknown;
}

/** The `worker_meter` and `mission_pauses` tables, reached as `store.meter`. Each write is one transaction. */
export class MeterTable {
  constructor(
    private readonly db: DatabaseSync,
    private readonly store: MeterStore,
  ) {}

  private wholeNumber(what: string, n: unknown): number {
    return this.store.wholeNumber(what, n);
  }

  /** What each worker of a mission has been charged, by worker id. Unmetered workers are absent. */
  charged(missionSlug: string): Record<string, Charged> {
    const rows = this.db
      .prepare("SELECT worker_id, seconds, tokens FROM worker_meter WHERE mission_slug = ?")
      .all(missionSlug) as { worker_id: string; seconds: number; tokens: number }[];
    return Object.fromEntries(
      rows.map((r) => [r.worker_id, { seconds: Number(r.seconds), tokens: Number(r.tokens) }]),
    );
  }

  /** Failed token reads in a row of each worker, running or settled, by worker id. Absent: none. */
  tokenFailures(missionSlug: string): Record<string, number> {
    const rows = this.db
      .prepare(
        "SELECT worker_id, token_failures FROM worker_meter WHERE mission_slug = ? AND token_failures > 0",
      )
      .all(missionSlug) as { worker_id: string; token_failures: number }[];
    return Object.fromEntries(rows.map((r) => [r.worker_id, Number(r.token_failures)]));
  }

  /**
   * Settled workers whose tokens are not fully charged: no token read has succeeded since they
   * settled. A step reads their tokens again until one does.
   */
  tokensPending(missionSlug: string): WorkerRecord[] {
    const rows = this.db
      .prepare(
        `SELECT w.* FROM workers w LEFT JOIN worker_meter m ON m.worker_id = w.id
         WHERE w.mission_slug = ? AND w.ended_at IS NOT NULL AND coalesce(m.tokens_final, 0) = 0
         ORDER BY w.started_at, w.id`,
      )
      .all(missionSlug) as Record<string, unknown>[];
    return rows.map((r) => this.store.toWorker(r));
  }

  /**
   * Settled workers charged fewer whole seconds than they ran, from `started_at` to `ended_at`: a stop
   * that took time after the last charge, or a step that crashed between settling and metering.
   */
  secondsOwed(missionSlug: string): WorkerRecord[] {
    const rows = this.db
      .prepare(
        `SELECT w.* FROM workers w LEFT JOIN worker_meter m ON m.worker_id = w.id
         WHERE w.mission_slug = ? AND w.ended_at IS NOT NULL
           AND coalesce(m.seconds, 0) < (w.ended_at - w.started_at) / 1000
         ORDER BY w.started_at, w.id`,
      )
      .all(missionSlug) as Record<string, unknown>[];
    return rows.map((r) => this.store.toWorker(r));
  }

  /**
   * Raises a worker's charged totals to `totals`, adds the difference to the mission's spend in the
   * same transaction, and returns what that adds. A total below what is already charged adds nothing,
   * so charging the same totals twice adds them once. `final`: the tokens read was after the worker
   * settled, so it leaves `tokensPending`. `tokenRead`: this step read the worker's tokens; `failed` adds
   * one to its failed reads in a row in SQL, `ok` resets them to 0, absent keeps them. Adding in SQL, not
   * writing a count from a snapshot, means two overlapping steps never lower the count.
   */
  charge(
    missionSlug: string,
    workerId: string,
    totals: Charged,
    at: number,
    final = false,
    tokenRead?: "ok" | "failed",
  ): Charged {
    return this.store.transaction(() => {
      const added = this.raise(missionSlug, workerId, totals, at, final, tokenRead);
      if (added.seconds > 0 || added.tokens > 0) {
        this.store.addSpend(missionSlug, { workerSeconds: added.seconds, tokens: added.tokens });
      }
      return added;
    });
  }

  private raise(
    missionSlug: string,
    workerId: string,
    totals: Charged,
    at: number,
    final: boolean,
    tokenRead: "ok" | "failed" | undefined,
  ): Charged {
    const seconds = this.wholeNumber("meter.seconds", totals.seconds);
    const tokens = this.wholeNumber("meter.tokens", totals.tokens);
    const row = this.db
      .prepare("SELECT seconds, tokens FROM worker_meter WHERE worker_id = ?")
      .get(workerId) as { seconds: number; tokens: number } | undefined;
    const before = { seconds: Number(row?.seconds ?? 0), tokens: Number(row?.tokens ?? 0) };
    const added = {
      seconds: Math.max(0, seconds - before.seconds),
      tokens: Math.max(0, tokens - before.tokens),
    };
    this.db
      .prepare(
        `INSERT INTO worker_meter (worker_id, mission_slug, seconds, tokens, tokens_final, token_failures, metered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(worker_id) DO UPDATE SET
           seconds = max(seconds, excluded.seconds),
           tokens = max(tokens, excluded.tokens),
           tokens_final = max(tokens_final, excluded.tokens_final),
           token_failures = CASE ? WHEN 'failed' THEN token_failures + 1 WHEN 'ok' THEN 0 ELSE token_failures END,
           metered_at = excluded.metered_at`,
      )
      .run(
        workerId,
        missionSlug,
        seconds,
        tokens,
        final ? 1 : 0,
        tokenRead === "failed" ? 1 : 0,
        this.wholeNumber("meter.at", at),
        tokenRead ?? null,
      );
    return added;
  }

  /** Records failed token reads as one `meter.token_error` event; each error text is cut to `TOKEN_ERROR_MAX`. */
  tokenErrors(missionSlug: string, errors: readonly { source: string; error: string }[], at: number): void {
    if (errors.length === 0) return;
    const cut = errors.map((e) => ({ source: e.source, error: e.error.slice(0, TOKEN_ERROR_MAX) }));
    this.store.recordEvent(missionSlug, "meter.token_error", { at, errors: cut });
  }

  /** Pauses an active mission and records why. Returns false when the mission was not active. */
  pause(missionSlug: string, cause: PauseCause, reason: string, at: number, by?: string): boolean {
    const paused = this.store.transaction(() => this.pauseRow(missionSlug, cause, reason, at, by));
    if (paused) this.store.writeSnapshot(missionSlug);
    return paused;
  }

  private pauseRow(
    missionSlug: string,
    cause: PauseCause,
    reason: string,
    at: number,
    by: string | undefined,
  ): boolean {
    const when = this.wholeNumber("pause.at", at);
    const res = this.db
      .prepare("UPDATE missions SET status = 'paused', updated_at = ? WHERE slug = ? AND status = 'active'")
      .run(when, missionSlug);
    if (res.changes === 0) return false;
    this.db
      .prepare(
        `INSERT INTO mission_pauses (mission_slug, cause, reason, paused_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(mission_slug) DO UPDATE SET
           cause = excluded.cause, reason = excluded.reason, paused_at = excluded.paused_at`,
      )
      .run(missionSlug, cause, reason, when);
    const event = by === undefined ? { cause, reason, at: when } : { cause, by, reason, at: when };
    this.store.recordEvent(missionSlug, "mission.paused", event);
    // Any pause the service sets by itself asks you, in the same transaction; a Pi pause does not.
    if (cause !== "pi") this.store.openPauseCard(missionSlug, reason, when);
    return true;
  }

  /**
   * Sets a paused mission active again and records who resumed it (`mission.resumed`). Returns false when
   * it was not paused. A cap still reached pauses it again at the next step.
   */
  resume(missionSlug: string, by: string, reason: string, at: number): boolean {
    const resumed = this.store.transaction(() => {
      const when = this.wholeNumber("resume.at", at);
      const res = this.db
        .prepare("UPDATE missions SET status = 'active', updated_at = ? WHERE slug = ? AND status = 'paused'")
        .run(when, missionSlug);
      if (res.changes === 0) return false;
      const pausedFor = this.lastPause(missionSlug)?.cause ?? null;
      this.store.recordEvent(missionSlug, "mission.resumed", { by, reason, at: when, pausedFor });
      this.store.cancelPauseCard(missionSlug, `resumed by ${by}`, when);
      return true;
    });
    if (resumed) this.store.writeSnapshot(missionSlug);
    return resumed;
  }

  /**
   * Changes a mission's spend caps and records the change (`mission.caps`). Token and minute caps stay
   * whole numbers of at least 1; the dollar cap is whole cents. Refuses a finished mission. Spend is
   * untouched: a cap below it pauses the mission at the next step, as any cap does.
   */
  setCaps(missionSlug: string, change: CapsChange, by: string, at: number): Caps {
    const caps = this.store.transaction(() => {
      const row = this.db.prepare("SELECT * FROM missions WHERE slug = ?").get(missionSlug) as
        | Record<string, unknown>
        | undefined;
      if (!row) throw new Error(`Unknown mission: ${missionSlug}`);
      if (row.status === "completed" || row.status === "aborted")
        throw new Error(`mission ${missionSlug} is ${String(row.status)}; its caps can't change`);
      const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
      const before: Caps = {
        tokens: num(row.token_cap),
        minutes: num(row.minute_cap),
        dollarCents: num(row.dollar_cap_cents),
        gracePercent: Number(row.grace_percent),
        maxRetries: Number(row.max_retries),
        maxSplitDepth: Number(row.max_split_depth),
      };
      const next = changedCaps(before, change);
      const when = this.wholeNumber("caps.at", at);
      this.db
        .prepare(
          "UPDATE missions SET token_cap = ?, minute_cap = ?, dollar_cap_cents = ?, updated_at = ? WHERE slug = ?",
        )
        .run(next.tokens, next.minutes, next.dollarCents, when, missionSlug);
      const spendCaps = (c: Caps) => ({ tokens: c.tokens, minutes: c.minutes, dollarCents: c.dollarCents });
      const event = { by, at: when, before: spendCaps(before), after: spendCaps(next) };
      this.store.recordEvent(missionSlug, "mission.caps", event);
      return next;
    });
    this.store.writeSnapshot(missionSlug);
    return caps;
  }

  /**
   * Ends a mission early from its pause card: status `aborted`, which no start or step resumes. Its
   * branches and worktrees stay. In the same transaction every slice not integrated, split or already
   * dropped becomes `dropped` (laws/slice.laws.ts: ending a mission drops every slice not merged or
   * split), with a reason that says the mission ended, and every open card of the mission is cancelled
   * ("mission ended"). Returns false when it was already finished.
   */
  end(missionSlug: string, by: string, at: number): boolean {
    const when = this.wholeNumber("end.at", at);
    return this.store.transaction(() => {
      const res = this.db
        .prepare(
          "UPDATE missions SET status = 'aborted', updated_at = ? WHERE slug = ? AND status IN ('active', 'paused')",
        )
        .run(when, missionSlug);
      if (res.changes === 0) return false;
      this.store.recordEvent(missionSlug, "mission.ended", { early: true, by, at: when });
      const note = `Dropped: mission ended early by ${by}`;
      const ids = this.db
        .prepare(
          "SELECT id FROM slices WHERE mission_slug = ? AND status NOT IN ('integrated', 'split', 'dropped') ORDER BY id",
        )
        .all(missionSlug) as { id: string }[];
      const drop = this.db.prepare(
        "UPDATE slices SET status = 'dropped', last_error = ?, updated_at = ? WHERE mission_slug = ? AND id = ?",
      );
      for (const { id } of ids) {
        drop.run(note, when, missionSlug, id);
        this.store.recordEvent(missionSlug, "slice.dropped", { note, missionEnded: true }, id);
      }
      this.store.cancelOpenCards(missionSlug, "mission ended", when);
      return true;
    });
  }

  /** The mission's last pause, or null if it never paused. */
  lastPause(missionSlug: string): MissionPause | null {
    const row = this.db.prepare("SELECT * FROM mission_pauses WHERE mission_slug = ?").get(missionSlug) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      missionSlug: String(row.mission_slug),
      cause: String(row.cause) as PauseCause,
      reason: String(row.reason),
      pausedAt: Number(row.paused_at),
    };
  }

  /**
   * Records that `start` launched the mission (`mission.started`): its pre-flight passed and the unit was
   * written. Only such missions are driven by the repo's unit; one Pi created but never started stays untouched.
   */
  markStarted(missionSlug: string, info: { release: string; unit: string; at: number }): void {
    const at = this.wholeNumber("start.at", info.at);
    this.store.recordEvent(missionSlug, "mission.started", { release: info.release, unit: info.unit, at });
  }

  /**
   * The slugs of every mission started, at any time: `start` launched it (`markStarted`), or it has a worker
   * record and no manual mark. Only a driver creates a worker (a 4.5a unit, which wrote no `mission.started`,
   * or a foreground `run`), so a mission one was driving before an upgrade stays the unit's (re-check MF1).
   * A mission run by hand first (`markManual`) stays yours until `start` (Q50).
   */
  startedMissions(): Set<string> {
    const rows = this.db
      .prepare(
        "SELECT mission_slug FROM events WHERE kind = 'mission.started' UNION SELECT mission_slug FROM workers " +
          "WHERE mission_slug NOT IN (SELECT mission_slug FROM events WHERE kind = 'mission.manual')",
      )
      .all() as { mission_slug: string }[];
    return new Set(rows.map((r) => String(r.mission_slug)));
  }

  /** Missions run by hand (`mission.manual`) and never started since: the service leaves them to you (Q50). */
  manualMissions(): Set<string> {
    const rows = this.db
      .prepare(
        "SELECT mission_slug FROM events WHERE kind = 'mission.manual' EXCEPT " +
          "SELECT mission_slug FROM events WHERE kind = 'mission.started'",
      )
      .all() as { mission_slug: string }[];
    return new Set(rows.map((r) => String(r.mission_slug)));
  }

  /**
   * A foreground `run` marks its mission manual (`mission.manual`), so it stays yours until `start`, but only
   * when the mission doesn't count for the service yet and has no mark: one the service drives, or a 4.5a
   * one with worker records, stays the service's. Returns whether it wrote the mark.
   */
  markManual(missionSlug: string, info: { pid: number; at: number }): boolean {
    const at = this.wholeNumber("manual.at", info.at);
    return this.store.transaction(() => {
      if (this.startedMissions().has(missionSlug) || this.manualMissions().has(missionSlug)) return false;
      this.store.recordEvent(missionSlug, "mission.manual", { pid: info.pid, at });
      return true;
    });
  }

  /** Records a slot pool event for the mission (the slot pool lives in its own file, outside this store). */
  slotEvent(missionSlug: string, kind: SlotEventKind, payload: Record<string, unknown>): void {
    this.store.recordEvent(missionSlug, kind, payload);
  }
}
