import { graceFor, type Meter, mayStart } from "./kernel.js";
import type { Caps, MissionRecord } from "./types.js";

export const DEFAULT_CAPS: Caps = {
  tokens: null,
  minutes: null,
  dollarCents: null,
  gracePercent: 10,
  maxRetries: 2,
  maxSplitDepth: 2,
};

export interface Meters {
  tokens: Meter;
  minutes: Meter;
  dollars: Meter;
}

const meter = (spent: number, cap: number | null, gracePercent: number): Meter =>
  cap === null ? null : { spent, cap, grace: graceFor(cap, gracePercent) };

/** The kernel meters for a mission. Minutes compare worker-seconds against the minute cap × 60. */
export function meters(mission: Pick<MissionRecord, "caps" | "spend">): Meters {
  const { caps, spend } = mission;
  return {
    tokens: meter(spend.tokens, caps.tokens, caps.gracePercent),
    minutes: meter(spend.workerSeconds, caps.minutes === null ? null : caps.minutes * 60, caps.gracePercent),
    dollars: meter(spend.dollarCents, caps.dollarCents, caps.gracePercent),
  };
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
