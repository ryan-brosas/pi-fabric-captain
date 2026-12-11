import { describe, expect, test } from "bun:test";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FabricInvocationContext } from "pi-fabric/protocol";
import { answerCard } from "../src/captain/cards.js";
import type { Notifier } from "../src/captain/notify.js";
import { createCaptainProvider } from "../src/captain/provider.js";
import type { WakeResult } from "../src/captain/service/wake.js";
import { reconcileCards } from "../src/captain/step/cards.js";
import { runMission } from "../src/captain/step/drive.js";
import { runStep } from "../src/captain/step/runner.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { DecisionCard } from "../src/captain/types.js";
import { main } from "./cli-harness.js";
import { FakeHost, fast, withRepo } from "./step-fixtures.js";

const answer = (store: CaptainStore, cardId: string, option: string, values = {}) =>
  answerCard(store, { slug: "m", cardId, option, values, answeredBy: "tester", via: "cli" });

function sql(store: CaptainStore, statement: string): void {
  const db = new DatabaseSync(store.dbPath);
  try {
    db.exec(statement);
  } finally {
    db.close();
  }
}

function count(store: CaptainStore, kind: string): number {
  const db = new DatabaseSync(store.dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT count(*) AS n FROM events WHERE kind = ?").get(kind) as { n: number };
    return Number(row.n);
  } finally {
    db.close();
  }
}

const context = (cwd: string): FabricInvocationContext =>
  ({
    cwd,
    signal: undefined,
    parentToolCallId: "p",
    nestedToolCallId: "n",
    extensionContext: { sessionManager: { getSessionId: () => "s-9" } },
    update: () => {},
  }) as unknown as FabricInvocationContext;

const wakes: string[] = [];
const wake = (_root: string, slug: string): WakeResult => {
  wakes.push(slug);
  return { woke: true, unit: "u", reason: "started u" };
};

const blockedA = async (store: CaptainStore, caps = {}) => {
  store.initMission({ slug: "m", goal: "Fixes", caps });
  store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
  const host = new FakeHost({ a: { builder: "blocked" } });
  await runMission(store, "m", { host, ...fast, wait: async () => {} });
  return host;
};

const sliceCards = (store: CaptainStore, id: string): DecisionCard[] =>
  store.cards.list("m").filter((c) => c.sliceId === id && c.kind === "slice");

describe("card ids: notes have their own id space", () => {
  test(
    "a note can't take a service id, and a c<N> row already there can't break the next cap pause or slice block",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "Ids", caps: { minutes: 1 } });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const provider = createCaptainProvider({ wake });
      const note = { slug: "m", id: "c2", title: "Forged", summary: "takes c2", status: "open" };
      await expect(provider.invoke("decision_record", note, context(repo))).rejects.toThrow(
        "Note id c2 has the format of the Captain service's own cards (c<N>)",
      );
      expect(store.cards.get("m", "c2")).toBeNull();
      // A c<N> row already in the table (an old note, or one written straight to SQLite).
      store.transaction(() =>
        store.cards.insert({ missionSlug: "m", id: "c2", kind: "note", title: "old", summary: "" }, 1),
      );
      store.addSpend("m", { workerSeconds: 120 });
      expect(store.meter.pause("m", "caps", "Cap reached", Date.now())).toBe(true);
      expect(store.getMission("m")?.status).toBe("paused");
      const pause = store.cards.forPause("m");
      expect(pause?.id).toBe("c3");
      store.meter.setCaps("m", { minutes: 1000 }, "tester", Date.now());
      store.meter.resume("m", "tester", "go on", Date.now());
      await runMission(store, "m", {
        host: new FakeHost({ a: { builder: "blocked" } }),
        ...fast,
        wait: async () => {},
      });
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      expect(sliceCards(store, "a")).toMatchObject([{ id: "c4", status: "open" }]);
    }),
  );

  test(
    "decision_record goes through the controls' caller guard: a worker's own session is refused",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "Guard" });
      const provider = createCaptainProvider({ wake });
      const args = { slug: "m", id: "n1", title: "Note", summary: "from a worker", status: "open" };
      const inside = path.join(repo, ".pi", "captains", "m", "worktrees", "a");
      await expect(provider.invoke("decision_record", args, context(inside))).rejects.toThrow(
        "Captain controls are refused inside a Captain mission folder",
      );
      expect(store.cards.get("m", "n1")).toBeNull();
      await provider.invoke("decision_record", args, context(repo));
      expect(store.cards.get("m", "n1")).toMatchObject({ kind: "note", status: "open" });
    }),
  );
});

describe("cards answer from the CLI", () => {
  test(
    "refuses a caller whose cwd is at or under a .herdr-spawn-fence, as the Pi guard does",
    withRepo(async (repo, store) => {
      await blockedA(store);
      wakes.length = 0;
      const err: string[] = [];
      const io = (cwd: string) => ({
        out: () => {},
        err: (l: string) => err.push(l),
        serviceWake: wake,
        cwd,
      });
      const argv = ["cards", "answer", repo, "m", "c1", "--option", "retry"];
      for (const cwd of [path.join(repo, ".pi", "captains"), path.join(repo, ".pi", "captains", "m", "x")]) {
        expect(await main(argv, io(cwd))).toBe(1);
        expect(err.at(-1)).toStartWith(
          "answer refused: Captain controls are refused inside a Captain mission folder (",
        );
      }
      expect(store.cards.get("m", "c1")?.status).toBe("open");
      expect(wakes).toEqual([]);
      expect(await main(argv, io(repo))).toBe(0);
      expect(store.cards.get("m", "c1")?.status).toBe("answered");
    }),
  );
});

describe("an answer that lands mid-step", () => {
  test(
    "after applyAnswers and before reconcileCards: no second card opens or notifies, and the next step applies it once",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Mid-step" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const host = new FakeHost({ a: { builder: "blocked" } });
      const notified: string[] = [];
      const notify: Notifier = async (card) => {
        notified.push(card.id);
        return { ok: true, command: ["fake"] };
      };
      let answered: string | null = null;
      const afterEffect = () => {
        const open = store.cards.open("m").find((c) => c.sliceId === "a");
        if (answered === null && open) {
          expect(answer(store, open.id, "drop").ok).toBe(true);
          answered = open.id;
        }
      };
      for (let i = 0; i < 8 && answered === null; i += 1)
        await runStep(store, "m", { host, ...fast, notify, afterEffect });
      expect(answered).not.toBeNull();
      // The step that opened and saw the card answered ended without a second card or notification.
      expect(sliceCards(store, "a")).toMatchObject([{ id: answered, status: "answered", appliedAt: null }]);
      expect(store.cards.open("m")).toHaveLength(0);
      expect(notified).toEqual([]);
      const next = await runStep(store, "m", { host, ...fast, notify });
      const applies = next.applied.filter((a) => a.effect.kind === "applyAnswer");
      expect(applies).toMatchObject([{ effect: { cardId: answered, option: "drop" }, result: { ok: true } }]);
      expect(store.getSlice("m", "a")?.status).toBe("dropped");
      const after = await runStep(store, "m", { host, ...fast, notify });
      expect(after.applied.filter((a) => a.effect.kind === "applyAnswer")).toHaveLength(0);
      expect(count(store, "card.applied")).toBe(1);
      expect(sliceCards(store, "a")).toHaveLength(1);
      expect(notified).toEqual([]);
    }),
  );
});

describe("ending a mission closes its cards", () => {
  test(
    "End mission cancels every open card in its transaction, and an ended mission opens no card",
    withRepo(async (_repo, store) => {
      await blockedA(store, { minutes: 1000 });
      store.recordNote({ missionSlug: "m", id: "n1", title: "Note", summary: "FYI" });
      store.addSpend("m", { workerSeconds: 120_000 });
      await runStep(store, "m", { host: new FakeHost(), ...fast });
      const pause = store.cards.forPause("m") as DecisionCard;
      expect(
        store.cards
          .open("m")
          .map((c) => c.kind)
          .sort(),
      ).toEqual(["note", "pause", "slice"]);
      expect(store.meter.end("m", "tester", Date.now())).toBe(true);
      for (const c of store.cards.list("m"))
        expect(c).toMatchObject({ status: "cancelled", result: "mission ended" });
      expect(store.cards.open("m")).toHaveLength(0);
      expect(store.cards.openForSlice("m", "a", { trigger: "unknown", reason: "x" }, Date.now())).toBeNull();
      expect(store.cards.openForPause("m", "x", Date.now())).toBeNull();
      await runStep(store, "m", { host: new FakeHost(), ...fast });
      expect(store.cards.open("m")).toHaveLength(0);
      expect(answer(store, pause.id, "resume").ok).toBe(false);
    }),
  );

  test(
    "the End answer, applied in a step, leaves no card open",
    withRepo(async (_repo, store) => {
      await blockedA(store, { minutes: 1000 });
      store.addSpend("m", { workerSeconds: 120_000 });
      await runStep(store, "m", { host: new FakeHost(), ...fast });
      const pause = store.cards.forPause("m") as DecisionCard;
      expect(answer(store, pause.id, "end").ok).toBe(true);
      await runStep(store, "m", { host: new FakeHost(), ...fast });
      expect(store.getMission("m")?.status).toBe("aborted");
      expect(store.cards.open("m")).toHaveLength(0);
      expect(sliceCards(store, "a")).toMatchObject([{ status: "cancelled", result: "mission ended" }]);
    }),
  );

  test(
    "answerCard refuses a card of a completed or aborted mission; reconcile closes one left open",
    withRepo(async (_repo, store) => {
      await blockedA(store);
      for (const status of ["completed", "aborted"]) {
        sql(store, `UPDATE missions SET status = '${status}' WHERE slug = 'm'`);
        expect(answer(store, "c1", "retry")).toMatchObject({
          ok: false,
          reason: `Mission m is ${status}; its cards take no answer`,
        });
        expect(store.cards.get("m", "c1")?.status).toBe("open");
      }
      reconcileCards(store, "m", Date.now());
      expect(store.cards.get("m", "c1")).toMatchObject({ status: "cancelled", result: "mission ended" });
    }),
  );
});

describe("applying answers", () => {
  test(
    "a throw while applying rolls back the answer's partial writes; the card is still applied with the refusal",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Savepoint", caps: { minutes: 1 } });
      store.addSpend("m", { workerSeconds: 120 });
      await runStep(store, "m", { host: new FakeHost(), ...fast });
      const pause = store.cards.forPause("m") as DecisionCard;
      expect(answer(store, pause.id, "raise-caps", { minutes: 100 }).ok).toBe(true);
      store.meter.resume = () => {
        throw new Error("boom after setCaps");
      };
      await runStep(store, "m", { host: new FakeHost(), ...fast });
      expect(store.cards.get("m", pause.id)?.result).toBe("refused: boom after setCaps");
      expect(store.cards.get("m", pause.id)?.appliedAt).not.toBeNull();
      expect(store.getMission("m")?.caps.minutes).toBe(1);
      expect(count(store, "mission.caps")).toBe(0);
    }),
  );

  test(
    "card.applied is recorded only when a row changed",
    withRepo(async (_repo, store) => {
      await blockedA(store);
      expect(answer(store, "c1", "drop").ok).toBe(true);
      const at = Date.now();
      expect(store.transaction(() => store.cards.markApplied("m", "c1", "done", at))).toBe(true);
      expect(store.transaction(() => store.cards.markApplied("m", "c1", "again", at))).toBe(false);
      expect(store.transaction(() => store.cards.markApplied("m", "c99", "none", at))).toBe(false);
      expect(count(store, "card.applied")).toBe(1);
      expect(store.cards.get("m", "c1")?.result).toBe("done");
    }),
  );
});
