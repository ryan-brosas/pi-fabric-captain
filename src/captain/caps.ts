import { graceFor, MAX_NAT, type Meter, mayStart } from "./kernel.js";
import type { Caps, MissionRecord, WorkerRecord } from "./types.js";

export const DEFAULT_CAPS: Caps = {
  tokens: null,
  minutes: null,
  dollarCents: null,
  gracePercent: 10,
  maxRetries: 2,
  maxSplitDepth: 2,
};

/** A whole number from 0 to `MAX_NAT`, the largest the kernel takes, or a RangeError naming `what`. */
export function wholeNumber(what: string, n: unknown): number {
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_NAT) {
    throw new RangeError(`${what} must be a whole number from 0 to ${MAX_NAT}, got ${String(n)}`);
  }
  return n;
}

/**
 * `base` with each given cap checked and set: whole numbers, or null for a cap that may be off. Refuses
 * caps the kernel can't scale (cap + grace past `MAX_NAT`).
 */
export function resolveCaps(input: Partial<Caps> = {}, base: Caps = DEFAULT_CAPS): Caps {
  const caps = { ...base };
  for (const key of Object.keys(DEFAULT_CAPS) as (keyof Caps)[]) {
    const v = input[key];
    if (v === undefined) continue;
    if (v === null && (key === "tokens" || key === "minutes" || key === "dollarCents")) caps[key] = null;
    else (caps as Record<keyof Caps, number | null>)[key] = wholeNumber(`caps.${key}`, v);
  }
  try {
    startRefusal({ caps, spend: { tokens: 0, workerSeconds: 0, dollarCents: 0 } });
  } catch (err) {
    throw new RangeError(`caps are too large for the kernel once scaled: ${(err as Error).message}`);
  }
  return caps;
}

export interface Meters {
  tokens: Meter;
  minutes: Meter;
  dollars: Meter;
}

const meter = (spent: number, cap: number | null, gracePercent: number): Meter =>
  cap === null ? null : { spent, cap, grace: graceFor(cap, gracePercent) };

/**
 * Whole worker-seconds from a worker's (or judge's) start to `now`, rounded down. Totals run from
 * `startedAt`, so rounding never adds up across steps: each worker is off by under a second. A worker is
 * recorded once it is about to start, so time spent waiting to start is not counted; a settled worker is
 * metered up to its `endedAt`, never past it.
 */
export const secondsRun = (w: Pick<WorkerRecord, "startedAt">, now: number): number =>
  Math.max(0, Math.floor((now - w.startedAt) / 1000));

/** The kernel meters for a mission. Minutes compare worker-seconds against the minute cap × 60. */
export function meters(mission: Pick<MissionRecord, "caps" | "spend">): Meters {
  const { caps, spend } = mission;
  return {
    tokens: meter(spend.tokens, caps.tokens, caps.gracePercent),
    minutes: meter(spend.workerSeconds, caps.minutes === null ? null : caps.minutes * 60, caps.gracePercent),
    dollars: meter(spend.dollarCents, caps.dollarCents, caps.gracePercent),
  };
}

/** Spend against caps, for example `tokens 1200/50000, minutes 3/120, dollars 0.00/off`. */
export function formatSpend({ caps, spend }: Pick<MissionRecord, "caps" | "spend">): string {
  const cap = (n: number | null, show: (v: number) => string = String) => (n === null ? "off" : show(n));
  const dollars = (cents: number) => (cents / 100).toFixed(2);
  return [
    `tokens ${spend.tokens}/${cap(caps.tokens)}`,
    `minutes ${Math.floor(spend.workerSeconds / 60)}/${cap(caps.minutes)}`,
    `dollars ${dollars(spend.dollarCents)}/${cap(caps.dollarCents, dollars)}`,
  ].join(", ");
}

/** Why the kernel refuses a new start, naming each cap reached, or null when it may start. */
export function startRefusal(mission: Pick<MissionRecord, "caps" | "spend">): string | null {
  const m = meters(mission);
  if (mayStart(m.tokens, m.minutes, m.dollars)) return null;
  const alone: Record<keyof Meters, [Meter, Meter, Meter]> = {
    tokens: [m.tokens, null, null],
    minutes: [null, m.minutes, null],
    dollars: [null, null, m.dollars],
  };
  const hit: string[] = [];
  for (const name of Object.keys(alone) as (keyof Meters)[]) {
    const v = m[name];
    if (v === null || mayStart(...alone[name])) continue;
    if (name === "minutes") hit.push(`minutes ${Math.floor(v.spent / 60)}/${v.cap / 60}`);
    else if (name === "dollars")
      hit.push(`dollars ${(v.spent / 100).toFixed(2)}/${(v.cap / 100).toFixed(2)}`);
    else hit.push(`tokens ${v.spent}/${v.cap}`);
  }
  return `Cap reached: ${hit.join(", ")}`;
}
