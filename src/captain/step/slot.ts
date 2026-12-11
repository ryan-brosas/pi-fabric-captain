import type { LeaseHolder, LeaseKind, SlotPool } from "../slots.js";
import type { CaptainStore } from "../store.js";
import type { MissionRecord } from "../types.js";
import type { EffectResult } from "./types.js";

/** The `waiting` mark on a start put off for want of a slot: the next step tries again. */
export const SLOT_WAIT = "slot";

export const leaseHolder = (mission: Pick<MissionRecord, "repoRoot" | "slug">): LeaseHolder => ({
  repoRoot: mission.repoRoot,
  missionSlug: mission.slug,
});

const REFUSAL = {
  held: "its lease id is held by another holder",
  busy: "the pool stayed locked past its busy timeout",
} as const;

/**
 * Leases a slot for a worker or judge about to start. Null when it may start (or there is no pool); otherwise
 * the refused result, marked `waiting`, so nothing is recorded, charged, blocked or failed: a later step
 * tries again. A full pool, an id another holder leases and a busy pool all wait.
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
  const reason =
    r.why === "full"
      ? `No free slot: ${r.live} of ${r.cap} leased machine-wide`
      : `No slot: ${REFUSAL[r.why]}`;
  return { ok: false, reason, waiting: SLOT_WAIT };
}

type Mission = Pick<MissionRecord, "repoRoot" | "slug">;

/** Frees a lease this mission holds. A busy pool skips it (the TTL or the next sync frees it) and records why. */
export function freeLease(
  store: CaptainStore,
  mission: Mission,
  pool: SlotPool | undefined,
  id: string,
  now: number,
): void {
  if (pool && !pool.release(id, leaseHolder(mission))) {
    store.meter.slotEvent(mission.slug, "slot.busy", { what: "release", id, at: now });
  }
}

/**
 * The timer heartbeat (F1): beats this process's leases for the mission, its live workers' and the judge leases
 * it took and has not released, so a lease lives as long as its service process. A busy pool skips the beat
 * and records it.
 */
export function beatLeases(store: CaptainStore, mission: Mission, pool: SlotPool, now: number): void {
  const holder = leaseHolder(mission);
  const ids = [...store.listUnsettledWorkers(mission.slug).map((w) => w.id), ...pool.judgesHeld(holder)];
  if (!pool.beat(holder, ids, now))
    store.meter.slotEvent(mission.slug, "slot.busy", { what: "heartbeat", at: now });
}
