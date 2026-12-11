import { meters, startRefusal } from "../caps.js";
import { blindPause, mayStart, mayStartRead, mustStop } from "../kernel.js";
import type { MissionRecord, Spend, WorkerRecord } from "../types.js";
import { TOKEN_READ_SKIPPED } from "./token-skip.js";
import type { Effect, Snapshot } from "./types.js";

/**
 * Failed token reads in a row of one worker, running or settled, before a mission with a token cap
 * pauses: its tokens can't be charged, so the token cap can't be enforced. A good read resets the count.
 * Captain then stops reading a settled worker past the limit until the mission is resumed. The same limit
 * bounds a source that stays down while workers run: with a token cap no worker starts on a failed read
 * (`canStart`), so the mission idles until the 5th failed step pauses it, about 5 `intervalMs` under
 * `runMission`. With no token cap a failed read pauses nothing and blocks no start: fail-closed exists to
 * protect a cap. The read is recorded (`meter.token_error`) and the tokens stay pending for a later read.
 */
export const TOKEN_READ_FAILURE_LIMIT = 5;

/** Whether anything, a worker or a judge, may start on a spend, and why not. */
export interface StartGate {
  canStart: boolean;
  /** Why nothing may start, when `canStart` is false for an active mission. */
  startRefusal: string | null;
}

/**
 * The start gate on `spend`, asked of the kernel: below every cap and with no failed token read
 * (`kernel.mayStartRead`) an active mission may start a worker or a judge. `pause`: an active mission
 * at a cap (`kernel.mayStart`), or with a worker whose reads failed too often (`kernel.blindPause`),
 * pauses, with `startRefusal` as the reason.
 */
export function startGate(
  mission: Pick<MissionRecord, "caps" | "status">,
  spend: Spend,
  errors: readonly { source: string; error?: string }[] = [],
  failing: { id: string; n: number } | null = null,
): StartGate & { pause: boolean } {
  const m = meters({ caps: mission.caps, spend });
  const readFailed = errors.length > 0;
  const underCaps = mayStart(m.tokens, m.minutes, m.dollars);
  const active = mission.status === "active";
  const names = [...new Set(errors.map((e) => e.source))].join(", ");
  const skipped = errors.some((e) => e.error?.startsWith(TOKEN_READ_SKIPPED))
    ? " (its last read is still running)"
    : "";
  const mayStartNow = mayStartRead(m.tokens, m.minutes, m.dollars, readFailed);
  const pauseBlind = blindPause(m.tokens, failing !== null);
  const canStart = active && mayStartNow;
  if (active && !underCaps) {
    const refusal = startRefusal({ caps: mission.caps, spend }) ?? "Cap reached";
    return { canStart, startRefusal: refusal, pause: true };
  }
  // `failing` only narrows the type for the message: blindPause is true only when it is set.
  if (active && pauseBlind && failing) {
    const refusal = `token source ${names} failed ${failing.n} times for worker ${failing.id}${skipped}; caps can't be enforced`;
    return { canStart, startRefusal: refusal, pause: true };
  }
  if (active && !mayStartNow) {
    const refusal = `token source ${names} failed this step${skipped}; tokens are unknown, so no worker starts`;
    return { canStart, startRefusal: refusal, pause: false };
  }
  return { canStart, startRefusal: null, pause: false };
}

/** What the meter phase decides: its effects, whether a worker may start, and who still runs. */
export interface CapsGate {
  effects: Effect[];
  canStart: boolean;
  /** Why no worker may start, when `canStart` is false for an active mission. */
  startRefusal: string | null;
  /** The live workers left once the phase's stops apply. */
  live: WorkerRecord[];
}

/**
 * Whole worker-seconds from a worker's start to `now`, rounded down. Totals run from `startedAt`, so
 * rounding never adds up across steps: each worker is off by under a second. A worker is recorded once it is
 * about to start, so time spent waiting to start is not counted; a settled worker is metered up to its
 * `endedAt`, never past it.
 */
export const secondsRun = (w: Pick<WorkerRecord, "startedAt">, now: number): number =>
  Math.max(0, Math.floor((now - w.startedAt) / 1000));

/**
 * The meter phase. Charges every worker that was unsettled at the start of the step, up to `now`:
 * seconds run, and tokens from the token sources (running totals, never less than already charged).
 * A settled worker in `s.pending` or `s.unmetered` is charged seconds up to its `endedAt`, so time a
 * stop took, or a step that crashed after settling it, is charged by a later step, once.
 * A worker's tokens are final once a read succeeds after it settles: in the step that sees it settle,
 * or, if that read failed, in a later step that reads its tokens again (`s.pending`).
 * Then, on the spend that leaves, asks the kernel: below every cap a worker may start
 * (`kernel.mayStart`); at a cap an active mission pauses with `startRefusal`'s reason; at cap plus
 * grace (`kernel.mustStop`) every live worker with a terminal stops. Spend is seen only after it
 * happens, so it may pass cap plus grace by at most one observation: what live workers spend
 * between two steps. With a token cap, a worker whose reads fail `TOKEN_READ_FAILURE_LIMIT` times in a
 * row pauses an active mission the same way, and any failed read this step blocks starts (fail closed:
 * tokens are unknown). The kernel decides both on the real meters: `kernel.blindPause` and
 * `kernel.mayStartRead`. With no token cap a failed read is only counted: no pause, no start block.
 * `mustStop` keeps the real meter, so an unknown read never stops running workers.
 */
export function meterPhase(s: Snapshot, live: readonly WorkerRecord[]): CapsGate {
  const effects: Effect[] = [];
  const spend: Spend = { ...s.mission.spend };
  const readOk = s.tokensReadOk === true;
  const settledNow = new Set(s.observations.flatMap((o) => (o.state === "settled" ? [o.workerId] : [])));
  const readFailed = (s.tokenErrors?.length ?? 0) > 0;
  // A worker counts as read only when a read happened: a step with no token source keeps its count.
  const readNow = readOk || readFailed;
  let blind: { id: string; n: number } | null = null;
  const charge = (w: WorkerRecord, until: number, read: boolean, final: boolean) => {
    const before = s.charged?.[w.id] ?? { seconds: 0, tokens: 0 };
    const seconds = Math.max(before.seconds, secondsRun(w, until));
    const tokens = Math.max(before.tokens, s.usage?.[w.id] ?? 0);
    const failedBefore = s.tokenFailures?.[w.id] ?? 0;
    const failedReads = !read ? failedBefore : readFailed ? failedBefore + 1 : 0;
    if (read && failedReads >= TOKEN_READ_FAILURE_LIMIT && !blind) blind = { id: w.id, n: failedReads };
    const same = seconds === before.seconds && tokens === before.tokens;
    if (same && !final && failedReads === failedBefore) return;
    const meter = { kind: "meter" as const, sliceId: w.sliceId, workerId: w.id, seconds, tokens };
    const tokenRead = !read
      ? null
      : readFailed
        ? ("failed" as const)
        : failedBefore > 0
          ? ("ok" as const)
          : null;
    effects.push({
      ...meter,
      ...(final ? { final } : {}),
      ...(failedReads ? { failedReads } : {}),
      ...(tokenRead ? { tokenRead } : {}),
    });
    spend.workerSeconds += seconds - before.seconds;
    spend.tokens += tokens - before.tokens;
  };
  for (const w of s.workers) charge(w, s.now, readNow, readOk && settledNow.has(w.id));
  const read = new Set((s.pending ?? []).map((w) => w.id));
  const settled = new Map([...(s.pending ?? []), ...(s.unmetered ?? [])].map((w) => [w.id, w]));
  for (const w of settled.values())
    charge(w, w.endedAt ?? s.now, readNow && read.has(w.id), readOk && read.has(w.id));
  const m = meters({ caps: s.mission.caps, spend });
  const failing = blind as { id: string; n: number } | null;
  const gate = startGate(s.mission, spend, s.tokenErrors ?? [], failing);
  const { canStart, startRefusal: refusal } = gate;
  if (gate.pause && refusal !== null) effects.push({ kind: "pause", cause: "caps", reason: refusal });
  if (!mustStop(m.tokens, m.minutes, m.dollars))
    return { effects, canStart, startRefusal: refusal, live: [...live] };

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
  return { effects, canStart, startRefusal: refusal, live: still };
}
