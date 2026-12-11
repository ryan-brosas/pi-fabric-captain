import { describe, expect, test } from "bun:test";
import { runStep, type StepOptions } from "../src/captain/step/runner.js";
import type { TokenSource } from "../src/captain/step/tokens.js";
import type { Observation, WorkerHost, WorkerStartRequest } from "../src/captain/step/types.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { WorkerRecord } from "../src/captain/types.js";
import { fast, kinds, withRepo } from "./step-fixtures.js";

/** Workers that run `lifeMs` on a fake clock, then settle failed; each stop takes `stopMs`. */
class ClockHost implements WorkerHost {
  readonly started: string[] = [];
  private readonly runs = new Map<string, number>();
  constructor(
    private readonly clock: { t: number },
    private readonly lifeMs: number,
    private readonly stopMs = 0,
  ) {}
  async start(req: WorkerStartRequest): Promise<{ terminal: string }> {
    this.runs.set(req.labels.worker, this.clock.t + this.lifeMs);
    this.started.push(req.labels.worker);
    return { terminal: `t:${req.labels.worker}` };
  }
  async observe(workers: readonly WorkerRecord[]): Promise<Observation[]> {
    return workers.map((w): Observation => {
      const end = this.runs.get(w.id);
      if (end !== undefined && this.clock.t < end) return { workerId: w.id, state: "running" };
      return { workerId: w.id, state: "settled", outcome: "failed", verdict: null, summary: "done" };
    });
  }
  async stop(): Promise<void> {
    this.clock.t += this.stopMs;
  }
}

const seconds = (store: CaptainStore) => store.getMission("m")?.spend.workerSeconds;
const meters = (r: { applied: { effect: { kind: string } }[] }) =>
  r.applied.filter((a) => a.effect.kind === "meter").length;

describe("Captain caps metering, settled workers' seconds (Codex on PR #6)", () => {
  test(
    "a stop at cap plus grace that takes 90 s is charged in full by the next step, and only once",
    withRepo(async (_repo, store) => {
      const clock = { t: 1_000_000 };
      store.initMission({ slug: "m", goal: "m", caps: { minutes: 1 } });
      store.addSlice({ missionSlug: "m", id: "s0", title: "S0", scopeGlobs: ["s0/**"] });
      const host = new ClockHost(clock, 60 * 60_000, 90_000);
      const opts: StepOptions = { host, ...fast, now: () => clock.t };
      await runStep(store, "m", opts);
      clock.t += 70_000;
      const stopping = await runStep(store, "m", opts);
      expect(kinds(stopping)).toContain("stopWorker");
      expect(seconds(store)).toBe(70);
      const worker = store.getWorker(host.started[0] ?? "");
      expect(worker?.endedAt).toBe(1_000_000 + 160_000);
      clock.t += 30_000;
      const next = await runStep(store, "m", opts);
      expect(meters(next)).toBe(1);
      expect(seconds(store)).toBe(160);
      clock.t += 30_000;
      const third = await runStep(store, "m", opts);
      expect(meters(third)).toBe(0);
      expect(seconds(store)).toBe(160);
      expect(store.meter.secondsOwed("m")).toEqual([]);
    }),
  );

  test(
    "a throw between settling a worker and metering it: the next step charges the rest once, a third nothing",
    withRepo(async (_repo, store) => {
      const clock = { t: 1_000_000 };
      store.initMission({ slug: "m", goal: "m" });
      store.addSlice({ missionSlug: "m", id: "s0", title: "S0", scopeGlobs: ["s0/**"] });
      const host = new ClockHost(clock, 5 * 60_000);
      const source: TokenSource = { name: "ledger", read: async (ws) => new Map(ws.map((w) => [w.id, 10])) };
      const opts: StepOptions = { host, ...fast, now: () => clock.t, tokenSources: [source] };
      await runStep(store, "m", opts);
      clock.t += 60_000;
      await runStep(store, "m", opts);
      expect(seconds(store)).toBe(60);
      // A failed builder now goes through `fail`, which escalates with no judge (4.2a): crash in that write,
      // where the block's releaseSlice crashed before.
      const escalate = store.failures.escalate.bind(store.failures);
      let crash = true;
      store.failures.escalate = (...args: Parameters<CaptainStore["failures"]["escalate"]>) => {
        if (crash) {
          crash = false;
          throw new Error("crash after settle");
        }
        return escalate(...args);
      };
      clock.t += 270_000;
      await expect(runStep(store, "m", opts)).rejects.toThrow("crash after settle");
      const id = host.started[0] ?? "";
      expect(store.getWorker(id)?.endedAt).toBe(1_000_000 + 330_000);
      expect(seconds(store)).toBe(60);
      clock.t += 100_000;
      const next = await runStep(store, "m", opts);
      expect(kinds(next)).toContain("fail");
      expect(store.getSlice("m", "s0")?.status).toBe("blocked");
      expect(meters(next)).toBe(1);
      expect(seconds(store)).toBe(330);
      expect(store.meter.charged("m")[id]).toEqual({ seconds: 330, tokens: 10 });
      clock.t += 100_000;
      const third = await runStep(store, "m", opts);
      expect(meters(third)).toBe(0);
      expect(seconds(store)).toBe(330);
      expect(store.getMission("m")?.spend.tokens).toBe(10);
    }),
  );
});
