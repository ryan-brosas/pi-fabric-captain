import { describe, expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import type { JudgeHost, JudgeReply, JudgeRequest } from "../src/captain/step/judge.js";
import { PiFabricJudgeHost } from "../src/captain/step/judge.js";
import { runStep, type StepOptions } from "../src/captain/step/runner.js";
import type { TokenSource } from "../src/captain/step/tokens.js";
import type { CaptainStore } from "../src/captain/store.js";
import { type CliDeps, judgeFor } from "../src/cli.js";
import { main as cliMain } from "./cli-harness.js";
import { FakeHost, FakeJudge, fast, kinds, withRepo } from "./step-fixtures.js";

const NO_ENV_FILE = path.join(os.tmpdir(), `captain-judge-meter-no-env-${process.pid}`, "env");

/** A judge that takes `ms` on the step clock and spends `tokens`. */
class TimedJudge implements JudgeHost {
  readonly asked: JudgeRequest[] = [];
  constructor(
    private readonly clock: { t: number },
    private readonly ms: number,
    private readonly reply: Partial<JudgeReply>,
  ) {}
  async ask(req: JudgeRequest): Promise<JudgeReply> {
    this.asked.push(req);
    this.clock.t += this.ms;
    return { answer: "escalate", reason: "", parts: [], tokens: 0, error: null, ...this.reply };
  }
}

/** The spend the mission's workers were charged, from `worker_meter`. */
function workerCharges(store: CaptainStore, slug: string): { seconds: number; tokens: number } {
  const all = Object.values(store.meter.charged(slug));
  return {
    seconds: all.reduce((n, c) => n + c.seconds, 0),
    tokens: all.reduce((n, c) => n + c.tokens, 0),
  };
}

/** Steps until the slice's builder has settled failed and its `fail` effect applied (at most 10 steps). */
async function stepToFailure(store: CaptainStore, opts: StepOptions): Promise<string[]> {
  for (let i = 0; i < 10; i += 1) {
    const r = await runStep(store, "m", opts);
    if (kinds(r).includes("fail")) return kinds(r);
  }
  throw new Error("no fail effect in 10 steps");
}

describe("judge runs count toward the caps (ADR 0004)", () => {
  test(
    "a judge run's whole seconds and tokens are in the mission spend once, and still once after two more steps",
    withRepo(async (_repo, store) => {
      const clock = { t: 1_000_000 };
      store.initMission({ slug: "m", goal: "Judge spend" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const judge = new TimedJudge(clock, 3_900, { answer: "escalate", tokens: 500 });
      const opts: StepOptions = {
        host: new FakeHost({ a: { builder: "failed" } }),
        judge,
        ...fast,
        now: () => clock.t,
      };
      await stepToFailure(store, opts);
      expect(judge.asked.length).toBe(1);
      const [run] = store.failures.judgeRuns("m");
      expect([run?.endedAt - (run?.startedAt ?? 0), run?.tokens]).toEqual([3_900, 500]);
      const expected = () => {
        const w = workerCharges(store, "m");
        return { workerSeconds: w.seconds + 3, tokens: w.tokens + 500 };
      };
      const spendOf = () => {
        const s = store.getMission("m")?.spend;
        return { workerSeconds: s?.workerSeconds, tokens: s?.tokens };
      };
      expect(spendOf()).toEqual(expected());
      const after = spendOf();
      for (let i = 0; i < 2; i += 1) {
        clock.t += 60_000;
        await runStep(store, "m", opts);
      }
      expect(spendOf()).toEqual(after);
      expect(spendOf()).toEqual(expected());
      expect(store.failures.judgeRuns("m").length).toBe(1);
    }),
  );

  test(
    "a crash after the judge run commits charges it once; a crash inside the record leaves neither run nor charge",
    withRepo(async (_repo, store) => {
      const clock = { t: 1_000_000 };
      store.initMission({ slug: "m", goal: "Judge crash" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const judge = new TimedJudge(clock, 2_500, { answer: "escalate", tokens: 40 });
      const opts: StepOptions = {
        host: new FakeHost({ a: { builder: "failed" } }),
        judge,
        ...fast,
        now: () => clock.t,
      };
      await runStep(store, "m", opts);
      await runStep(store, "m", opts);

      // Crash inside the record's transaction: the run and its charge roll back together.
      const addSpend = store.addSpend.bind(store);
      let inRecord = true;
      store.addSpend = (...args: Parameters<CaptainStore["addSpend"]>) => {
        if (inRecord && args[1].tokens === 40) {
          inRecord = false;
          throw new Error("crash inside the judge record");
        }
        return addSpend(...args);
      };
      const before = store.getMission("m")?.spend.tokens;
      await expect(runStep(store, "m", opts)).rejects.toThrow("crash inside the judge record");
      expect(store.failures.judgeRuns("m")).toEqual([]);
      expect(store.getMission("m")?.spend.tokens).toBe(before);

      // Crash after the run committed, before the escalation that acts on it.
      const escalate = store.failures.escalate.bind(store.failures);
      let crash = true;
      store.failures.escalate = (...args: Parameters<CaptainStore["failures"]["escalate"]>) => {
        if (crash) {
          crash = false;
          throw new Error("crash after the judge run");
        }
        return escalate(...args);
      };
      await expect(runStep(store, "m", opts)).rejects.toThrow("crash after the judge run");
      expect(store.failures.judgeRuns("m").length).toBe(1);
      const w1 = workerCharges(store, "m");
      expect(store.getMission("m")?.spend.tokens).toBe(w1.tokens + 40);
      expect(store.getMission("m")?.spend.workerSeconds).toBe(w1.seconds + 2);

      // The next step acts on the unapplied result again: a second, real judge run, charged once too.
      await runStep(store, "m", opts);
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      expect(store.failures.judgeRuns("m").length).toBe(2);
      const w2 = workerCharges(store, "m");
      expect(store.getMission("m")?.spend.tokens).toBe(w2.tokens + 80);
      expect(store.getMission("m")?.spend.workerSeconds).toBe(w2.seconds + 4);
      await runStep(store, "m", opts);
      expect(store.getMission("m")?.spend.tokens).toBe(w2.tokens + 80);
    }),
  );

  test(
    "a judge run that brings spend to the token cap: the next step starts nothing and the mission pauses as for a worker",
    withRepo(async (_repo, store) => {
      const clock = { t: 1_000_000 };
      store.initMission({ slug: "m", goal: "Judge cap", caps: { tokens: 100 } });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const judge = new TimedJudge(clock, 1_000, { answer: "retry", tokens: 100 });
      const host = new FakeHost({ a: { builder: "failed" } });
      const opts: StepOptions = { host, judge, ...fast, now: () => clock.t };
      await stepToFailure(store, opts);
      expect(store.getSlice("m", "a")?.status).toBe("pending");
      expect(store.getMission("m")?.spend.tokens).toBe(100);
      const builders = host.started.length;

      const next = await runStep(store, "m", opts);
      expect(kinds(next)).toContain("pause");
      for (const k of ["claim", "prepare", "startWorker"]) expect(kinds(next)).not.toContain(k);
      expect(host.started.length).toBe(builders);
      expect(store.getMission("m")?.status).toBe("paused");
      expect(store.meter.lastPause("m")?.reason).toBe("Cap reached: tokens 100/100");
    }),
  );
});

describe("a judge starts only through the meter phase's start gate", () => {
  test(
    "at a cap a failure starts no judge, and the slice escalates saying why",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Capped", caps: { tokens: 100 } });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const judge = new FakeJudge([{ answer: "retry" }]);
      const opts: StepOptions = { host: new FakeHost({ a: { builder: "failed" } }), judge, ...fast };
      await runStep(store, "m", opts);
      await runStep(store, "m", opts);
      store.addSpend("m", { tokens: 100 });
      const step = await runStep(store, "m", opts);
      expect(kinds(step)).toContain("fail");
      expect(judge.asked.length).toBe(0);
      expect(store.failures.judgeRuns("m")).toEqual([]);
      const fail = step.applied.find((a) => a.effect.kind === "fail");
      expect(fail?.result).toMatchObject({ ok: true, next: "escalate", judge: "escalate" });
      const a = store.getSlice("m", "a");
      expect(a?.status).toBe("blocked");
      expect(a?.lastError).toBe("Builder failed: a failed (no judge: Cap reached: tokens 100/100)");
      expect(store.failures.escalations("m")).toMatchObject([
        { sliceId: "a", trigger: "failure", judge: "escalate", status: "blocked" },
      ]);
      expect(store.getMission("m")?.status).toBe("paused");
    }),
  );

  test(
    "worker minutes this step's meter phase charges up to the cap start no judge, though the stored spend is below it",
    withRepo(async (_repo, store) => {
      const clock = { t: 1_000_000 };
      store.initMission({ slug: "m", goal: "Minutes", caps: { minutes: 1 } });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const judge = new FakeJudge([{ answer: "retry" }]);
      const host = new FakeHost({ a: { builder: "failed" } });
      const opts: StepOptions = { host, judge, ...fast, now: () => clock.t };
      await runStep(store, "m", opts);
      await runStep(store, "m", opts);
      clock.t += 61_000;
      const step = await runStep(store, "m", opts);
      // The fail effect applies before this step's meter effect: the stored spend is still under the cap.
      const order = kinds(step);
      expect(order.indexOf("fail")).toBeLessThan(order.indexOf("meter"));
      expect(judge.asked.length).toBe(0);
      expect(store.getSlice("m", "a")?.lastError).toBe(
        "Builder failed: a failed (no judge: Cap reached: minutes 1/1)",
      );
    }),
  );

  test(
    "a paused mission starts no judge for a failure, and the slice escalates saying the mission is paused",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Paused" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const judge = new FakeJudge([{ answer: "retry" }]);
      const opts: StepOptions = { host: new FakeHost({ a: { builder: "failed" } }), judge, ...fast };
      await runStep(store, "m", opts);
      await runStep(store, "m", opts);
      expect(store.meter.pause("m", "caps", "paused by hand", Date.now())).toBe(true);
      const step = await runStep(store, "m", opts);
      expect(kinds(step)).toContain("fail");
      expect(judge.asked.length).toBe(0);
      expect(store.getSlice("m", "a")?.lastError).toBe(
        "Builder failed: a failed (no judge: mission m is paused)",
      );
    }),
  );

  test(
    "a judge run earlier in the step that reaches the cap stops the next failure's judge in the same step",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Two failures", caps: { tokens: 100 } });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const judge = new FakeJudge([{ answer: "escalate", tokens: 100 }]);
      const host = new FakeHost({ a: { builder: "failed" }, b: { builder: "failed" } });
      const opts: StepOptions = { host, judge, ...fast };
      await stepToFailure(store, opts);
      expect(judge.asked.length).toBe(1);
      const blocked = store.listSlices("m").map((s) => s.lastError ?? "");
      expect(blocked.filter((e) => e.endsWith("(no judge: Cap reached: tokens 100/100)")).length).toBe(1);
    }),
  );
});

describe("a judge's cap check counts this step's metered spend and earlier judge runs together", () => {
  test(
    "40 s metered this step plus a 30 s judge run reach the 1-minute cap: the second failure starts no judge",
    withRepo(async (_repo, store) => {
      const clock = { t: 1_000_000 };
      store.initMission({ slug: "m", goal: "Both", caps: { minutes: 1 } });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const judge = new TimedJudge(clock, 30_000, { answer: "escalate" });
      const host = new FakeHost({ a: { builder: "failed" }, b: { builder: "failed" } });
      const opts: StepOptions = { host, judge, ...fast, now: () => clock.t };
      await runStep(store, "m", opts);
      await runStep(store, "m", opts);
      // Each builder ran 20 s: 40 s metered this step, under the 60 s cap; neither that nor the first
      // judge's 30 s alone reaches it.
      clock.t += 20_000;
      const step = await runStep(store, "m", opts);
      expect(kinds(step).filter((k) => k === "fail").length).toBe(2);
      expect(judge.asked.length).toBe(1);
      const errors = store.listSlices("m").map((s) => s.lastError ?? "");
      expect(errors.filter((e) => e.endsWith("(no judge: Cap reached: minutes 1/1)")).length).toBe(1);
    }),
  );
});

describe("a judge's cap check adds this step's metered tokens to earlier judge runs", () => {
  test(
    "60 tokens metered this step plus a 50-token judge reach the 100-token cap: the second failure starts no judge",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Tokens", caps: { tokens: 100 } });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      let per = 0;
      const source: TokenSource = { name: "t", read: async (ws) => new Map(ws.map((w) => [w.id, per])) };
      const judge = new FakeJudge([{ answer: "escalate", tokens: 50 }]);
      const host = new FakeHost({ a: { builder: "failed" }, b: { builder: "failed" } });
      const opts: StepOptions = { host, judge, ...fast, tokenSources: [source] };
      await runStep(store, "m", opts);
      await runStep(store, "m", opts);
      // Both builders settle failed in the next step, which reads 30 tokens each: 60, under the cap.
      per = 30;
      const step = await runStep(store, "m", opts);
      expect(kinds(step).filter((k) => k === "fail").length).toBe(2);
      expect(judge.asked.length).toBe(1);
      const errors = store.listSlices("m").map((s) => s.lastError ?? "");
      expect(errors.filter((e) => e.includes("(no judge: Cap reached")).length).toBe(1);
    }),
  );
});

describe("run builds the service's judge", () => {
  test("judgeFor: the default host gets PiFabricJudgeHost; a caller's own host brings its own judge or none", () => {
    const fake = new FakeJudge([]);
    expect(judgeFor({})).toBeInstanceOf(PiFabricJudgeHost);
    expect(judgeFor({ judge: fake })).toBe(fake);
    expect(judgeFor({ host: new FakeHost() })).toBeUndefined();
    expect(judgeFor({ host: new FakeHost(), judge: fake })).toBe(fake);
  });

  test(
    "run hands the caller's judge to the mission: a failed builder is judged and the run is recorded",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "Run judge" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const judge = new FakeJudge([{ answer: "escalate" }]);
      const deps: CliDeps = {
        host: new FakeHost({ a: { builder: "failed" } }),
        judge,
        envFile: NO_ENV_FILE,
        out: () => {},
        wait: async () => {},
      };
      expect(await cliMain(["run", repo, "m"], deps)).toBe(1);
      expect(judge.asked.map((r) => r.sliceId)).toEqual(["a"]);
      expect(store.failures.judgeRuns("m").length).toBe(1);
    }),
  );
});
