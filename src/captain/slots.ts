import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { leaseExpired, mayTakeSlot } from "./kernel.js";

/** Slots in the machine pool unless a caller asks for another number. */
export const DEFAULT_SLOTS = 8;

/**
 * How long a lease lives past its last heartbeat. `runMission` beats its leases on a timer every ttl / 6, so a
 * lease lives as long as its service process does, and a crashed service frees its slots after this. Verify
 * runs `spawnSync`, which blocks that timer: a verify longer than this lets other services reclaim the leases.
 */
export const DEFAULT_LEASE_TTL_MS = 30 * 60_000;

/** The pool file's own schema version, apart from the Captain store's `SCHEMA_VERSION`. */
export const SLOTS_SCHEMA_VERSION = 1;

/** `${XDG_STATE_HOME:-~/.local/state}/pi-fabric-captain/slots.sqlite`: one pool for the machine. */
export function defaultSlotsPath(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const state = env.XDG_STATE_HOME || path.join(home, ".local", "state");
  return path.join(state, "pi-fabric-captain", "slots.sqlite");
}

/** The Captain service, by repo and mission, that holds a lease and beats it. */
export interface LeaseHolder {
  repoRoot: string;
  missionSlug: string;
}

export type LeaseKind = "worker" | "judge";

export interface SlotPoolOptions {
  /** The pool file. Production passes `defaultSlotsPath()`; tests pass a temp file. */
  path: string;
  /** Default `DEFAULT_SLOTS`. */
  cap?: number;
  /** Default `DEFAULT_LEASE_TTL_MS`. */
  ttlMs?: number;
  /** How long a write waits for another process's lock before it counts as busy. Default 5000. */
  busyTimeoutMs?: number;
}

/**
 * `full`: the kernel found no free slot. `held`: another holder leases this id. `busy`: the pool stayed
 * locked past its busy timeout. Each is a wait: the caller tries again at a later step.
 */
export type TakeResult =
  | { ok: true }
  | { ok: false; why: "full"; live: number; cap: number }
  | { ok: false; why: "held" | "busy" };

export interface SyncResult {
  /**
   * Live workers whose lease expired and was reclaimed, and that found no free slot to lease again: they run
   * unleased, so the step stops them.
   */
  lost: string[];
  /** The pool was locked past its busy timeout: nothing was beaten, leased or freed. */
  busy: boolean;
}

/** SQLITE_BUSY, extended codes too: another process held the pool's write lock past the busy timeout. */
export function isBusy(err: unknown): boolean {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" && (code & 0xff) === 5;
}

const holderKey = (h: LeaseHolder): string => JSON.stringify([h.repoRoot, h.missionSlug]);

interface LeaseRow {
  id: string;
  beat_at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS leases (
  id TEXT PRIMARY KEY,
  repo_root TEXT NOT NULL,
  mission_slug TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('worker', 'judge')),
  taken_at INTEGER NOT NULL,
  beat_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS leases_holder ON leases (repo_root, mission_slug);
`;

/**
 * The machine-wide slot pool every Captain service shares. Each write runs in one `BEGIN IMMEDIATE`
 * transaction, so services in several processes never both take the last slot. Whether a slot is free comes
 * from `kernel.mayTakeSlot`, whether a lease has expired from `kernel.leaseExpired`; an expired lease is
 * deleted (its slot is free again) whenever any holder takes or beats.
 */
export class SlotPool {
  readonly path: string;
  readonly cap: number;
  readonly ttlMs: number;
  private readonly db: DatabaseSync;
  /** Judge leases this instance (one per service process) took and has not released, by id: its heartbeat beats them. */
  private readonly judges = new Map<string, string>();

  constructor(options: SlotPoolOptions) {
    this.path = options.path;
    this.cap = options.cap ?? DEFAULT_SLOTS;
    this.ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    this.db = new DatabaseSync(this.path);
    try {
      this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(options.busyTimeoutMs ?? 5000))};`);
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.write(() => {
        const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
        if (row.user_version !== 0 && row.user_version !== SLOTS_SCHEMA_VERSION) {
          throw new Error(
            `${this.path} has slot pool schema ${row.user_version}, not ${SLOTS_SCHEMA_VERSION}. Move it aside to start fresh.`,
          );
        }
        this.db.exec(SCHEMA);
        this.db.exec(`PRAGMA user_version = ${SLOTS_SCHEMA_VERSION}`);
      });
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * Leases a slot for `id` when the kernel says one is free. Taking a lease `id` already holds beats it; an
   * id another holder leases is refused (`held`), and a pool locked past its busy timeout is `busy`.
   */
  take(id: string, holder: LeaseHolder, kind: LeaseKind, now: number): TakeResult {
    const r = this.busyOr(() => this.write(() => this.takeIn(id, holder, kind, now)), null);
    if (!r) return { ok: false, why: "busy" };
    if (r.ok && kind === "judge") this.judges.set(id, holderKey(holder));
    return r;
  }

  /** Frees `id`'s slot if `holder` leases it; another holder's lease stays. False when the pool was busy. */
  release(id: string, holder: LeaseHolder): boolean {
    this.judges.delete(id);
    return this.busyOr(() => {
      this.db
        .prepare("DELETE FROM leases WHERE id = ? AND repo_root = ? AND mission_slug = ?")
        .run(id, holder.repoRoot, holder.missionSlug);
      return true;
    }, false);
  }

  /** Judge leases this instance took for `holder` and has not released. */
  judgesHeld(holder: LeaseHolder): string[] {
    const key = holderKey(holder);
    return [...this.judges].filter(([, k]) => k === key).map(([id]) => id);
  }

  /**
   * The timer heartbeat: beats each of `ids` that `holder` leases, nothing else. It takes and frees nothing;
   * the step's `sync` does that. False when the pool was busy, so nothing was beaten.
   */
  beat(holder: LeaseHolder, ids: readonly string[], now: number): boolean {
    return this.busyOr(
      () =>
        this.write(() => {
          const beat = this.beatStmt();
          for (const id of ids) beat.run(now, id, holder.repoRoot, holder.missionSlug);
          return true;
        }),
      false,
    );
  }

  /**
   * The holder's per-step sync: beats each live worker's lease, leases again a live worker whose lease expired
   * and was reclaimed (only when the kernel finds a free slot), and frees the holder's other `worker` leases,
   * which a crash between taking and recording, or settling and releasing, left behind. Judge leases are
   * freed by the judge's own `finally`, or by the TTL if the process died. Assumes one driver per mission.
   */
  sync(holder: LeaseHolder, liveIds: readonly string[], now: number): SyncResult {
    const lost = this.busyOr(
      () =>
        this.write(() => {
          this.reclaim(now);
          const out: string[] = [];
          const beat = this.beatStmt();
          for (const id of liveIds) {
            if (beat.run(now, id, holder.repoRoot, holder.missionSlug).changes > 0) continue;
            if (!this.takeIn(id, holder, "worker", now).ok) out.push(id);
          }
          this.freeIn(holder, liveIds, "worker");
          return out;
        }),
      null,
    );
    return lost ? { lost, busy: false } : { lost: [], busy: true };
  }

  /**
   * Frees every lease of `holder`, of any kind, except `keep`: for a run's start, when nothing of the mission
   * is in flight but its live workers. False when the pool was busy.
   */
  freeHolder(holder: LeaseHolder, keep: readonly string[]): boolean {
    for (const [id, key] of this.judges)
      if (key === holderKey(holder) && !keep.includes(id)) this.judges.delete(id);
    return this.busyOr(
      () =>
        this.write(() => {
          this.freeIn(holder, keep, null);
          return true;
        }),
      false,
    );
  }

  /** Leases alive at `now`, across every holder: what `mayTakeSlot` counts. */
  live(now: number): number {
    const rows = this.db.prepare("SELECT id, beat_at FROM leases").all() as unknown as LeaseRow[];
    return rows.filter((r) => !leaseExpired(now, r.beat_at, this.ttlMs)).length;
  }

  /** Every lease id still stored, expired or not, oldest first (tests and status). */
  ids(): string[] {
    const rows = this.db.prepare("SELECT id FROM leases ORDER BY taken_at, rowid").all() as { id: string }[];
    return rows.map((r) => r.id);
  }

  private takeIn(id: string, holder: LeaseHolder, kind: LeaseKind, now: number): TakeResult {
    this.reclaim(now);
    if (this.beatStmt().run(now, id, holder.repoRoot, holder.missionSlug).changes > 0) return { ok: true };
    if (this.db.prepare("SELECT 1 FROM leases WHERE id = ?").get(id)) return { ok: false, why: "held" };
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM leases").get() as { n: number };
    const live = Number(row.n);
    if (!mayTakeSlot(live, this.cap)) return { ok: false, why: "full", live, cap: this.cap };
    this.db
      .prepare(
        "INSERT INTO leases (id, repo_root, mission_slug, kind, taken_at, beat_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, holder.repoRoot, holder.missionSlug, kind, now, now);
    return { ok: true };
  }

  private beatStmt() {
    return this.db.prepare(
      "UPDATE leases SET beat_at = ? WHERE id = ? AND repo_root = ? AND mission_slug = ?",
    );
  }

  /** Deletes the holder's leases (of `kind`, or any kind) not in `keep`. */
  private freeIn(holder: LeaseHolder, keep: readonly string[], kind: LeaseKind | null): void {
    const held = this.db
      .prepare("SELECT id, kind FROM leases WHERE repo_root = ? AND mission_slug = ?")
      .all(holder.repoRoot, holder.missionSlug) as { id: string; kind: string }[];
    const drop = this.db.prepare("DELETE FROM leases WHERE id = ?");
    const kept = new Set(keep);
    for (const r of held) if (!kept.has(r.id) && (kind === null || r.kind === kind)) drop.run(r.id);
  }

  /** `fn`, or `fallback` when the pool stayed locked past its busy timeout. Any other error throws. */
  private busyOr<T, F>(fn: () => T, fallback: F): T | F {
    try {
      return fn();
    } catch (err) {
      if (isBusy(err)) return fallback;
      throw err;
    }
  }

  /** Deletes every lease whose heartbeat stopped `ttlMs` or more ago: its slot is free again. */
  private reclaim(now: number): void {
    const rows = this.db.prepare("SELECT id, beat_at FROM leases").all() as unknown as LeaseRow[];
    const drop = this.db.prepare("DELETE FROM leases WHERE id = ?");
    for (const r of rows) if (leaseExpired(now, r.beat_at, this.ttlMs)) drop.run(r.id);
  }

  /** Runs `fn` in one `BEGIN IMMEDIATE` transaction, so two services never interleave a take. */
  private write<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}
