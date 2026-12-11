import type { DatabaseSync } from "node:sqlite";

/**
 * Thrown by a store write that would change a slice whose status may never change again: a dropped slice,
 * or any slice of a completed or aborted mission (laws/slice.laws.ts: an ended mission's slices never
 * change). Two runs of one mission can overlap, so End can commit between one run's snapshot and its writes;
 * each write checks inside its own transaction. The step reads this as a refused effect, not a crash.
 */
export class SliceFrozenError extends Error {
  override name = "SliceFrozenError";
}

/** Why this slice may never change again, or null when it may. Read it inside the write's transaction. */
export function frozenReason(db: DatabaseSync, missionSlug: string, sliceId: string): string | null {
  const mission = db.prepare("SELECT status FROM missions WHERE slug = ?").get(missionSlug) as
    | { status: string }
    | undefined;
  if (mission && (mission.status === "completed" || mission.status === "aborted"))
    return `Mission ${missionSlug} is ${mission.status}; its slices never change`;
  const slice = db
    .prepare("SELECT status FROM slices WHERE mission_slug = ? AND id = ?")
    .get(missionSlug, sliceId) as { status: string } | undefined;
  if (slice?.status === "dropped") return `Slice ${sliceId} is dropped; it never changes again`;
  return null;
}

/** Throws `SliceFrozenError` when `frozenReason` has one. Call it inside the write's transaction. */
export function refuseFrozen(db: DatabaseSync, missionSlug: string, sliceId: string): void {
  if (!db.isTransaction) throw new Error("refuseFrozen needs an open transaction");
  const why = frozenReason(db, missionSlug, sliceId);
  if (why) throw new SliceFrozenError(why);
}
