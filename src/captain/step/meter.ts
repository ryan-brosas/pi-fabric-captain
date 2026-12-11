import { meters, startRefusal } from "../caps.js";
import { mayStart, mustStop } from "../kernel.js";
import type { Spend, WorkerRecord } from "../types.js";
import type { Effect, Snapshot } from "./types.js";

/** What the meter phase decides: its effects, whether a worker may start, and who still runs. */
export interface CapsGate {
  effects: Effect[];
  canStart: boolean;
  /** The live workers left once the phase's stops apply. */
  live: WorkerRecord[];
}

/**
 * Whole worker-seconds from a worker's start to `now`, rounded down. Totals run from `startedAt`, so
 * rounding never adds up across steps: each worker is off by under a second. A worker is recorded once it is
 * about to start, so time spent waiting to start is not counted; nor is time after it settles, since
 * only unsettled workers are metered.
 */
export const secondsRun = (w: Pick<WorkerRecord, "startedAt">, now: number): number =>
  Math.max(0, Math.floor((now - w.startedAt) / 1000));

/**
 * The meter phase. Charges every worker that was unsettled at the start of the step, up to `now`:
 * seconds run, and tokens from the token sources (running totals, never less than already charged).
 * A worker's tokens are final once a read succeeds after it settles: in the step that sees it settle,
 * or, if that read failed, in a later step that reads its tokens again (`s.pending`, tokens only).
 * Then, on the spend that leaves, asks the kernel: below every cap a worker may start
 * (`kernel.mayStart`); at a cap an active mission pauses with `startRefusal`'s reason; at cap plus
 * grace (`kernel.mustStop`) every live worker with a terminal stops. Spend is seen only after it
 * happens, so it may pass cap plus grace by at most one observation: what live workers spend
 * between two steps.
 */
export function meterPhase(s: Snapshot, live: readonly WorkerRecord[]): CapsGate {
  const effects: Effect[] = [];
  const spend: Spend = { ...s.mission.spend };
  const readOk = s.tokensReadOk === true;
  const settledNow = new Set(s.observations.flatMap((o) => (o.state === "settled" ? [o.workerId] : [])));
  const charge = (w: WorkerRecord, ran: boolean, final: boolean) => {
    const before = s.charged?.[w.id] ?? { seconds: 0, tokens: 0 };
    const seconds = ran ? Math.max(before.seconds, secondsRun(w, s.now)) : before.seconds;
    const tokens = Math.max(before.tokens, s.usage?.[w.id] ?? 0);
    if (seconds === before.seconds && tokens === before.tokens && !final) return;
    const meter = { kind: "meter" as const, sliceId: w.sliceId, workerId: w.id, seconds, tokens };
    effects.push(final ? { ...meter, final } : meter);
    spend.workerSeconds += seconds - before.seconds;
    spend.tokens += tokens - before.tokens;
  };
  for (const w of s.workers) charge(w, true, readOk && settledNow.has(w.id));
  for (const w of s.pending ?? []) charge(w, false, readOk);
  const m = meters({ caps: s.mission.caps, spend });
  const underCaps = mayStart(m.tokens, m.minutes, m.dollars);
  const active = s.mission.status === "active";
  if (active && !underCaps) {
    const reason = startRefusal({ caps: s.mission.caps, spend }) ?? "Cap reached";
    effects.push({ kind: "pause", cause: "caps", reason });
  }
  const canStart = active && underCaps;
  if (!mustStop(m.tokens, m.minutes, m.dollars)) return { effects, canStart, live: [...live] };

  const found = new Map(
    s.observations.flatMap((o) => (o.state === "running" && o.terminal ? [[o.workerId, o.terminal]] : [])),
  );
  const still: WorkerRecord[] = [];
  for (const w of live) {
    const terminal = w.terminal ?? found.get(w.id) ?? null;
    if (terminal === null) {
      still.push(w);
      continue;
    }
    const reason = "cap plus grace reached";
    effects.push({ kind: "stopWorker", sliceId: w.sliceId, workerId: w.id, terminal, reason });
  }
  return { effects, canStart, live: still };
}
