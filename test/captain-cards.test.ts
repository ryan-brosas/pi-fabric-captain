import { describe, expect, test } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { answerCard } from "../src/captain/cards.js";
import { prepareBaseWorktree } from "../src/captain/git-refinery.js";
import { resumeFromPi } from "../src/captain/provider-control.js";
import { sliceOutcomes } from "../src/captain/scope.js";
import type { WakeResult } from "../src/captain/service/wake.js";
import { runMission } from "../src/captain/step/drive.js";
import { runStep } from "../src/captain/step/runner.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { DecisionCard } from "../src/captain/types.js";
import { commitFile, FakeHost, FakeJudge, fast, withRepo } from "./step-fixtures.js";

const run = (store: CaptainStore, host: FakeHost, extra = {}) =>
  runMission(store, "m", { host, ...fast, wait: async () => {}, ...extra });

const openCards = (store: CaptainStore): DecisionCard[] => store.cards.open("m");

function only(store: CaptainStore): DecisionCard {
  const open = openCards(store);
  expect(open).toHaveLength(1);
  return open[0] as DecisionCard;
}

const answer = (store: CaptainStore, cardId: string, option: string, values = {}, wake?: () => WakeResult) =>
  answerCard(store, { slug: "m", cardId, option, values, answeredBy: "tester", via: "cli" }, wake);

function sql(store: CaptainStore, statement: string): void {
  const db = new DatabaseSync(store.dbPath);
  try {
    db.exec(statement);
  } finally {
    db.close();
  }
}

describe("blocked slice cards", () => {
  test(
    "a slice the judge escalates gets one card with why, attempts, spend and terminal; Retry resets its retries and it merges",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Cards" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const plans = { a: { builder: "failed" as const } };
      const host = new FakeHost(plans);
      await run(store, host, { judge: new FakeJudge([{ answer: "retry" }]) });
      const blocked = store.getSlice("m", "a");
      expect(blocked?.status).toBe("blocked");
      expect(blocked?.retryCount).toBe(2);
      const card = only(store);
      expect(card).toMatchObject({
        kind: "slice",
        sliceId: "a",
        status: "open",
        title: "Slice a is blocked",
      });
      expect(card.options.map((o) => o.id)).toEqual(["retry", "drop"]);
      expect(card.summary).toContain("It failed and the retry limit or the judge sent it to you.");
      expect(card.summary).toContain("Attempts: 3 builder run(s), 2 retry(ies).");
      expect(card.summary).toContain("Spend on this slice:");
      expect(card.summary).toContain("Terminal: fake:3.");
      expect(card.terminalAddress).toBe("fake:3");

      const woke: string[] = [];
      const wake = () => {
        woke.push(store.cards.get("m", card.id)?.status ?? "");
        return { woke: true, unit: "u", reason: "started u" };
      };
      const r = answer(store, card.id, "retry", {}, wake);
      expect(r.ok).toBe(true);
      // Answering only records, then wakes: the slice is untouched until the service's next step.
      expect(woke).toEqual(["answered"]);
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      expect(openCards(store)).toHaveLength(0);

      const first = await runStep(store, "m", { host, ...fast });
      expect(first.applied[0]).toMatchObject({
        effect: { kind: "applyAnswer", cardId: card.id, option: "retry" },
        result: { ok: true },
      });
      expect(store.getSlice("m", "a")).toMatchObject({ retryCount: 0 });
      expect(store.cards.get("m", card.id)?.result).toBe("slice a back to pending, retries reset");
      plans.a.builder = "completed" as "failed";
      await run(store, host, { judge: new FakeJudge([{ answer: "retry" }]) });
      expect(store.getSlice("m", "a")?.status).toBe("integrated");
      expect(openCards(store)).toHaveLength(0);
    }),
  );

  test(
    "Drop drops the slice; a slice that depends on it blocks with its own card naming it; the mission accepts dropped slices",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Drop" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"], dependsOn: ["a"] });
      const host = new FakeHost({ a: { builder: "blocked" } });
      await run(store, host);
      const card = only(store);
      expect(card.summary).toContain("Its builder stopped and asked for help.");
      expect(store.getSlice("m", "b")?.status).toBe("pending");
      expect(answer(store, card.id, "drop").ok).toBe(true);
      await run(store, host);
      expect(store.getSlice("m", "a")).toMatchObject({
        status: "dropped",
        lastError: "Dropped by tester (card c1 via cli)",
      });
      expect(store.getSlice("m", "b")?.status).toBe("blocked");
      const dep = only(store);
      expect(dep).toMatchObject({ sliceId: "b", kind: "slice" });
      expect(dep.summary).toContain("It depends on a slice you dropped.");
      expect(dep.summary).toContain("slice a, which you dropped");
      expect(answer(store, dep.id, "drop").ok).toBe(true);
      await run(store, host);
      const outcomes = sliceOutcomes(store.listSlices("m"));
      expect([...outcomes.values()]).toEqual(["dropped", "dropped"]);
      expect(openCards(store)).toHaveLength(0);
    }),
  );

  test(
    "answers: the first wins, a second is refused; a wrong option, values an option doesn't take, or an unknown card are refused",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "CAS" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      await run(store, new FakeHost({ a: { builder: "blocked" } }));
      const card = only(store);
      const wrong = answer(store, card.id, "approve");
      expect(wrong).toMatchObject({
        ok: false,
        reason: `Card ${card.id} has no option approve; its options: retry, drop`,
      });
      const values = answer(store, card.id, "retry", { tokens: 5 });
      expect(values).toMatchObject({ ok: false, reason: "Option retry takes no tokens" });
      expect(answer(store, "c99", "retry")).toMatchObject({ ok: false, reason: "No card c99 in mission m" });
      expect(store.cards.get("m", card.id)?.status).toBe("open");
      let wakes = 0;
      const wake = () => {
        wakes += 1;
        return { woke: true, unit: "u", reason: "ok" };
      };
      expect(answer(store, card.id, "drop", {}, wake).ok).toBe(true);
      const second = answer(store, card.id, "retry", {}, wake);
      expect(second).toMatchObject({ ok: false, reason: `Card ${card.id} is answered, not open` });
      expect(wakes).toBe(1);
      expect(store.cards.get("m", card.id)?.answer).toMatchObject({
        option: "drop",
        answeredBy: "tester",
        via: "cli",
      });
    }),
  );

  test(
    "a crash between blocking a slice and opening its card can't happen: they share one transaction",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Atomic" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const host = new FakeHost({ a: { builder: "blocked" } });
      await runStep(store, "m", { host, ...fast });
      await runStep(store, "m", { host, ...fast });
      const real = store.cards.openForSlice.bind(store.cards);
      store.cards.openForSlice = () => {
        throw new Error("crash before the card");
      };
      await expect(runStep(store, "m", { host, ...fast })).rejects.toThrow("crash before the card");
      expect(store.getSlice("m", "a")?.status).toBe("in_progress");
      expect(openCards(store)).toHaveLength(0);
      store.cards.openForSlice = real;
      await runStep(store, "m", { host, ...fast });
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      expect(only(store).sliceId).toBe("a");
    }),
  );
});

describe("law-edit cards", () => {
  const lawPlan = {
    a: { onBuild: (req: { cwd: string }) => commitFile(req.cwd, "laws/x.laws.ts", "export const x = 1;\n") },
  };

  test(
    "a slice that edits a law file blocks with a law-edit card bound to its patch-id; Approve merges exactly that change",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Laws" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["laws/**"] });
      const host = new FakeHost(lawPlan);
      const steps = await run(store, host);
      expect(steps.flatMap((s) => s.applied).some((x) => x.effect.kind === "merge")).toBe(false);
      const slice = store.getSlice("m", "a");
      expect(slice?.status).toBe("blocked");
      const card = only(store);
      expect(card).toMatchObject({
        kind: "law-edit",
        title: "Slice a edits law files",
        patchId: slice?.verifyReceipt?.patchId,
      });
      expect(card.changesSummary).toBe("Law files: laws/x.laws.ts");
      expect(card.options.map((o) => o.id)).toEqual(["approve", "drop"]);
      expect(store.cards.lawEditApproved("m", "a", card.patchId as string)).toBe(false);
      expect(answer(store, card.id, "approve").ok).toBe(true);
      await run(store, host);
      expect(store.getSlice("m", "a")?.status).toBe("integrated");
      expect(store.cards.lawEditApproved("m", "a", card.patchId as string)).toBe(true);
      expect(store.cards.lawEditApproved("m", "a", "another-patch")).toBe(false);
    }),
  );

  test(
    "an approval of a patch-id the slice has moved on from approves nothing, and a new law-edit card asks again",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Laws" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["laws/**"] });
      const host = new FakeHost(lawPlan);
      await run(store, host);
      const card = only(store);
      expect(answer(store, card.id, "approve").ok).toBe(true);
      sql(
        store,
        "UPDATE slices SET verify_receipt = json_set(verify_receipt, '$.patchId', 'moved') WHERE id = 'a'",
      );
      await runStep(store, "m", { host, ...fast });
      expect(store.cards.get("m", card.id)?.result).toBe(
        `slice a's change is no longer patch-id ${card.patchId}; nothing approved`,
      );
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      expect(only(store)).toMatchObject({ kind: "law-edit", patchId: "moved" });
    }),
  );
});

describe("pause cards", () => {
  const capped = (store: CaptainStore) => {
    store.initMission({ slug: "m", goal: "Caps", caps: { tokens: 1000, minutes: 1 } });
    store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
    store.addSpend("m", { workerSeconds: 120 });
  };

  test(
    "a cap pause opens one pause card; Raise caps is validated like set_caps, then the mission runs again",
    withRepo(async (_repo, store) => {
      capped(store);
      const host = new FakeHost();
      await run(store, host);
      expect(store.getMission("m")?.status).toBe("paused");
      expect(host.started).toHaveLength(0);
      const card = only(store);
      expect(card).toMatchObject({ kind: "pause", title: "Mission m paused: Cap reached: minutes 2/1" });
      expect(card.options.map((o) => o.id)).toEqual(["raise-caps", "resume", "end"]);
      expect(answer(store, card.id, "raise-caps")).toMatchObject({
        ok: false,
        reason: "raise-caps needs --tokens, --minutes or --dollars",
      });
      expect(answer(store, card.id, "raise-caps", { minutes: 0 })).toMatchObject({
        ok: false,
        reason: "caps.minutes must stay set to a whole number of at least 1, got 0",
      });
      expect(answer(store, card.id, "raise-caps", { minutes: 1.5 }).ok).toBe(false);
      expect(answer(store, card.id, "resume", { minutes: 5 })).toMatchObject({
        ok: false,
        reason: "Option resume takes no minutes",
      });
      expect(answer(store, card.id, "raise-caps", { minutes: 100, dollars: 2.5 }).ok).toBe(true);
      await run(store, host);
      expect(store.getMission("m")?.caps).toMatchObject({ minutes: 100, dollarCents: 250, tokens: 1000 });
      expect(store.getSlice("m", "a")?.status).toBe("integrated");
      expect(store.cards.get("m", card.id)).toMatchObject({ status: "answered" });
      expect(openCards(store)).toHaveLength(0);
    }),
  );

  test(
    "Resume with the cap still reached pauses again with a new card; End ends the mission early and keeps its branches",
    withRepo(async (repo, store) => {
      capped(store);
      prepareBaseWorktree(store, "m");
      const host = new FakeHost();
      await run(store, host);
      const first = only(store);
      expect(answer(store, first.id, "resume").ok).toBe(true);
      await runStep(store, "m", { host, ...fast });
      expect(store.getMission("m")?.status).toBe("paused");
      const second = only(store);
      expect(second.id).not.toBe(first.id);
      expect(answer(store, second.id, "end").ok).toBe(true);
      await runStep(store, "m", { host, ...fast });
      expect(store.getMission("m")?.status).toBe("aborted");
      expect(store.cards.get("m", second.id)?.result).toBe("mission m ended early; its branches stay");
      // Q45: End drops every slice not merged or split, in the transaction that ends the mission.
      expect(store.getSlice("m", "a")).toMatchObject({
        status: "dropped",
        lastError: `Dropped: mission ended early by tester (card ${second.id} via cli)`,
      });
      expect(host.started).toHaveLength(0);
      const { execFileSync } = await import("node:child_process");
      const branches = execFileSync("git", ["branch", "--list", "captain/m/*"], {
        cwd: repo,
        encoding: "utf8",
      });
      expect(branches).toContain("captain/m/integration");
    }),
  );

  test(
    "a pause card closes as cancelled when the mission is resumed another way; a Pi pause opens no card",
    withRepo(async (_repo, store) => {
      capped(store);
      const host = new FakeHost();
      await run(store, host);
      const card = only(store);
      store.meter.setCaps("m", { minutes: 100 }, "tester", Date.now());
      const woke: string[] = [];
      const r = resumeFromPi(store, "m", "pi session", "by hand", (_root, slug) => {
        woke.push(slug);
        return { woke: true, unit: "u", reason: "started u" };
      });
      expect(r.message).toContain("Service: started u.");
      expect(woke).toEqual(["m"]);
      expect(store.cards.get("m", card.id)).toMatchObject({
        status: "cancelled",
        result: "resumed by pi session",
      });
      expect(store.meter.pause("m", "pi", "Paused from Pi", Date.now(), "pi session")).toBe(true);
      await runStep(store, "m", { host, ...fast });
      expect(openCards(store)).toHaveLength(0);
    }),
  );
});
