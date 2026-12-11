import { describe, expect, test } from "bun:test";
import { graceFor } from "../src/captain/kernel.js";
import { decide } from "../src/captain/step/decide.js";
import { runMission, runStep } from "../src/captain/step/runner.js";
import type { TokenSource } from "../src/captain/step/tokens.js";
import type { Observation, Snapshot, WorkerHost, WorkerStartRequest } from "../src/captain/step/types.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { MissionRecord, WorkerRecord } from "../src/captain/types.js";
import { fast, kinds, missionFixture, slice, withRepo, worker } from "./step-fixtures.js";

function capped(
  caps: Partial<MissionRecord["caps"]>,
  spend: Partial<MissionRecord["spend"]> = {},
): MissionRecord {
  const m = missionFixture("p");
  return {
    ...m,
    caps: { ...m.caps, ...caps },
    spend: { ...m.spend, ...spend },
  };
}

function snap(mission: MissionRecord, extra: Partial<Snapshot> = {}): Snapshot {
  return {
    mission,
    slices: [slice("a", "in_progress", { worktreePath: "/wt/a" }), slice("b", "pending")],
    workers: [worker("wa", "a", "builder", null, { startedAt: 0 })],
    settled: [],
    observations: [{ workerId: "wa", state: "running" }],
    now: 0,
    ...extra,
  };
}

/** Workers that run for a set time on a fake clock, then settle failed. */
class ClockHost implements WorkerHost {
  readonly started: { id: string; at: number }[] = [];
  readonly stopped = new Set<string>();
  private readonly runs = new Map<string, { start: number; life: number }>();
  constructor(
    private readonly clock: () => number,
    private readonly lifeMs: () => number,
  ) {}
  async start(req: WorkerStartRequest): Promise<{ terminal: string }> {
    const id = req.labels.worker;
    this.runs.set(id, { start: this.clock(), life: this.lifeMs() });
    this.started.push({ id, at: this.clock() });
    return { terminal: `t:${id}` };
  }
  async observe(workers: readonly WorkerRecord[]): Promise<Observation[]> {
    return workers.map((w): Observation => {
      const run = this.runs.get(w.id);
      if (run && this.clock() < run.start + run.life) return { workerId: w.id, state: "running" };
      return { workerId: w.id, state: "settled", outcome: "failed", verdict: null, summary: "done" };
    });
  }
  async stop(terminal: string): Promise<void> {
    this.stopped.add(terminal.slice(2));
  }
  endOf(id: string): number {
    const run = this.runs.get(id);
    return run ? run.start + run.life : 0;
  }
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const addSlices = (store: CaptainStore, slug: string, n: number) => {
  for (let i = 0; i < n; i += 1) {
    store.addSlice({ missionSlug: slug, id: `s${i}`, title: `S${i}`, scopeGlobs: [`s${i}/**`] });
  }
};

describe("Captain caps metering (4.3a)", () => {
  test("meter charges each unsettled worker the whole seconds it has run and the tokens its sources read", () => {
    const s = snap(capped({}), {
      workers: [
        worker("wa", "a", "builder", null, { startedAt: 1_000 }),
        worker("wb", "a", "reviewer", "p", { startedAt: 5_000 }),
      ],
      observations: [
        { workerId: "wa", state: "running" },
        { workerId: "wb", state: "settled", outcome: "completed", verdict: "pass", summary: "" },
      ],
      now: 62_999,
      charged: { wa: { seconds: 30, tokens: 10 } },
      usage: { wa: 250 },
    });
    const meters = decide(s).filter((e) => e.kind === "meter");
    expect(meters).toEqual([
      { kind: "meter", sliceId: "a", workerId: "wa", seconds: 61, tokens: 250 },
      { kind: "meter", sliceId: "a", workerId: "wb", seconds: 57, tokens: 0 },
    ]);
  });

  test("meter never charges less than already charged: a source that reads low adds nothing", () => {
    const s = snap(capped({}), {
      now: 10_000,
      charged: { wa: { seconds: 10, tokens: 500 } },
      usage: { wa: 100 },
    });
    expect(decide(s).filter((e) => e.kind === "meter")).toEqual([]);
  });

  test("at a cap no new worker starts, running workers keep going, and the active mission pauses with the cap's reason", () => {
    const s = snap(capped({ tokens: 1_000 }, { tokens: 990 }), { now: 0, usage: { wa: 10 } });
    const effects = decide(s);
    expect(effects.map((e) => e.kind)).toEqual(["meter", "pause"]);
    expect(effects[1]).toEqual({ kind: "pause", cause: "caps", reason: "Cap reached: tokens 1000/1000" });
  });

  test("below every cap the same snapshot claims and starts as before", () => {
    const s = snap(capped({ tokens: 1_000 }, { tokens: 989 }), { now: 0, usage: { wa: 10 } });
    expect(decide(s).map((e) => e.kind)).toEqual(["meter", "claim", "prepare", "startWorker"]);
  });

  test("at cap plus grace every live worker stops (kernel.mustStop), including one found by label", () => {
    const grace = graceFor(60, 10);
    const s = snap(capped({ minutes: 1 }, { workerSeconds: 60 + grace - 5 }), {
      workers: [
        worker("wa", "a", "builder", null, { startedAt: 0 }),
        worker("wr", "a", "reviewer", "p", { startedAt: 0, terminal: null }),
      ],
      observations: [
        { workerId: "wa", state: "running" },
        { workerId: "wr", state: "running", terminal: "t-found" },
      ],
      now: 5_000,
    });
    const stops = decide(s).filter((e) => e.kind === "stopWorker");
    expect(stops).toEqual([
      {
        kind: "stopWorker",
        sliceId: "a",
        workerId: "wa",
        terminal: "t-wa",
        reason: "cap plus grace reached",
      },
      {
        kind: "stopWorker",
        sliceId: "a",
        workerId: "wr",
        terminal: "t-found",
        reason: "cap plus grace reached",
      },
    ]);
    const under = snap(capped({ minutes: 1 }, { workerSeconds: 60 + grace - 6 }), { now: 5_000 });
    expect(decide(under).filter((e) => e.kind === "stopWorker")).toEqual([]);
  });

  test("a paused mission starts no worker, even under its caps, and does not pause again", () => {
    const s = snap({ ...capped({ tokens: 1_000 }), status: "paused" });
    expect(decide(s).map((e) => e.kind)).toEqual([]);
  });

  test(
    "charging the same totals twice adds them to the mission's spend once",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "m" });
      addSlices(store, "m", 1);
      store.addWorker({
        id: "w",
        missionSlug: "m",
        sliceId: "s0",
        role: "builder",
        reportPath: "/r",
        startedAt: 0,
      });
      expect(store.chargeWorker("m", "w", { seconds: 30, tokens: 7 }, 1)).toEqual({ seconds: 30, tokens: 7 });
      expect(store.chargeWorker("m", "w", { seconds: 30, tokens: 7 }, 2)).toEqual({ seconds: 0, tokens: 0 });
      expect(store.chargeWorker("m", "w", { seconds: 20, tokens: 9 }, 3)).toEqual({ seconds: 0, tokens: 2 });
      expect(store.getMission("m")?.spend).toEqual({ tokens: 9, workerSeconds: 30, dollarCents: 0 });
      expect(store.chargedWorkers("m")).toEqual({ w: { seconds: 30, tokens: 9 } });
    }),
  );

  test(
    "waiting is not worker-minutes: a settled worker stops accruing, and a long idle wait adds nothing",
    withRepo(async (_repo, store) => {
      let t = 1_000_000;
      store.initMission({ slug: "m", goal: "m" });
      addSlices(store, "m", 1);
      const host = new ClockHost(
        () => t,
        () => 30_000,
      );
      const opts = { host, ...fast, now: () => t };
      await runStep(store, "m", opts);
      t += 45_000;
      await runStep(store, "m", opts);
      expect(store.getMission("m")?.spend.workerSeconds).toBe(45);
      t += 3_600_000;
      await runStep(store, "m", opts);
      expect(store.getMission("m")?.spend.workerSeconds).toBe(45);
    }),
  );

  test(
    "a token source that throws is skipped for that step, and its running total is charged on the next",
    withRepo(async (_repo, store) => {
      let t = 1_000_000;
      store.initMission({ slug: "m", goal: "m" });
      addSlices(store, "m", 1);
      const host = new ClockHost(
        () => t,
        () => 3_600_000,
      );
      let fail = true;
      const source: TokenSource = {
        name: "ledger",
        async read(ws) {
          if (fail) throw new Error("ledger down");
          return new Map(ws.map((w) => [w.id, 400]));
        },
      };
      const opts = { host, ...fast, now: () => t, tokenSources: [source] };
      await runStep(store, "m", opts);
      t += 1_000;
      const down = await runStep(store, "m", opts);
      expect(down.tokenErrors).toEqual([{ source: "ledger", error: "ledger down" }]);
      expect(store.getMission("m")?.spend.tokens).toBe(0);
      fail = false;
      t += 1_000;
      await runStep(store, "m", opts);
      expect(store.getMission("m")?.spend.tokens).toBe(400);
    }),
  );

  test(
    "a step that only meters is idle: runMission waits between steps instead of spinning",
    withRepo(async (_repo, store) => {
      let t = 1_000_000;
      store.initMission({ slug: "m", goal: "m" });
      addSlices(store, "m", 1);
      const host = new ClockHost(
        () => t,
        () => 10 * 60_000,
      );
      const results = await runMission(store, "m", {
        host,
        ...fast,
        now: () => t,
        wait: async (ms) => {
          t += ms;
        },
      });
      const meterOnly = results.filter((r) => r.applied.length > 0 && kinds(r).every((k) => k === "meter"));
      expect(meterOnly.length).toBeGreaterThan(0);
      expect(meterOnly.every((r) => !r.progressed)).toBe(true);
      expect(store.getMission("m")?.spend.workerSeconds).toBe(600);
    }),
  );

  test(
    "spend never passes cap + grace + one observation across a randomized run",
    withRepo(async (_repo, store) => {
      let hardStops = 0;
      for (let seed = 1; seed <= 24; seed += 1) {
        const r = rng(seed);
        const pick = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
        const slug = `r${seed}`;
        const minutes = pick(2, 40);
        const tokens = pick(2_000, 200_000);
        const gracePercent = pick(0, 25);
        store.initMission({ slug, goal: slug, caps: { minutes, tokens, gracePercent } });
        addSlices(store, slug, pick(1, 10));
        let t = 1_000_000;
        const host = new ClockHost(
          () => t,
          () => pick(5_000, 2 * 3_600_000),
        );
        const rate = new Map<string, number>();
        const source: TokenSource = {
          name: "fake",
          async read(ws) {
            return new Map(
              ws.map((w) => {
                if (!rate.has(w.id)) rate.set(w.id, pick(0, 60));
                const ran = Math.max(0, Math.min(t, host.endOf(w.id)) - w.startedAt);
                return [w.id, Math.floor(((rate.get(w.id) ?? 0) * ran) / 1000)];
              }),
            );
          },
        };
        const opts = { host, ...fast, now: () => t, tokenSources: [source] };
        const secCap = minutes * 60;
        const limit = {
          sec: secCap + graceFor(secCap, gracePercent),
          tok: tokens + graceFor(tokens, gracePercent),
        };
        let prevT = t;
        for (let step = 0; step < 500; step += 1) {
          const before = store.getMission(slug)?.spend ?? { tokens: 0, workerSeconds: 0, dollarCents: 0 };
          const live = store.listUnsettledWorkers(slug);
          const dt = t - prevT;
          const obsSec = live.length * Math.ceil(dt / 1000);
          const obsTok = live.reduce((n, w) => n + Math.ceil(((rate.get(w.id) ?? 60) * dt) / 1000) + 1, 0);
          const res = await runStep(store, slug, opts);
          const after = store.getMission(slug)?.spend ?? before;
          // The law: spend <= cap + grace + one observation; past cap + grace, nothing more is spent.
          if (before.workerSeconds < limit.sec)
            expect(after.workerSeconds).toBeLessThanOrEqual(limit.sec + obsSec);
          else expect(after.workerSeconds).toBe(before.workerSeconds);
          if (before.tokens < limit.tok) expect(after.tokens).toBeLessThanOrEqual(limit.tok + obsTok);
          else expect(after.tokens).toBe(before.tokens);
          // At a cap, no new worker starts, and the mission is paused for the caps.
          const atCap = after.workerSeconds >= secCap || after.tokens >= tokens;
          const starts = res.applied.filter((a) => a.effect.kind === "startWorker" && a.result.ok);
          if (atCap) {
            expect(starts).toEqual([]);
            expect(store.getMission(slug)?.status).toBe("paused");
            expect(store.lastPause(slug)?.cause).toBe("caps");
          }
          if (after.workerSeconds >= limit.sec || after.tokens >= limit.tok) {
            expect(store.listUnsettledWorkers(slug)).toEqual([]);
          }
          hardStops += res.applied.filter((a) => a.effect.kind === "stopWorker").length;
          if (!res.progressed && res.live === 0) break;
          prevT = t;
          t += pick(1_000, 120_000);
        }
      }
      expect(hardStops).toBeGreaterThan(0);
    }),
    120_000,
  );
});
