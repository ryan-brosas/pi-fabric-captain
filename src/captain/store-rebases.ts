import type { DatabaseSync } from "node:sqlite";
import type { RebaseRecord } from "./types.js";

/** How Captain's rebase of a slice branch ended. */
export type RebaseEnd =
  /** The branch now sits on the integration head; its verify receipt no longer holds. */
  | { kind: "clean" }
  /** git stopped on a conflict and the rebase was aborted: the branch is where it was. */
  | { kind: "conflict"; files: string[]; onto: string }
  /** It never ran, or failed before changing the branch. */
  | { kind: "failed" }
  /** A rebase left in a reopened slice's worktree was aborted, or none was left: the branch is where it was. */
  | { kind: "recovered" };

type RecordEvent = (missionSlug: string, kind: string, payload: unknown, sliceId: string) => void;

function rowToRebase(row: Record<string, unknown>): RebaseRecord {
  let files: string[] = [];
  try {
    files = JSON.parse(String(row.conflict_files)) as string[];
  } catch {
    files = [];
  }
  return {
    missionSlug: String(row.mission_slug),
    sliceId: String(row.slice_id),
    rebasing: Number(row.rebasing) === 1,
    rebuilds: Number(row.rebuilds),
    conflictFiles: files,
    conflictOnto:
      row.conflict_onto === null || row.conflict_onto === undefined ? null : String(row.conflict_onto),
    updatedAt: Number(row.updated_at),
  };
}

/** The `rebases` table. `CaptainStore` wraps each write in a transaction. */
export class RebaseTable {
  constructor(
    private readonly db: DatabaseSync,
    private readonly recordEvent: RecordEvent,
  ) {}

  get(missionSlug: string, sliceId: string): RebaseRecord | null {
    const row = this.db
      .prepare("SELECT * FROM rebases WHERE mission_slug = ? AND slice_id = ?")
      .get(missionSlug, sliceId) as Record<string, unknown> | undefined;
    return row ? rowToRebase(row) : null;
  }

  list(missionSlug: string): RebaseRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM rebases WHERE mission_slug = ? ORDER BY slice_id")
      .all(missionSlug) as Record<string, unknown>[];
    return rows.map(rowToRebase);
  }

  /** Marks a rebase as started, before git runs, so a crash mid-rebase is found by the next step. */
  begin(missionSlug: string, sliceId: string, at: number): RebaseRecord {
    this.db
      .prepare(
        `INSERT INTO rebases (mission_slug, slice_id, rebasing, updated_at) VALUES (?, ?, 1, ?)
         ON CONFLICT (mission_slug, slice_id) DO UPDATE SET rebasing = 1, updated_at = excluded.updated_at`,
      )
      .run(missionSlug, sliceId, at);
    this.recordEvent(missionSlug, "slice.rebase.begin", {}, sliceId);
    return this.must(missionSlug, sliceId);
  }

  /**
   * Clears the mark. A clean rebase moved the branch, so it also drops the verify receipt: verify runs again.
   * Records the integration head a conflicted rebase stopped on, and clears it after any other end.
   */
  end(missionSlug: string, sliceId: string, end: RebaseEnd, at: number): RebaseRecord {
    const files = end.kind === "conflict" ? JSON.stringify(end.files) : null;
    this.db
      .prepare(
        `UPDATE rebases SET rebasing = 0, conflict_files = COALESCE(?, conflict_files), conflict_onto = ?,
         updated_at = ? WHERE mission_slug = ? AND slice_id = ?`,
      )
      .run(
        end.kind === "clean" ? "[]" : files,
        end.kind === "conflict" ? end.onto : null,
        at,
        missionSlug,
        sliceId,
      );
    if (end.kind === "clean") {
      this.db
        .prepare("UPDATE slices SET verify_receipt = NULL, updated_at = ? WHERE mission_slug = ? AND id = ?")
        .run(at, missionSlug, sliceId);
    }
    this.recordEvent(missionSlug, "slice.rebase.end", end, sliceId);
    return this.must(missionSlug, sliceId);
  }

  /**
   * Sends a completed slice back to a builder to resolve a conflicted rebase: counts the rebuild, drops the
   * verify receipt, clears the head its rebase conflicted on (the builder rebases it), and records the reason.
   * Returns a refusal when the slice is no longer completed.
   */
  rebuild(missionSlug: string, sliceId: string, reason: string, at: number): string | null {
    const row = this.db
      .prepare("SELECT status FROM slices WHERE mission_slug = ? AND id = ?")
      .get(missionSlug, sliceId) as { status: string } | undefined;
    if (!row) return `Unknown slice: ${sliceId}`;
    if (row.status !== "completed") return `Slice ${sliceId} is ${row.status}, not completed`;
    this.db
      .prepare(
        `INSERT INTO rebases (mission_slug, slice_id, rebuilds, updated_at) VALUES (?, ?, 1, ?)
         ON CONFLICT (mission_slug, slice_id) DO UPDATE SET rebuilds = rebuilds + 1, conflict_onto = NULL,
         updated_at = excluded.updated_at`,
      )
      .run(missionSlug, sliceId, at);
    this.db
      .prepare(
        `UPDATE slices SET status = 'in_progress', verify_receipt = NULL, last_error = ?, updated_at = ?
         WHERE mission_slug = ? AND id = ?`,
      )
      .run(reason, at, missionSlug, sliceId);
    this.recordEvent(missionSlug, "slice.rebuild", { reason }, sliceId);
    return null;
  }

  private must(missionSlug: string, sliceId: string): RebaseRecord {
    const r = this.get(missionSlug, sliceId);
    if (!r) throw new Error(`Failed to reload rebase of ${sliceId}`);
    return r;
  }
}
