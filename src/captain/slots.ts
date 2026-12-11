import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { leaseExpired, mayTakeSlot } from "./kernel.js";

/** Slots in the machine pool unless a caller asks for another number. */
export const DEFAULT_SLOTS = 8;

/**
 * How long a lease lives past its last heartbeat. Holders beat once per step, and one step can run a judge
 * (10 min timeout) or a long verify, so this is well past both: a crashed service frees its slots after it.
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
}

export type TakeResult = { ok: true } | { ok: false; live: number; cap: number };

export interface SyncResult {
  /** Live workers whose lease expired and was reclaimed, and that found no free slot to lease again. */
  lost: string[];
}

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

  constructor(options: SlotPoolOptions) {
    this.path = options.path;
    this.cap = options.cap ?? DEFAULT_SLOTS;
    this.ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    this.db = new DatabaseSync(this.path);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000;");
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

  /** Leases a slot for `id` when the kernel says one is free. Taking a lease `id` already holds beats it. */
  take(id: string, holder: LeaseHolder, kind: LeaseKind, now: number): TakeResult {
    return this.write(() => this.takeIn(id, holder, kind, now));
  }

  /** Frees `id`'s slot, if it holds one. */
  release(id: string): void {
    this.db.prepare("DELETE FROM leases WHERE id = ?").run(id);
  }

  /**
   * The holder's heartbeat, once per step: beats each live worker's lease, leases again a live worker whose
   * lease expired and was reclaimed (only when the kernel finds a free slot), and frees every other lease
   * the holder has, which a crash between taking and recording, or settling and releasing, left behind.
   */
  sync(holder: LeaseHolder, liveIds: readonly string[], now: number): SyncResult {
    return this.write(() => {
      this.reclaim(now);
      const lost: string[] = [];
      const beat = this.db.prepare("UPDATE leases SET beat_at = ? WHERE id = ?");
      for (const id of liveIds) {
        if (beat.run(now, id).changes > 0) continue;
        if (!this.takeIn(id, holder, "worker", now).ok) lost.push(id);
      }
      const keep = new Set(liveIds);
      const held = this.db
        .prepare("SELECT id FROM leases WHERE repo_root = ? AND mission_slug = ?")
        .all(holder.repoRoot, holder.missionSlug) as { id: string }[];
      const drop = this.db.prepare("DELETE FROM leases WHERE id = ?");
      for (const { id } of held) if (!keep.has(id)) drop.run(id);
      return { lost };
    });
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
    if (this.db.prepare("UPDATE leases SET beat_at = ? WHERE id = ?").run(now, id).changes > 0) {
      return { ok: true };
    }
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM leases").get() as { n: number };
    const live = Number(row.n);
    if (!mayTakeSlot(live, this.cap)) return { ok: false, live, cap: this.cap };
    this.db
      .prepare(
        "INSERT INTO leases (id, repo_root, mission_slug, kind, taken_at, beat_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, holder.repoRoot, holder.missionSlug, kind, now, now);
    return { ok: true };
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
