import type { DatabaseSync } from "node:sqlite";

/** Tables for 4.3 metering. `createSchema` runs this on a new database. */
export const METER_SCHEMA = `
    CREATE TABLE worker_meter (
      worker_id TEXT PRIMARY KEY REFERENCES workers(id) ON DELETE CASCADE,
      mission_slug TEXT NOT NULL,
      seconds INTEGER NOT NULL DEFAULT 0,
      tokens INTEGER NOT NULL DEFAULT 0,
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

/** Why a mission stopped starting workers. `caps`: a cap was reached (4.3b's card answers it). */
export type PauseCause = "caps";

/** The last pause of a mission. Read it while `mission.status` is `paused`. */
export interface MissionPause {
  missionSlug: string;
  cause: PauseCause;
  /** For a cap: `startRefusal`'s text, for example `Cap reached: tokens 120/100`. */
  reason: string;
  pausedAt: number;
}

type RecordEvent = (missionSlug: string, kind: string, payload: unknown, sliceId?: string | null) => void;
type WholeNumber = (what: string, n: unknown) => number;

/** The `worker_meter` and `mission_pauses` tables. `CaptainStore` wraps each write in a transaction. */
export class MeterTable {
  constructor(
    private readonly db: DatabaseSync,
    private readonly recordEvent: RecordEvent,
    private readonly wholeNumber: WholeNumber,
  ) {}

  /** What each worker of a mission has been charged, by worker id. Unmetered workers are absent. */
  charged(missionSlug: string): Record<string, Charged> {
    const rows = this.db
      .prepare("SELECT worker_id, seconds, tokens FROM worker_meter WHERE mission_slug = ?")
      .all(missionSlug) as { worker_id: string; seconds: number; tokens: number }[];
    return Object.fromEntries(
      rows.map((r) => [r.worker_id, { seconds: Number(r.seconds), tokens: Number(r.tokens) }]),
    );
  }

  /**
   * Raises a worker's charged totals to `totals` and returns what that adds. A total below what is
   * already charged adds nothing, so charging the same totals twice adds them once.
   */
  charge(missionSlug: string, workerId: string, totals: Charged, at: number): Charged {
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
        `INSERT INTO worker_meter (worker_id, mission_slug, seconds, tokens, metered_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(worker_id) DO UPDATE SET
           seconds = max(seconds, excluded.seconds),
           tokens = max(tokens, excluded.tokens),
           metered_at = excluded.metered_at`,
      )
      .run(workerId, missionSlug, seconds, tokens, this.wholeNumber("meter.at", at));
    return added;
  }

  /** Pauses an active mission and records why. Returns false when the mission was not active. */
  pause(missionSlug: string, cause: PauseCause, reason: string, at: number): boolean {
    const res = this.db
      .prepare("UPDATE missions SET status = 'paused', updated_at = ? WHERE slug = ? AND status = 'active'")
      .run(this.wholeNumber("pause.at", at), missionSlug);
    if (res.changes === 0) return false;
    this.db
      .prepare(
        `INSERT INTO mission_pauses (mission_slug, cause, reason, paused_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(mission_slug) DO UPDATE SET
           cause = excluded.cause, reason = excluded.reason, paused_at = excluded.paused_at`,
      )
      .run(missionSlug, cause, reason, at);
    this.recordEvent(missionSlug, "mission.paused", { cause, reason, at });
    return true;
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
}
