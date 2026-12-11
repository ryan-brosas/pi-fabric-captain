import { describe, expect, test } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { answerCard } from "../src/captain/cards.js";
import { runStep } from "../src/captain/step/runner.js";
import type { AppliedEffect } from "../src/captain/step/types.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { CardOptionId, DecisionCard, SliceStatus } from "../src/captain/types.js";
import { type LawState, type LawStatus, type LawView, SliceLaw } from "./slice-law-model.js";
import { commitFile, FakeHost, FakeJudge, fast, git, type Plan, withRepo } from "./step-fixtures.js";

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

/**
 * How a store slice status maps onto the law model (laws/slice.laws.ts):
 * - `in_progress` is the law's `active`, `completed` its `done`, `integrated` its `merged`.
 * - `blocked` and `reverted` are both the law's `blocked`: each waits on an open slice card. A failed
 *   post-merge check is the law's `revert` (merged -> blocked); here it lands in the merge's own step.
 * - Approve on a law-edit card is the law's `answer` with `approve`: blocked -> `completed` (`done`) when
 *   the slice's patch-id is still the card's; otherwise the slice stays blocked with a new law-edit card.
 * - Ending a mission is the law's `end`: every slice not merged or split becomes `dropped`.
 * A card counts as open from when it opens until the step that applies its answer: an answer you gave since
 * the last step stands in for the open card until then.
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

/** Law events one step may take for one slice: answer, dispatch, finish, merge, revert, end and so on. */
const LAW_STEPS = 6;
const MAX_RETRIES = 1;

/** A slice of mission m as the law sees it: its status, its waiting card, and whether the mission ended. */
function lawView(store: CaptainStore, sliceId: string): LawView {
  const s = store.getSlice("m", sliceId);
  const status = store.getMission("m")?.status;
  const waiting = store
    .listDecisions("m")
    .filter((c) => c.sliceId === sliceId && (c.kind === "slice" || c.kind === "law-edit") && WAITING(c));
  if (!s) throw new Error(`slice ${sliceId} is gone`);
  if (waiting.length > 1) throw new Error(`slice ${sliceId} has ${waiting.length} cards waiting`);
  return {
    status: LAW_STATUS[s.status],
    card: waiting.length === 1,
    lawCard: waiting[0]?.kind === "law-edit",
    ended: status === "completed" || status === "aborted",
  };
}

/**
 * Drives every slice through the law model: what the store shows now must be a state the real rule of
 * laws/slice.laws.ts reaches from what it showed before, in at most LAW_STEPS events. So a step that leaves a
 * blocked slice without its card, an End that leaves a slice blocked or keeps a card, or any slice change
 * after End (the rule has no step out of `ended`) fails here. Each slice keeps every law state that fits.
 */
class LawTracker {
  private readonly law = new SliceLaw(MAX_RETRIES);
  private readonly states = new Map<string, LawState[]>();

  check(store: CaptainStore, where: string): void {
    for (const s of store.listSlices("m")) {
      const to = lawView(store, s.id);
      const from = this.states.get(s.id) ?? [this.law.init()];
      const next = this.law.follow(from, to, LAW_STEPS);
      if (next.length === 0) {
        const was = from.map((x) => JSON.stringify(this.law.view(x))).join(" or ");
        throw new Error(
          `${where}: slice ${s.id} (${s.status}) went from ${was} to ${JSON.stringify(to)}, which the law forbids`,
        );
      }
      this.states.set(s.id, next);
    }
    const cards = store.listDecisions("m");
    const mission = store.getMission("m");
    if (mission?.status === "completed" || mission?.status === "aborted") {
      const open = cards.filter((c) => c.status === "open");
      if (open.length > 0)
        throw new Error(`${where}: mission is ${mission.status} with open card ${open[0]?.id}`);
    }
    const pause = store.meter.lastPause("m");
    const pauses = cards.filter((c) => c.kind === "pause" && WAITING(c));
    if (pauses.length > 1) throw new Error(`${where}: ${pauses.length} pause cards waiting`);
    if (mission?.status === "paused" && pause?.cause === "caps" && pauses.length !== 1)
      throw new Error(`${where}: mission paused for caps without a pause card`);
  }
}

const OUTCOMES = ["completed", "failed", "blocked"] as const;

/** What a run did, so the seeds together must cover every law event the test drives. */
interface RunStats {
  crashes: number;
  blocked: number;
  lawEdits: number;
  approvals: number;
  staleApprovals: number;
  reverts: number;
  ends: number;
  stepsAfterEnd: number;
}

async function randomRun(store: CaptainStore, seed: number): Promise<RunStats> {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  store.initMission({
    slug: "m",
    goal: `seed ${seed}`,
    caps: { tokens: 10_000, minutes: 1000, maxRetries: MAX_RETRIES },
  });
  const ids = ["a", "b", "c", "d"];
  const plans: Record<string, Plan> = {};
  // A completed build commits a file of its own, so a slice rebuilt after a retry always has a new commit.
  const build = (id: string, builder: Plan["builder"], verdict: Plan["verdict"]): Plan => ({
    builder,
    verdict,
    onBuild: (req, attempt) => {
      if (builder === "completed") commitFile(req.cwd, `${id}/file${attempt}.txt`, `${id}\n`);
    },
  });
  ids.forEach((id, i) => {
    const dependsOn = i > 0 && r() < 0.4 ? [ids[i - 1] as string] : [];
    store.addSlice({ missionSlug: "m", id, title: id, scopeGlobs: [`${id}/**`], dependsOn });
    plans[id] = build(id, pick(OUTCOMES), r() < 0.8 ? "pass" : "fail");
  });
  // l edits a law file, so it waits on a law-edit card (the law's lawEdit); approving it is `approve`.
  store.addSlice({ missionSlug: "m", id: "l", title: "l", scopeGlobs: ["laws/**"] });
  plans.l = {
    verdict: "pass",
    onBuild: (req, attempt) =>
      commitFile(req.cwd, `laws/l${attempt}.laws.ts`, `export const n = ${attempt};\n`),
  };
  // e's first build fails the post-merge check, so its merge is reverted (the law's revert); later builds fix it.
  store.addSlice({ missionSlug: "m", id: "e", title: "e", scopeGlobs: ["e/**"] });
  plans.e = {
    verdict: "pass",
    onBuild: (req, attempt) => {
      if (attempt === 1) return commitFile(req.cwd, "e/revert", "fails post-merge\n");
      git(req.cwd, ["rm", "-q", "--ignore-unmatch", "e/revert"]);
      commitFile(req.cwd, `e/file${attempt}.txt`, "e\n");
    },
  };
  const host = new FakeHost(plans);
  const judge = new FakeJudge([
    { answer: "retry" },
    { answer: "escalate" },
    { answer: "malformed" },
    { answer: "retry" },
  ]);
  const options = { host, judge, ...fast, postMergeCommands: ["test ! -e e/revert"] };
  const law = new LawTracker();
  const stats: RunStats = {
    crashes: 0,
    blocked: 0,
    lawEdits: 0,
    approvals: 0,
    staleApprovals: 0,
    reverts: 0,
    ends: 0,
    stepsAfterEnd: 0,
  };
  // Most runs end the mission early, at a random step while slices are still live; the rest never end it.
  const endAt = r() < 0.75 ? 6 + Math.floor(r() * 20) : Number.POSITIVE_INFINITY;
  const choose = (c: DecisionCard, step: number): CardOptionId => {
    const ids = c.options.map((o) => o.id);
    if (c.kind === "pause") return step >= endAt ? "end" : pick(ids.filter((o) => o !== "end"));
    const yes = ids.includes("approve") ? "approve" : ids.includes("retry") ? "retry" : pick(ids);
    return r() < 0.75 ? yes : pick(ids);
  };
  for (let step = 0; step < 45; step += 1) {
    const ended = store.getMission("m")?.status === "aborted";
    // Sometimes a crash lands after a random effect of this step.
    const crashAt = r() < 0.35 ? Math.floor(r() * 6) : -1;
    let n = 0;
    const afterEffect = ({ effect, result }: AppliedEffect) => {
      if (effect.kind === "merge" && !result.ok && result.reverted === true) stats.reverts += 1;
      if (effect.kind === "escalate" && effect.trigger === "law-edit" && result.ok) stats.lawEdits += 1;
      if (n++ === crashAt) throw new Crash(`crash after effect ${crashAt}`);
    };
    try {
      await runStep(store, "m", { ...options, afterEffect });
    } catch (err) {
      if (!(err instanceof Crash)) throw err;
      stats.crashes += 1;
    }
    if (ended) stats.stepsAfterEnd += 1;
    law.check(store, `seed ${seed} step ${step}${n > crashAt && crashAt >= 0 ? " (crashed)" : ""}`);
    stats.blocked += store.listSlices("m").filter((s) => s.status === "blocked").length;
    // Sometimes cap spend jumps, so the meter pauses and a pause card opens.
    // At endAt it always jumps, so a pause card opens for you to answer End.
    const mission = store.getMission("m");
    if (mission?.status === "active" && (r() < 0.08 || step >= endAt))
      store.addSpend("m", { workerSeconds: (mission.caps.minutes ?? 0) * 60 + 60 });
    // Between steps you answer some open cards; a retried slice may now build.
    for (const c of store.cards.open("m")) {
      if (r() < 0.5 && !(c.kind === "pause" && step >= endAt)) continue;
      const option = choose(c, step);
      const values = option === "raise-caps" ? { minutes: 100_000 } : {};
      if (c.sliceId && plans[c.sliceId] && option === "retry" && ids.includes(c.sliceId))
        plans[c.sliceId] = build(c.sliceId, pick(OUTCOMES), "pass");
      const res = answerCard(store, {
        slug: "m",
        cardId: c.id,
        option,
        values,
        answeredBy: "law",
        via: "cli",
      });
      if (!res.ok) throw new Error(`answer refused: ${res.reason}`);
      if (option === "end") stats.ends += 1;
      if (option === "approve") {
        stats.approvals += 1;
        // Sometimes the change moves on before the step applies the approval: a stale approve.
        if (r() < 0.4) {
          sql(
            store,
            "UPDATE slices SET verify_receipt = json_set(verify_receipt, '$.patchId', 'moved') WHERE id = 'l'",
          );
          stats.staleApprovals += 1;
        }
      }
    }
  }
  return stats;
}

function sql(store: CaptainStore, statement: string): void {
  const db = new DatabaseSync(store.dbPath);
  try {
    db.exec(statement);
  } finally {
    db.close();
  }
}

describe("law conformance: every slice follows laws/slice.laws.ts, crashes and End included", () => {
  const all: RunStats[] = [];
  for (const seed of [1, 7, 42, 1234, 9001, 31337]) {
    test(
      `randomized run with crashes between effects, seed ${seed}`,
      withRepo(async (_repo, store) => {
        const stats = await randomRun(store, seed);
        all.push(stats);
        expect(stats.crashes).toBeGreaterThan(0);
        expect(stats.blocked).toBeGreaterThan(0);
      }),
      60_000,
    );
  }

  test("the seeds together drive lawEdit, approve (fresh and stale), revert and end, and step after End", () => {
    const sum = (k: keyof RunStats) => all.reduce((n, s) => n + s[k], 0);
    expect(all).toHaveLength(6);
    for (const k of ["lawEdits", "approvals", "staleApprovals", "reverts", "ends", "stepsAfterEnd"] as const)
      expect({ [k]: sum(k) > 0 }).toEqual({ [k]: true });
  });
});
