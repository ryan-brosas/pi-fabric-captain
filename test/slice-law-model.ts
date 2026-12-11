import { evalE } from "gdp-wired/machine";
import { real } from "../laws/slice.laws.ts";

/**
 * Runs the real rule of laws/slice.laws.ts on concrete values, with gdp-wired's own evaluator over the
 * rule's machine, so the conformance test follows the law file itself and not a copy of it. Values are
 * the machine's encoding: `status` is its index in the law's `Status`, booleans are 0 or 1.
 */
export interface LawState {
  status: number;
  card: number;
  lawCard: number;
  retries: number;
  ended: number;
}

/** The slice statuses of laws/slice.laws.ts, in the machine's order. */
export type LawStatus = "pending" | "active" | "done" | "merged" | "blocked" | "split" | "dropped";

/** What the store shows of a slice, in the law's terms; `retries` is left to the law. */
export interface LawView {
  status: LawStatus;
  card: boolean;
  lawCard: boolean;
  ended: boolean;
}

const machine = real.machine;
const statusKind = real.kindsOfState().find(([k]) => k === "status")?.[1] as
  | { values: LawStatus[] }
  | undefined;
if (!statusKind) throw new Error("laws/slice.laws.ts has no status kind");
const STATUSES = statusKind.values;
const EVENTS = ["dispatch", "finish", "fail", "merge", "answer", "lawEdit", "revert", "end"] as const;
const VERDICTS = ["retry", "split", "escalate", "malformed", "approve"] as const;
const key = (s: LawState) => `${s.status}/${s.card}/${s.lawCard}/${s.retries}/${s.ended}`;

function evalState(env: Record<string, number>, st: LawState, exprs: Record<string, unknown>): LawState {
  const scalars = st as unknown as Record<string, number>;
  const out: Record<string, number> = {};
  for (const [k, e] of Object.entries(exprs))
    out[k] = evalE(e as Parameters<typeof evalE>[0], env, { scalars, maps: {} }, machine);
  return { ...st, ...out } as LawState;
}

/** The law model of one slice: its first state, and every state k law events or fewer can reach. */
export class SliceLaw {
  private readonly inputs: Record<string, number>[] = [];
  private readonly next = new Map<string, LawState[]>();

  constructor(maxRetries: number) {
    const params = real.encodeParams({ maxRetries });
    for (const event of EVENTS)
      for (const verdict of VERDICTS)
        for (const ok of [false, true])
          this.inputs.push({ ...params, ...real.encodeInput({ event, verdict, ok }) });
  }

  init(): LawState {
    return evalState({}, { status: 0, card: 0, lawCard: 0, retries: 0, ended: 0 }, machine.state);
  }

  view(s: LawState): LawView {
    return {
      status: STATUSES[s.status] as LawStatus,
      card: s.card === 1,
      lawCard: s.lawCard === 1,
      ended: s.ended === 1,
    };
  }

  private successors(s: LawState): LawState[] {
    const k = key(s);
    let out = this.next.get(k);
    if (!out) {
      const seen = new Map<string, LawState>();
      for (const env of this.inputs) {
        const n = evalState(env, s, machine.step.state ?? {});
        seen.set(key(n), n);
      }
      out = [...seen.values()];
      this.next.set(k, out);
    }
    return out;
  }

  /** Every state within `steps` law events of `from` (zero included) whose view is `to`. */
  follow(from: readonly LawState[], to: LawView, steps: number): LawState[] {
    const seen = new Map(from.map((s) => [key(s), s]));
    let frontier = [...from];
    for (let i = 0; i < steps && frontier.length > 0; i += 1) {
      const fresh: LawState[] = [];
      for (const s of frontier)
        for (const n of this.successors(s))
          if (!seen.has(key(n))) {
            seen.set(key(n), n);
            fresh.push(n);
          }
      frontier = fresh;
    }
    const same = (v: LawView) =>
      v.status === to.status && v.card === to.card && v.lawCard === to.lawCard && v.ended === to.ended;
    return [...seen.values()].filter((s) => same(this.view(s)));
  }
}
