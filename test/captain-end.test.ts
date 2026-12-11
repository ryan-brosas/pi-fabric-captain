import { describe, expect, test } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { answerCard } from "../src/captain/cards.js";
import { applyAnswers } from "../src/captain/step/cards.js";
import { decide } from "../src/captain/step/decide.js";
import { runMission } from "../src/captain/step/drive.js";
import { runStep } from "../src/captain/step/runner.js";
import type { Snapshot } from "../src/captain/step/types.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { SliceStatus } from "../src/captain/types.js";
import {
  commitFile,
  FakeHost,
  fast,
  git,
  kinds,
  missionFixture,
  receipt,
  slice,
  withRepo,
  worker,
} from "./step-fixtures.js";

function sql(store: CaptainStore, statement: string): void {
  const db = new DatabaseSync(store.dbPath);
  try {
    db.exec(statement);
  } finally {
    db.close();
  }
}

const statuses = (store: CaptainStore): Record<string, SliceStatus> =>
  Object.fromEntries(store.listSlices("m").map((s) => [s.id, s.status]));

/** Every slice, card and worker row of mission m, for "nothing changes after End". */
const rows = (store: CaptainStore) => ({
  slices: store.listSlices("m").map((s) => ({ ...s, updatedAt: 0 })),
  cards: store.listDecisions("m"),
});

describe("End mission drops every slice not merged or split (Q45)", () => {
  test(
    "End drops pending, in_progress, completed, blocked and reverted slices and keeps integrated, split and dropped",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "End", caps: { tokens: 100, minutes: 10 } });
      const want: Record<string, SliceStatus> = {
        p: "pending",
        i: "in_progress",
        c: "completed",
        b: "blocked",
        r: "reverted",
        g: "integrated",
        s: "split",
        d: "dropped",
      };
      for (const id of Object.keys(want))
        store.addSlice({ missionSlug: "m", id, title: id, scopeGlobs: [`${id}/**`] });
      for (const [id, status] of Object.entries(want))
        sql(store, `UPDATE slices SET status = '${status}', last_error = 'before' WHERE id = '${id}'`);
      store.failures.escalate("m", "b", { trigger: "judge", status: "blocked", reason: "stuck" }, 5);
      store.failures.escalate("m", "r", { trigger: "revert", status: "reverted", reason: "post-merge" }, 5);
      expect(store.cards.open("m")).toHaveLength(2);

      expect(store.meter.end("m", "tester", 1000)).toBe(true);
      expect(store.getMission("m")?.status).toBe("aborted");
      expect(statuses(store)).toEqual({
        p: "dropped",
        i: "dropped",
        c: "dropped",
        b: "dropped",
        r: "dropped",
        g: "integrated",
        s: "split",
        d: "dropped",
      });
      for (const id of ["p", "i", "c", "b", "r"])
        expect(store.getSlice("m", id)?.lastError).toBe("Dropped: mission ended early by tester");
      // Kept slices keep their reason: End changes nothing about them.
      for (const id of ["g", "s", "d"]) expect(store.getSlice("m", id)?.lastError).toBe("before");
      expect(store.cards.open("m")).toHaveLength(0);
      // A second End finds the mission finished and changes nothing.
      const before = rows(store);
      expect(store.meter.end("m", "tester", 2000)).toBe(false);
      expect(rows(store)).toEqual(before);
      // Pi can't add a slice to an ended mission either.
      expect(() => store.addSlice({ missionSlug: "m", id: "z", title: "z", scopeGlobs: ["z/**"] })).toThrow(
        "Mission m is aborted; it takes no new slices",
      );
    }),
  );

  test(
    "a live worker that settles after End is discarded, a running one is stopped, and both slices stay dropped",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "End", caps: { tokens: 10_000, minutes: 1000 } });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const host = new FakeHost({ b: { hang: true } });
      await runStep(store, "m", { host, ...fast }); // claims both and starts two builders
      await runStep(store, "m", { host, ...fast }); // a's builder commits and writes its report
      expect(host.started.map((r) => r.sliceId).sort()).toEqual(["a", "b"]);
      expect(statuses(store)).toEqual({ a: "in_progress", b: "in_progress" });

      expect(store.meter.end("m", "tester", Date.now())).toBe(true);
      const ended = rows(store);
      const r = await runStep(store, "m", { host, ...fast });
      // a's builder settles completed: settled and discarded, never completed, verified or judged.
      // b's builder is still running: stopped.
      expect(kinds(r).sort()).toEqual(["discard", "settle", "stopWorker"]);
      expect(host.stopped).toHaveLength(1);
      expect(statuses(store)).toEqual({ a: "dropped", b: "dropped" });
      expect(store.listUnsettledWorkers("m")).toHaveLength(0);
      expect(rows(store)).toEqual(ended);
      // Later steps change nothing either.
      await runMission(store, "m", { host, ...fast, wait: async () => {} });
      expect(rows(store)).toEqual(ended);
      expect(host.started).toHaveLength(2);
    }),
  );

  test(
    "a reviewer passing after End merges nothing and records no review",
    withRepo(async (repo, store) => {
      const mission = store.initMission({ slug: "m", goal: "End", caps: { tokens: 10_000, minutes: 1000 } });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const host = new FakeHost({ a: { verdict: "pass" } });
      for (let i = 0; i < 10 && !host.started.some((w) => w.role !== "builder"); i += 1)
        await runStep(store, "m", { host, ...fast });
      expect(host.started.some((w) => w.role === "reviewer")).toBe(true);
      await runStep(store, "m", { host, ...fast }); // the reviewer writes its pass
      expect(store.getSlice("m", "a")?.status).toBe("completed");
      const head = git(repo, ["rev-parse", mission.integrationBranch]);

      expect(store.meter.end("m", "tester", Date.now())).toBe(true);
      const r = await runStep(store, "m", { host, ...fast });
      expect(kinds(r)).not.toContain("merge");
      expect(kinds(r)).not.toContain("recordReview");
      expect(store.getSlice("m", "a")).toMatchObject({ status: "dropped", reviews: [] });
      expect(git(repo, ["rev-parse", mission.integrationBranch])).toBe(head);
    }),
  );

  test("decide: an ended mission's step only settles, stops, discards and meters, whatever its slices say", () => {
    for (const status of ["aborted", "completed"] as const) {
      const snapshot: Snapshot = {
        mission: { ...missionFixture("p"), status },
        slices: [
          slice("a", "pending"),
          slice("b", "completed", { verifyReceipt: receipt(["b/file.txt"]) }),
          slice("c", "in_progress"),
          slice("d", "blocked"),
        ],
        workers: [
          worker("wc", "c", "builder", null),
          worker("wb", "b", "reviewer", "p1"),
          worker("wd", "c", "builder", null),
        ],
        settled: [],
        observations: [
          { workerId: "wc", state: "settled", outcome: "failed", verdict: null, summary: "broke" },
          { workerId: "wb", state: "settled", outcome: "completed", verdict: "pass", summary: "ok" },
          { workerId: "wd", state: "running" },
        ],
        now: 1000,
      };
      const effects = decide(snapshot);
      // No meter effect here: the fixture's workers ran under a second and read no tokens.
      expect(effects.map((e) => e.kind)).toEqual(["settle", "settle", "stopWorker", "discard", "discard"]);
      expect(effects.filter((e) => e.kind === "stopWorker")).toMatchObject([
        { workerId: "wd", reason: `mission p is ${status}` },
      ]);
      // Spend is still charged, but past a cap nothing pauses or stops through the meter: only meter effects.
      const capped = {
        ...snapshot,
        mission: { ...snapshot.mission, caps: { ...snapshot.mission.caps, minutes: 1 } },
      };
      const late = decide({ ...capped, now: 10_000_000 }).map((e) => e.kind);
      expect(late).toContain("meter");
      expect(late.filter((k) => k !== "meter")).toEqual([
        "settle",
        "settle",
        "stopWorker",
        "discard",
        "discard",
      ]);
    }
  });
});

describe("a stale law-edit approval", () => {
  test(
    "leaves the blocked slice an open law-edit card in the same transaction as the answer",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Laws" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["laws/**"] });
      const host = new FakeHost({
        a: { onBuild: (req) => commitFile(req.cwd, "laws/x.laws.ts", "export const x = 1;\n") },
      });
      await runMission(store, "m", { host, ...fast, wait: async () => {} });
      const [card] = store.cards.open("m");
      expect(card).toMatchObject({ kind: "law-edit" });
      const res = answerCard(store, {
        slug: "m",
        cardId: card?.id ?? "",
        option: "approve",
        values: {},
        answeredBy: "tester",
        via: "cli",
      });
      expect(res.ok).toBe(true);
      sql(
        store,
        "UPDATE slices SET verify_receipt = json_set(verify_receipt, '$.patchId', 'moved') WHERE id = 'a'",
      );
      // Only the answer's transaction runs: no reconcile, no later step.
      applyAnswers(store, "m", () => 5000);
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      expect(store.cards.open("m")).toMatchObject([{ kind: "law-edit", sliceId: "a", patchId: "moved" }]);
      expect(store.cards.get("m", card?.id ?? "")?.appliedAt).toBe(5000);
    }),
  );
});
