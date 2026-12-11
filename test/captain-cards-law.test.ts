import { describe, expect, test } from "bun:test";
import { answerCard } from "../src/captain/cards.js";
import { runStep } from "../src/captain/step/runner.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { CardOptionId, DecisionCard, SliceStatus } from "../src/captain/types.js";
import { FakeHost, FakeJudge, fast, type Plan, withRepo } from "./step-fixtures.js";

/** mulberry32: a small seeded generator, so a failing seed replays. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Crash extends Error {}

const WAITING = (c: DecisionCard) => c.status === "open" || (c.status === "answered" && c.appliedAt === null);

/** The slice statuses of laws/slice.laws.ts. */
type LawStatus = "pending" | "active" | "done" | "merged" | "blocked" | "split" | "dropped";

/**
 * How a store slice status maps onto the law model. The law file does not yet model approve or revert, and
 * the user is deciding whether to add them:
 * - `reverted` maps to `blocked`: a failed post-merge check undoes the merge and the slice waits on a card,
 *   as a blocked one does. The law has `merged` as terminal, so its merged -> blocked step is not modelled.
 * - Approve on a law-edit card moves the slice blocked -> `completed` (law `done`), so it merges. The law's
 *   `answer` event knows only retry (-> pending) and anything else (-> dropped). See LAW_ANSWER.
 * Both still keep the two card laws below: a card opens when the slice reaches `blocked` here and closes
 * when it leaves.
 */
const LAW_STATUS: Record<SliceStatus, LawStatus> = {
  pending: "pending",
  in_progress: "active",
  completed: "done",
  integrated: "merged",
  blocked: "blocked",
  reverted: "blocked",
  split: "split",
  dropped: "dropped",
};

/** Where each slice card answer takes the slice, in the law's terms. `approve` is the gap named above. */
export const LAW_ANSWER: Partial<Record<CardOptionId, LawStatus>> = {
  retry: "pending",
  drop: "dropped",
  approve: "done",
};

/**
 * laws/slice.laws.ts: "a blocked slice always has an open Accept Card" and "an open Accept Card always
 * belongs to a blocked slice", with slice statuses mapped by LAW_STATUS. A card a human answered since the
 * last step stands in for the open one until the next step applies it. A crashed step must leave the same
 * state: cards open in the transaction that blocks. The law does not model a mission that ends: a completed
 * or aborted mission keeps no open card at all, which is checked instead.
 */
function checkLaws(store: CaptainStore, where: string): void {
  const cards = store.listDecisions("m");
  const mission = store.getMission("m");
  if (mission?.status === "completed" || mission?.status === "aborted") {
    const open = cards.filter((c) => c.status === "open");
    if (open.length > 0)
      throw new Error(`${where}: mission is ${mission.status} with open card ${open[0]?.id}`);
    return;
  }
  const sliceCards = cards.filter((c) => c.kind === "slice" || c.kind === "law-edit");
  for (const s of store.listSlices("m")) {
    const waiting = sliceCards.filter((c) => c.sliceId === s.id && WAITING(c));
    const blocked = LAW_STATUS[s.status] === "blocked";
    if (blocked && waiting.length !== 1)
      throw new Error(`${where}: blocked slice ${s.id} has ${waiting.length} cards waiting, not 1`);
    const open = waiting.filter((c) => c.status === "open");
    if (!blocked && open.length > 0)
      throw new Error(`${where}: slice ${s.id} is ${s.status} with open card ${open[0]?.id}`);
  }
  const pause = store.meter.lastPause("m");
  const pauses = cards.filter((c) => c.kind === "pause" && WAITING(c));
  if (pauses.length > 1) throw new Error(`${where}: ${pauses.length} pause cards waiting`);
  if (mission?.status === "paused" && pause?.cause === "caps" && pauses.length !== 1)
    throw new Error(`${where}: mission paused for caps without a pause card`);
}

const OUTCOMES = ["completed", "failed", "blocked"] as const;

async function randomRun(
  store: CaptainStore,
  seed: number,
): Promise<{ crashes: number; cards: number; blocked: number }> {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  store.initMission({
    slug: "m",
    goal: `seed ${seed}`,
    caps: { tokens: 10_000, minutes: 1000, maxRetries: 1 },
  });
  const ids = ["a", "b", "c", "d"];
  const plans: Record<string, Plan> = {};
  ids.forEach((id, i) => {
    const dependsOn = i > 0 && r() < 0.4 ? [ids[i - 1] as string] : [];
    store.addSlice({ missionSlug: "m", id, title: id, scopeGlobs: [`${id}/**`], dependsOn });
    plans[id] = { builder: pick(OUTCOMES), verdict: r() < 0.8 ? "pass" : "fail" };
  });
  const host = new FakeHost(plans);
  const judge = new FakeJudge([
    { answer: "retry" },
    { answer: "escalate" },
    { answer: "malformed" },
    { answer: "retry" },
  ]);
  let crashes = 0;
  let blocked = 0;
  for (let step = 0; step < 45; step += 1) {
    // Sometimes a crash lands after a random effect of this step.
    const crashAt = r() < 0.35 ? Math.floor(r() * 6) : -1;
    let n = 0;
    const afterEffect = () => {
      if (n++ === crashAt) throw new Crash(`crash after effect ${crashAt}`);
    };
    try {
      await runStep(store, "m", { host, judge, ...fast, afterEffect });
    } catch (err) {
      if (!(err instanceof Crash)) throw err;
      crashes += 1;
    }
    checkLaws(store, `seed ${seed} step ${step}${n > crashAt && crashAt >= 0 ? " (crashed)" : ""}`);
    blocked += store.listSlices("m").filter((s) => s.status === "blocked").length;
    // Sometimes cap spend jumps, so the meter pauses and a pause card opens.
    if (r() < 0.08) store.addSpend("m", { workerSeconds: 60_000 });
    // Between steps you answer some open cards; a retried slice may now build.
    for (const c of store.cards.open("m")) {
      if (r() < 0.5) continue;
      const option = pick(c.options).id;
      const values = option === "raise-caps" ? { minutes: 100_000 } : {};
      if (c.sliceId && plans[c.sliceId] && option === "retry")
        plans[c.sliceId] = { builder: pick(OUTCOMES), verdict: "pass" };
      const res = answerCard(store, {
        slug: "m",
        cardId: c.id,
        option,
        values,
        answeredBy: "law",
        via: "cli",
      });
      if (!res.ok) throw new Error(`answer refused: ${res.reason}`);
    }
  }
  return { crashes, cards: store.listDecisions("m").length, blocked };
}

describe("law conformance: a blocked slice always has exactly one open Accept Card", () => {
  for (const seed of [1, 7, 42, 1234, 9001]) {
    test(
      `randomized run with crashes between effects, seed ${seed}`,
      withRepo(async (_repo, store) => {
        const { crashes, cards, blocked } = await randomRun(store, seed);
        expect(crashes).toBeGreaterThan(0);
        expect(blocked).toBeGreaterThan(0);
        expect(cards).toBeGreaterThan(0);
      }),
      60_000,
    );
  }
});
