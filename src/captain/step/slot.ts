import type { LeaseHolder, LeaseKind, SlotPool } from "../slots.js";
import type { MissionRecord } from "../types.js";
import type { EffectResult } from "./types.js";

/** The `waiting` mark on a start put off for want of a slot: the next step tries again. */
export const SLOT_WAIT = "slot";

export const leaseHolder = (mission: Pick<MissionRecord, "repoRoot" | "slug">): LeaseHolder => ({
  repoRoot: mission.repoRoot,
  missionSlug: mission.slug,
});

/**
 * Leases a slot for a worker or judge about to start. Null when it may start (or there is no pool); otherwise
 * the refused result, marked `waiting`, so nothing is recorded, charged, blocked or failed: a later step
 * tries again.
 */
export function leaseSlot(
  pool: SlotPool | undefined,
  id: string,
  holder: LeaseHolder,
  kind: LeaseKind,
  now: number,
): EffectResult | null {
  if (!pool) return null;
  const r = pool.take(id, holder, kind, now);
  if (r.ok) return null;
  return { ok: false, reason: `No free slot: ${r.live} of ${r.cap} leased machine-wide`, waiting: SLOT_WAIT };
}
