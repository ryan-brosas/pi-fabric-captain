import type { Notifier } from "../notify.js";
import type { CaptainStore } from "../store.js";
import type { DecisionCard, SliceBlock } from "../types.js";
import type { AppliedEffect } from "./types.js";

const BLOCKED = new Set(["blocked", "reverted"]);

/**
 * What applying an answer did. `reopen`: the slice is still blocked and needs its next card, which
 * `applyAnswers` opens right after marking this one applied, in the same transaction.
 */
interface Applied {
  text: string;
  reopen?: SliceBlock;
}

/** Applies one answer and returns what it did. Runs inside the transaction that marks it applied. */
function applyOne(store: CaptainStore, card: DecisionCard, at: number): string | Applied {
  const answer = card.answer;
  if (!answer) return "no answer";
  const slug = card.missionSlug;
  const by = `${answer.answeredBy} (card ${card.id} via ${answer.via})`;
  switch (card.kind) {
    case "slice":
    case "law-edit": {
      const id = card.sliceId;
      if (!id) return "card has no slice; nothing applied";
      const option = answer.option;
      if (option !== "retry" && option !== "drop" && option !== "approve") return `unknown option ${option}`;
      if (option === "approve") {
        // An approval covers one patch-id: a slice whose verified change moved on stays blocked for a new card.
        // It gets a new law-edit card in this transaction, so a blocked slice is never without an open card.
        const slice = store.getSlice(slug, id);
        const receipt = slice?.verifyReceipt;
        if (!receipt || receipt.patchId !== card.patchId) {
          const text = `slice ${id}'s change is no longer patch-id ${card.patchId}; nothing approved`;
          if (slice?.status !== "blocked") return text;
          const paths = receipt?.risk.lawPaths ?? [];
          const reason = `Edits law files: ${paths.join(", ")}; the approved patch-id ${card.patchId} moved on`;
          return { text, reopen: { trigger: "law-edit", reason } };
        }
      }
      const verb = option === "retry" ? "Retried" : option === "drop" ? "Dropped" : "Approved";
      return store.failures.answerSlice(slug, id, option, `${verb} by ${by}`, at);
    }
    case "pause": {
      if (answer.option === "end") {
        return store.meter.end(slug, by, at)
          ? `mission ${slug} ended early; its branches stay`
          : `mission ${slug} already finished`;
      }
      let did = "";
      if (answer.option === "raise-caps") {
        const caps = store.meter.setCaps(slug, answer.values, by, at);
        did = `caps now tokens ${caps.tokens}, minutes ${caps.minutes}, dollar cents ${caps.dollarCents ?? "off"}; `;
      }
      const resumed = store.meter.resume(slug, by, `answered card ${card.id}: ${answer.option}`, at);
      return `${did}${resumed ? "resumed; the next step asks the kernel whether workers may start" : "mission was not paused"}`;
    }
    case "note":
      return "acknowledged";
  }
}

/**
 * Applies every answer recorded since the last step, oldest first, each in one transaction with its
 * "applied" mark, so a crash applies it again from scratch or not at all. An answer that can't apply is
 * still marked applied, with why, so it never loops; the slice or pause it was for gets a new card. Each
 * answer applies inside a SAVEPOINT: a throw undoes its partial writes before the refusal is recorded.
 */
export function applyAnswers(store: CaptainStore, slug: string, now: () => number): AppliedEffect[] {
  const applied: AppliedEffect[] = [];
  for (const card of store.cards.unapplied(slug)) {
    const at = now();
    const result = store.transaction(() => {
      let text: string;
      let reopen: SliceBlock | undefined;
      let ok = true;
      try {
        const did = store.savepoint(() => applyOne(store, card, at));
        ({ text, reopen } = typeof did === "string" ? { text: did, reopen: undefined } : did);
      } catch (err) {
        ok = false;
        text = `refused: ${err instanceof Error ? err.message : String(err)}`;
      }
      store.cards.markApplied(slug, card.id, text, at);
      if (reopen && card.sliceId) store.cards.openForSlice(slug, card.sliceId, reopen, at);
      return ok ? { ok: true as const, did: text } : { ok: false as const, reason: text };
    });
    const effect = { kind: "applyAnswer" as const, cardId: card.id, option: card.answer?.option ?? "" };
    applied.push({ effect: card.sliceId ? { ...effect, sliceId: card.sliceId } : effect, result });
  }
  if (applied.length > 0) store.writeSnapshot(slug);
  return applied;
}

/**
 * Keeps cards and state in step, in one transaction: every blocked or reverted slice has a card (open, or
 * answered and waiting); an open slice card whose slice moved on is cancelled; a mission the service
 * paused by itself has a pause card, which is cancelled once the mission is no longer paused. Cards are
 * already opened in the transaction that blocks or pauses; this catches anything else that blocked. A
 * completed or aborted mission keeps no open card.
 */
export function reconcileCards(store: CaptainStore, slug: string, at: number): void {
  const changed = store.transaction(() => {
    const ended = store.getMission(slug)?.status;
    if (ended === "completed" || ended === "aborted") return store.cards.cancelAll(slug, "mission ended", at);
    let n = 0;
    const slices = store.listSlices(slug);
    const last = new Map(store.failures.escalations(slug).map((e) => [e.sliceId, e]));
    for (const s of slices) {
      if (!BLOCKED.has(s.status) || store.cards.forSlice(slug, s.id)) continue;
      const e = last.get(s.id);
      const block = {
        trigger: e?.trigger ?? ("unknown" as const),
        reason: s.lastError ?? e?.reason ?? "no reason recorded",
      };
      store.cards.openForSlice(slug, s.id, block, at);
      n += 1;
    }
    const status = new Map(slices.map((s) => [s.id, s.status]));
    for (const c of store.cards.open(slug)) {
      if (c.kind === "slice" || c.kind === "law-edit") {
        const now = c.sliceId ? status.get(c.sliceId) : undefined;
        if (now === undefined || !BLOCKED.has(now))
          n += store.cards.cancel(slug, c.id, `slice is now ${now ?? "gone"}`, at) ? 1 : 0;
      }
    }
    const mission = store.getMission(slug);
    const pause = store.meter.lastPause(slug);
    const pauseCard = store.cards.forPause(slug);
    if (mission?.status === "paused" && pause && pause.cause !== "pi" && !pauseCard) {
      store.cards.openForPause(slug, pause.reason, at);
      n += 1;
    } else if (mission?.status !== "paused" && pauseCard?.status === "open") {
      n += store.cards.cancel(slug, pauseCard.id, `mission is ${mission?.status ?? "gone"}`, at) ? 1 : 0;
    }
    return n;
  });
  if (changed > 0) store.writeSnapshot(slug);
}

/**
 * Runs the notify command once per open card that has not had it, then marks the card notified and
 * records `card.notified` or `card.notify_failed`. A failing, missing or timed-out command never stops
 * the step, and a notification never answers a card. Delivery is at least once: a crash after the command
 * runs and before `markNotified` commits runs it again at the next step.
 */
export async function notifyCards(
  store: CaptainStore,
  slug: string,
  notify: Notifier,
  now: () => number,
): Promise<AppliedEffect[]> {
  const mission = store.getMission(slug);
  if (!mission) return [];
  const applied: AppliedEffect[] = [];
  for (const card of store.cards.unnotified(slug)) {
    let outcome: Awaited<ReturnType<Notifier>>;
    try {
      outcome = await notify(card, mission);
    } catch (err) {
      outcome = { ok: false, command: [], reason: err instanceof Error ? err.message : String(err) };
    }
    store.transaction(() => {
      store.cards.markNotified(slug, card.id, now());
      store.cards.event(
        slug,
        outcome.ok ? "card.notified" : "card.notify_failed",
        { id: card.id, ...outcome },
        card.sliceId,
      );
    });
    const effect = {
      kind: "notify" as const,
      cardId: card.id,
      ...(card.sliceId ? { sliceId: card.sliceId } : {}),
    };
    applied.push({
      effect,
      result: outcome.ok
        ? { ok: true, command: outcome.command }
        : { ok: false, reason: outcome.reason ?? "failed", command: outcome.command },
    });
  }
  return applied;
}
