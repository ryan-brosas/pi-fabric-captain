import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import type { FabricInvocationContext } from "pi-fabric/protocol";
import { createCaptainProvider } from "../src/captain/provider.js";
import { partScopeRefusal, sliceOutcomes } from "../src/captain/scope.js";
import { decide } from "../src/captain/step/decide.js";
import { runMission } from "../src/captain/step/drive.js";
import { resolveFailure } from "../src/captain/step/failure.js";
import type { SplitPart } from "../src/captain/store-failures.js";
import type { HerdrClient } from "../src/herdr/types.js";
import { main } from "./cli-harness.js";
import {
  commitFile,
  FakeHost,
  FakeJudge,
  fast,
  missionFixture,
  receipt,
  slice,
  withRepo,
  worker,
} from "./step-fixtures.js";

const parts = (...globs: string[][]): SplitPart[] =>
  globs.map((scopeGlobs, i) => ({ title: `P${i + 1}`, description: "", scopeGlobs }));
const run = { ...fast, wait: async () => {} };

describe("a split slice's outcome", () => {
  test("a split slice is done when all its parts and their parts are integrated, failed when any part is blocked or reverted", () => {
    const s = (id: string, status: Parameters<typeof slice>[1], parent: string | null = null) =>
      slice(id, status, { parentSliceId: parent });
    const outcomes = (...xs: ReturnType<typeof s>[]) => Object.fromEntries(sliceOutcomes(xs));
    expect(outcomes(s("a", "split"), s("a.1", "integrated", "a"), s("a.2", "integrated", "a"))).toEqual({
      a: "done",
      "a.1": "done",
      "a.2": "done",
    });
    const nested = [s("a", "split"), s("a.1", "split", "a"), s("a.2", "integrated", "a")];
    expect(outcomes(...nested, s("a.1.1", "integrated", "a.1"), s("a.1.2", "pending", "a.1")).a).toBe("open");
    expect(outcomes(...nested, s("a.1.1", "integrated", "a.1"), s("a.1.2", "integrated", "a.1")).a).toBe(
      "done",
    );
    expect(outcomes(...nested, s("a.1.1", "reverted", "a.1"), s("a.1.2", "pending", "a.1")).a).toBe("failed");
    expect(outcomes(s("a", "split"), s("a.1", "blocked", "a"), s("a.2", "integrated", "a")).a).toBe("failed");
    expect(outcomes(s("a", "split")).a).toBe("open");
  });

  test(
    "a mission that recovers through a split exits 0 and the CLI shows the parts; a failed part fails it and exits 1",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "Split run" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const lines: string[] = [];
      const code = await main(["run", repo, "m"], {
        host: new FakeHost({ a: { builder: "failed" } }),
        judge: new FakeJudge([{ answer: "split", parts: parts([], []) }]),
        out: (l) => lines.push(l),
        wait: async () => {},
      });
      expect(lines.slice(-2)).toEqual([
        "mission m: 1 split, 2 integrated",
        "split a (done): a.1 integrated, a.2 integrated",
      ]);
      expect(code).toBe(0);

      store.initMission({ slug: "n", goal: "Split run that fails" });
      store.addSlice({ missionSlug: "n", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const more: string[] = [];
      const failed = await main(["run", repo, "n"], {
        host: new FakeHost({ b: { builder: "failed" }, "b.1": { builder: "failed" } }),
        judge: new FakeJudge([{ answer: "split", parts: parts([], []) }, { answer: "escalate" }]),
        out: (l) => more.push(l),
        wait: async () => {},
      });
      // Exact lines: the split parent fails only through its part, so it is not listed as unmerged itself.
      expect(more.slice(-3)).toEqual([
        "mission n: 1 split, 1 blocked, 1 integrated",
        "split b (failed): b.1 blocked, b.2 integrated",
        "blocked b.1: Builder failed: b.1 failed",
      ]);
      expect(failed).toBe(1);
    }),
  );

  test(
    "a slice added after a split that depends on the split slice waits for its parts, then builds",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Late dependant" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const judge = new FakeJudge([{ answer: "split", parts: parts(["a/x/**"], ["a/y/**"]) }]);
      const host = new FakeHost({ a: { builder: "failed" }, "a.2": { hang: true } });
      await runMission(store, "m", { host, judge, ...run, maxSteps: 12 }).catch(() => {});
      expect(store.getSlice("m", "a")?.status).toBe("split");
      store.addSlice({ missionSlug: "m", id: "d", title: "D", scopeGlobs: ["d/**"], dependsOn: ["a"] });
      expect(store.listReadySlices("m").map((s) => s.id)).toEqual([]);
      expect(store.claimSlice("m", "d")).toMatchObject({ ok: false, reason: "Unmet dependencies: a" });
      // a.2's builder now finishes: once both parts merge, d builds and merges.
      const hung = host.started.find((q) => q.sliceId === "a.2" && q.role === "builder");
      if (!hung) throw new Error("a.2 never started");
      commitFile(hung.cwd, "a/y/file.txt", "a.2\n");
      const token = /"token":"([0-9a-f]+)"/.exec(hung.prompt)?.[1];
      // The host gets the same token, in memory only, so it can redact the exact string.
      expect(hung.token).toBe(token);
      fs.writeFileSync(hung.reportPath, JSON.stringify({ token, status: "completed", summary: "done" }));
      await runMission(store, "m", { host, judge, ...run });
      expect(store.listSlices("m").map((s) => [s.id, s.status])).toEqual([
        ["a", "split"],
        ["a.1", "integrated"],
        ["a.2", "integrated"],
        ["d", "integrated"],
      ]);
    }),
  );
});

test(
  "a slice added after a split finished, that depends on the split slice, is ready, in the store and in the provider's status",
  withRepo(async (repo, store) => {
    store.initMission({ slug: "m", goal: "Dependant after split" });
    store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
    const judge = new FakeJudge([{ answer: "split", parts: parts(["a/x/**"], ["a/y/**"]) }]);
    await runMission(store, "m", { host: new FakeHost({ a: { builder: "failed" } }), judge, ...run });
    expect(store.listSlices("m").map((s) => [s.id, s.status])).toEqual([
      ["a", "split"],
      ["a.1", "integrated"],
      ["a.2", "integrated"],
    ]);
    store.addSlice({ missionSlug: "m", id: "d", title: "D", scopeGlobs: ["d/**"], dependsOn: ["a"] });
    expect(store.listReadySlices("m").map((s) => s.id)).toEqual(["d"]);
    const provider = createCaptainProvider({ herdrClient: {} as HerdrClient });
    const ctx = { cwd: repo, update: () => {}, activity: () => {} } as unknown as FabricInvocationContext;
    const status = (await provider.invoke("status", { slug: "m" }, ctx)) as { readySlices: string[] };
    expect(status.readySlices).toEqual(["d"]);
  }),
);

describe("split parts stay inside the slice's scope", () => {
  test("a part glob must be relative, without '..', and inside one of the parent's globs", () => {
    const parent = ["a/**", "lib/x.ts", "src/foo*"];
    for (const ok of [["a/**"], ["a/b/**"], ["./a/c.ts"], ["lib/x.ts"], ["src/foobar.ts"], []]) {
      expect(partScopeRefusal(parent, ok)).toBeNull();
    }
    expect(partScopeRefusal(parent, ["**"])).toContain("not inside");
    expect(partScopeRefusal(parent, ["../../etc/**"])).toContain("'..'");
    expect(partScopeRefusal(parent, ["a/{x,..}/b"])).toContain("'..'");
    expect(partScopeRefusal(parent, ["/abs/**"])).toContain("absolute");
    expect(partScopeRefusal(parent, ["b/**"])).toContain("not inside");
    expect(partScopeRefusal(parent, ["ab/**"])).toContain("not inside");
    expect(partScopeRefusal(parent, ["lib/x.ts.bak"])).toContain("not inside");
    expect(partScopeRefusal([], ["a/**"])).toContain("no scope");
    expect(partScopeRefusal([], [])).toBeNull();
  });

  test(
    "a split whose parts widen the slice's scope is refused and escalates with the reason",
    withRepo(async (_repo, store) => {
      const mission = store.initMission({ slug: "m", goal: "Scope" });
      const cases: [string[], string][] = [
        [["**"], "not inside"],
        [["../../etc/**"], "'..'"],
        [["/abs/**"], "absolute"],
        [["b/**"], "not inside"],
      ];
      for (const [i, [globs, why]] of cases.entries()) {
        const id = `s${i}`;
        store.addSlice({ missionSlug: "m", id, title: id, scopeGlobs: [`${id}/**`] });
        store.claimSlice("m", id);
        const judge = new FakeJudge([{ answer: "split", parts: parts([`${id}/ok/**`], globs) }]);
        const ctx = { store, mission, judge, now: () => 5, newId: () => `j${id}` };
        const write = await resolveFailure(ctx, {
          kind: "fail",
          sliceId: id,
          cause: { kind: "work" },
          reason: "too big",
        });
        expect(store.transaction(write)).toMatchObject({ ok: true, next: "escalate", judge: "split" });
        const s = store.getSlice("m", id);
        expect(s?.status).toBe("blocked");
        expect(s?.lastError).toContain("split refused: Part glob");
        expect(s?.lastError).toContain(why);
        expect(store.getSlice("m", `${id}.1`)).toBeNull();
      }
      expect(store.failures.escalations("m").map((e) => e.trigger)).toEqual([
        "failure",
        "failure",
        "failure",
        "failure",
      ]);

      store.addSlice({ missionSlug: "m", id: "v", title: "V", scopeGlobs: ["v/**"] });
      store.claimSlice("m", "v");
      const judge = new FakeJudge([{ answer: "split", parts: parts(["v/x/**"], []) }]);
      const ctx = { store, mission, judge, now: () => 5, newId: () => "jv" };
      const write = await resolveFailure(ctx, {
        kind: "fail",
        sliceId: "v",
        cause: { kind: "work" },
        reason: "too big",
      });
      expect(store.transaction(write)).toMatchObject({ ok: true, next: "split", parts: ["v.1", "v.2"] });
      expect(["v.1", "v.2"].map((id) => store.getSlice("m", id)?.scopeGlobs)).toEqual([["v/x/**"], ["v/**"]]);
      expect(judge.asked[0]?.prompt).toContain("must sit inside this scope");
    }),
  );
});

describe("split and failure writes", () => {
  test(
    "a split after a verify failure is one transaction: a throw partway leaves no stray parts",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Atomic split" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const split = store.failures.split.bind(store.failures);
      store.failures.split = (...args: Parameters<typeof split>) => {
        split(...args);
        expect(store.getSlice("m", "a.1")).not.toBeNull();
        throw new Error("crash after the parts were written");
      };
      const judge = new FakeJudge([{ answer: "split", parts: parts([], []) }]);
      await expect(
        runMission(store, "m", { host: new FakeHost(), judge, ...run, verifyCommands: ["false"] }),
      ).rejects.toThrow("crash after the parts were written");
      expect(store.listSlices("m").map((s) => [s.id, s.status])).toEqual([["a", "completed"]]);
    }),
  );

  test(
    "split parts depend on what the slice depended on",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Deps" });
      store.addSlice({ missionSlug: "m", id: "z", title: "Z", scopeGlobs: ["z/**"] });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"], dependsOn: ["z"] });
      store.releaseSlice("m", "a", "test", "in_progress");
      const r = store.transaction(() => store.failures.split("m", "a", parts([], []), "big", 5));
      expect(r).toEqual({ ok: true, value: ["a.1", "a.2"] });
      expect(["a.1", "a.2"].map((id) => store.getSlice("m", id)?.dependsOn)).toEqual([["z"], ["z"]]);
    }),
  );

  test(
    "a split with one part is refused and inserts nothing",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "One" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.claimSlice("m", "a");
      const r = store.transaction(() => store.failures.split("m", "a", parts([]), "big", 5));
      expect(r).toEqual({ ok: false, reason: "A split needs at least two parts" });
      expect(store.listSlices("m").map((s) => [s.id, s.status])).toEqual([["a", "in_progress"]]);
    }),
  );

  test(
    "a split whose part id is taken is refused and inserts nothing",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Collide" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "m", id: "a.2", title: "Planned", scopeGlobs: ["q/**"] });
      store.claimSlice("m", "a");
      const r = store.transaction(() => store.failures.split("m", "a", parts([], []), "big", 5));
      expect(r).toEqual({ ok: false, reason: "Slice a.2 already exists" });
      expect(store.listSlices("m").map((s) => [s.id, s.status])).toEqual([
        ["a", "in_progress"],
        ["a.2", "pending"],
      ]);
    }),
  );

  test(
    "a retry clears the slice's verify receipt",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Receipt" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.claimSlice("m", "a");
      store.recordVerifyReceipt("m", "a", { ...receipt(["a/x.ts"]), passed: false });
      expect(store.getSlice("m", "a")?.verifyReceipt).not.toBeNull();
      expect(store.transaction(() => store.failures.retry("m", "a", "verify failed", 5))).toMatchObject({
        ok: true,
      });
      expect(store.getSlice("m", "a")?.verifyReceipt).toBeNull();
    }),
  );

  test(
    "a failure on a slice that is no longer active asks no judge and writes nothing",
    withRepo(async (_repo, store) => {
      const mission = store.initMission({ slug: "m", goal: "Stale" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const judge = new FakeJudge([{ answer: "retry" }]);
      const ctx = { store, mission, judge, now: () => 5, newId: () => "j" };
      const write = await resolveFailure(ctx, {
        kind: "fail",
        sliceId: "a",
        cause: { kind: "work" },
        reason: "late",
      });
      expect(write()).toEqual({ ok: false, reason: "Slice a is pending, not in progress or completed" });
      expect(judge.asked.length).toBe(0);
      expect(store.failures.judgeRuns("m")).toEqual([]);
      expect(store.getSlice("m", "a")?.retryCount).toBe(0);
    }),
  );

  test(
    "escalating an integrated slice is refused and it stays integrated",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Merged" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      await runMission(store, "m", { host: new FakeHost(), ...run });
      const e = {
        trigger: "merge" as const,
        reason: "late",
        cause: null,
        judge: null,
        status: "blocked" as const,
      };
      expect(store.failures.escalate("m", "a", e, 5)).toEqual({
        ok: false,
        reason: "Slice a is already integrated",
      });
      expect(store.getSlice("m", "a")?.status).toBe("integrated");
      expect(store.failures.escalations("m")).toEqual([]);
    }),
  );

  test("a builder that reports blocked escalates as worker-blocked without the judge", () => {
    const done = worker("wb", "b", "builder", null, {
      endedAt: 5,
      outcome: "blocked",
      summary: "need a key",
    });
    const effects = decide({
      mission: missionFixture("p"),
      slices: [slice("b", "in_progress")],
      workers: [],
      settled: [done],
      observations: [],
      now: 10,
    });
    expect(effects).toEqual([
      {
        kind: "escalate",
        sliceId: "b",
        workerId: "wb",
        trigger: "worker-blocked",
        reason: "Builder blocked: need a key",
      },
    ]);
  });
});
