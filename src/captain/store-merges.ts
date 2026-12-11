import type { DatabaseSync } from "node:sqlite";
import { refuseFrozen } from "./frozen.js";
import type { MergeWriter } from "./merge-writer.js";

/**
 * A merge started and not yet recorded: written in a guarded transaction right before `git merge`, and
 * cleared in the transaction that records the merge (`markSliceIntegrated`) or releases the slice
 * (`releaseSlice`). A row that outlives its step means the process died in between, so the next step undoes
 * that merge while the branch tip is still it (`recoverMerges`), unless the writer process still runs.
 * Part of `SCHEMA_VERSION` 7.
 */
export const MERGE_SCHEMA = `
    CREATE TABLE merges_in_flight (
      mission_slug TEXT NOT NULL,
      slice_id TEXT NOT NULL,
      pre_head TEXT NOT NULL,
      slice_head TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      writer_pid INTEGER NOT NULL,
      writer_boot TEXT NOT NULL,
      writer_start INTEGER NOT NULL,
      PRIMARY KEY (mission_slug, slice_id),
      FOREIGN KEY (mission_slug, slice_id) REFERENCES slices (mission_slug, id) ON DELETE CASCADE
    );
`;

/** One merge in flight: the integration head before it, the slice commit it merges, and who merges it. */
export interface MergeInFlight {
  missionSlug: string;
  sliceId: string;
  preHead: string;
  sliceHead: string;
  startedAt: number;
  writer: MergeWriter;
}

/** The two heads that name one merge. */
export type MergeHeads = Pick<MergeInFlight, "preHead" | "sliceHead">;

/** Thrown when a merge is recorded whose row another run settled or replaced: the branch may not hold it. */
export class MergeLostError extends Error {
  override name = "MergeLostError";
}

type RecordEvent = (missionSlug: string, kind: string, payload: unknown, sliceId?: string | null) => void;

export class MergeTable {
  constructor(
    private readonly db: DatabaseSync,
    private readonly recordEvent: RecordEvent,
    private readonly transaction: <T>(fn: () => T) => T,
  ) {}

  /**
   * Records a merge about to start. Throws `SliceFrozenError` when the slice may never change again (a
   * dropped slice or an ended mission), so nothing merges once End has committed.
   */
  begin(row: MergeInFlight): void {
    const { missionSlug, sliceId, writer } = row;
    this.transaction(() => {
      refuseFrozen(this.db, missionSlug, sliceId);
      this.db
        .prepare(
          "INSERT OR REPLACE INTO merges_in_flight (mission_slug, slice_id, pre_head, slice_head, started_at, writer_pid, writer_boot, writer_start) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          missionSlug,
          sliceId,
          row.preHead,
          row.sliceHead,
          row.startedAt,
          writer.pid,
          writer.bootId,
          writer.startTicks,
        );
    });
  }

  /**
   * Throws `MergeLostError` unless the slice's row still names this merge. Call it inside the transaction that
   * records the merge: another run's recovery settles the row when it undoes the merge.
   */
  refuseLost(missionSlug: string, sliceId: string, merge: MergeHeads): void {
    if (!this.db.isTransaction) throw new Error("refuseLost needs an open transaction");
    const row = this.get(missionSlug, sliceId);
    if (!row) throw new MergeLostError(`Slice ${sliceId}'s merge in flight is gone: another run settled it`);
    if (row.preHead !== merge.preHead || row.sliceHead !== merge.sliceHead) {
      throw new MergeLostError(
        `Slice ${sliceId}'s merge in flight is now ${row.sliceHead} onto ${row.preHead}, not this merge`,
      );
    }
  }

  list(missionSlug: string): MergeInFlight[] {
    const rows = this.db
      .prepare("SELECT * FROM merges_in_flight WHERE mission_slug = ? ORDER BY started_at, slice_id")
      .all(missionSlug) as Record<string, unknown>[];
    return rows.map((r) => ({
      missionSlug: String(r.mission_slug),
      sliceId: String(r.slice_id),
      preHead: String(r.pre_head),
      sliceHead: String(r.slice_head),
      startedAt: Number(r.started_at),
      writer: {
        pid: Number(r.writer_pid),
        bootId: String(r.writer_boot),
        startTicks: Number(r.writer_start),
      },
    }));
  }

  get(missionSlug: string, sliceId: string): MergeInFlight | null {
    return this.list(missionSlug).find((m) => m.sliceId === sliceId) ?? null;
  }

  /** Forgets the slice's merge in flight. Call it in the transaction that records or releases the merge. */
  clear(missionSlug: string, sliceId: string): void {
    this.db
      .prepare("DELETE FROM merges_in_flight WHERE mission_slug = ? AND slice_id = ?")
      .run(missionSlug, sliceId);
  }

  /**
   * Clears a merge in flight that `undoMerge` handled, with an event when it changed or left the branch:
   * `merge.undone`, or `merge.left` (the tip moved, so the merge stays and only this event shows it).
   */
  settle(row: MergeInFlight, undo: { outcome: string; reason?: string }, at: number): void {
    this.transaction(() => {
      this.clear(row.missionSlug, row.sliceId);
      if (undo.outcome === "nothing") return;
      const payload = { preHead: row.preHead, sliceHead: row.sliceHead, reason: undo.reason, at };
      this.recordEvent(row.missionSlug, `merge.${undo.outcome}`, payload, row.sliceId);
    });
  }
}
