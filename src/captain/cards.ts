import { serviceDrives } from "./service/lifecycle.js";
import type { Wake, WakeResult } from "./service/wake.js";
import type { CaptainStore } from "./store.js";
import { type CapsChange, changedCaps } from "./store-meter.js";
import type { CardValues, CardVia, DecisionCard } from "./types.js";

/** New caps as an answer gives them: tokens, worker-minutes, dollars. */
export interface AnswerValues {
  tokens?: number;
  minutes?: number;
  dollars?: number;
}

export interface AnswerInput {
  slug: string;
  cardId: string;
  option: string;
  values?: AnswerValues;
  answeredBy: string;
  via: CardVia;
  at?: number;
}

export type AnswerResult =
  | { ok: true; card: DecisionCard; wake: WakeResult | null; message: string }
  | { ok: false; reason: string; card?: DecisionCard };

const VALUE_NAMES = ["tokens", "minutes", "dollars"] as const;

/** The caps change an answer's values make, checked like `captain.set_caps`; a string says why not. */
function capsChange(store: CaptainStore, slug: string, values: AnswerValues): CardValues | string {
  const change: CardValues = {};
  if (values.tokens !== undefined) change.tokens = values.tokens;
  if (values.minutes !== undefined) change.minutes = values.minutes;
  if (values.dollars !== undefined) {
    if (typeof values.dollars !== "number" || !Number.isFinite(values.dollars))
      return `dollars must be a number, got ${String(values.dollars)}`;
    change.dollarCents = Math.round(values.dollars * 100);
  }
  if (Object.keys(change).length === 0) return "raise-caps needs --tokens, --minutes or --dollars";
  const mission = store.getMission(slug);
  if (!mission) return `Unknown mission: ${slug}`;
  try {
    changedCaps(mission.caps, change satisfies CapsChange);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return change;
}

/**
 * Answers an Accept Card: only an open card of a mission that is not completed or aborted, the first
 * answer wins (compare-and-swap in the store), and the option must be one of the card's. Records the answer and a `card.answered` event, nothing else: the
 * service applies it at its next step, so it stays the only driver (ADR 0001). Then `wake` starts the
 * repo's service, which may have exited on a blocked slice or a pause.
 */
export function answerCard(store: CaptainStore, input: AnswerInput, wake?: Wake): AnswerResult {
  const { slug, cardId } = input;
  const card = store.cards.get(slug, cardId);
  if (!card) return { ok: false, reason: `No card ${cardId} in mission ${slug}` };
  const status = store.getMission(slug)?.status;
  if (status === "completed" || status === "aborted")
    return { ok: false, reason: `Mission ${slug} is ${status}; its cards take no answer`, card };
  const option = card.options.find((o) => o.id === input.option);
  if (!option) {
    const ids = card.options.map((o) => o.id).join(", ");
    return { ok: false, reason: `Card ${cardId} has no option ${input.option}; its options: ${ids}`, card };
  }
  const values = input.values ?? {};
  const given = VALUE_NAMES.filter((n) => values[n] !== undefined);
  const refused = given.filter((n) => !(option.takes ?? []).includes(n));
  if (refused.length > 0)
    return { ok: false, reason: `Option ${option.id} takes no ${refused.join(", ")}`, card };
  let change: CardValues = {};
  if (option.id === "raise-caps") {
    const c = capsChange(store, slug, values);
    if (typeof c === "string") return { ok: false, reason: c, card };
    change = c;
  }
  const at = input.at ?? Date.now();
  const answer = { option: option.id, values: change, answeredBy: input.answeredBy, via: input.via };
  const r = store.transaction(() => store.cards.answer(slug, cardId, answer, at));
  if (!r.ok) return r;
  store.writeSnapshot(slug);
  let woke: WakeResult | null = null;
  if (wake) {
    try {
      woke = wake(store.repoRoot, slug, serviceDrives(store, slug));
    } catch (err) {
      woke = {
        woke: false,
        unit: null,
        reason: `wake failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const message = `answered ${cardId} with ${option.id}; the Captain service applies it at its next step${woke ? ` (${woke.reason})` : ""}`;
  return { ok: true, card: r.card, wake: woke, message };
}
