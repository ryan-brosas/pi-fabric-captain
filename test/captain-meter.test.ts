import { describe, expect, test } from "bun:test";
import { graceFor } from "../src/captain/kernel.js";
import { decide } from "../src/captain/step/decide.js";
import { runMission } from "../src/captain/step/drive.js";
import { runStep } from "../src/captain/step/runner.js";
import { readTokens, TOKEN_ERROR_MAX, type TokenSource } from "../src/captain/step/tokens.js";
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
    const id = terminal.slice(2);
    this.stopped.add(id);
    const run = this.runs.get(id);
    if (run) run.life = Math.min(run.life, this.clock() - run.start);
  }
  /** When the worker ends: its planned end, or when it was stopped. A stopped worker spends nothing more. */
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

  test("S2 fix2: the 5th failed read of a settled worker pauses with no start in the same step; the 4th does not", () => {
    const ended = worker("wz", "z", "builder", null, { startedAt: 0, endedAt: 1 });
    const base = { now: 0, pending: [ended], tokenErrors: [{ source: "ledger" }] };
    const fifth = decide(snap(capped({ tokens: 1_000_000 }), { ...base, tokenFailures: { wz: 4 } }));
    expect(fifth.map((e) => e.kind)).toEqual(["meter", "meter", "pause"]);
    expect(fifth[0]).toMatchObject({ kind: "meter", workerId: "wa", failedReads: 1 });
    expect(fifth[2]).toEqual({
      kind: "pause",
      cause: "caps",
      reason: "token source ledger failed 5 times for worker wz; caps can't be enforced",
    });
    const fourth = decide(snap(capped({ tokens: 1_000_000 }), { ...base, tokenFailures: { wz: 3 } }));
    expect(fourth.map((e) => e.kind)).toEqual(["meter", "meter"]);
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

  test("N1: a paused mission over its caps gets no new pause effect and starts nothing", () => {
    const s = snap(
      { ...capped({ tokens: 1_000 }, { tokens: 990 }), status: "paused" },
      { usage: { wa: 50 } },
    );
    expect(decide(s).map((e) => e.kind)).toEqual(["meter"]);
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
      expect(store.meter.charge("m", "w", { seconds: 30, tokens: 7 }, 1)).toEqual({ seconds: 30, tokens: 7 });
      expect(store.meter.charge("m", "w", { seconds: 30, tokens: 7 }, 2)).toEqual({ seconds: 0, tokens: 0 });
      expect(store.meter.charge("m", "w", { seconds: 20, tokens: 9 }, 3)).toEqual({ seconds: 0, tokens: 2 });
      expect(store.getMission("m")?.spend).toEqual({ tokens: 9, workerSeconds: 30, dollarCents: 0 });
      expect(store.meter.charged("m")).toEqual({ w: { seconds: 30, tokens: 9 } });
    }),
  );

  test(
    "N2: a charge and its spend roll back together when adding the spend fails",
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
      store.meter.charge("m", "w", { seconds: 10, tokens: 5 }, 1);
      const real = store.addSpend.bind(store);
      Object.assign(store, {
        addSpend: (slug: string, spend: Parameters<CaptainStore["addSpend"]>[1]) => {
          real(slug, spend);
          throw new Error("disk full");
        },
      });
      expect(() => store.meter.charge("m", "w", { seconds: 40, tokens: 9 }, 2)).toThrow("disk full");
      expect(store.meter.charged("m")).toEqual({ w: { seconds: 10, tokens: 5 } });
      expect(store.getMission("m")?.spend).toEqual({ tokens: 5, workerSeconds: 10, dollarCents: 0 });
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
    "S1: a settled worker's tokens are charged by a later read when the source fails the step it settles",
    withRepo(async (_repo, store) => {
      let t = 1_000_000;
      store.initMission({ slug: "m", goal: "m" });
      addSlices(store, "m", 1);
      const host = new ClockHost(
        () => t,
        () => 30_000,
      );
      let fail = false;
      let total = 100;
      const reads: string[][] = [];
      const source: TokenSource = {
        name: "ledger",
        async read(ws) {
          reads.push(ws.map((w) => w.id));
          if (fail) throw new Error("ledger down");
          return new Map(ws.map((w) => [w.id, total]));
        },
      };
      const opts = { host, ...fast, now: () => t, tokenSources: [source] };
      await runStep(store, "m", opts);
      const id = host.started[0]?.id ?? "";
      t += 10_000;
      await runStep(store, "m", opts);
      expect(store.getMission("m")?.spend.tokens).toBe(100);
      fail = true;
      total = 500;
      t += 35_000;
      const settling = await runStep(store, "m", opts);
      expect(settling.tokenErrors).toEqual([{ source: "ledger", error: "ledger down" }]);
      expect(store.listUnsettledWorkers("m")).toEqual([]);
      expect(store.meter.tokensPending("m").map((w) => w.id)).toEqual([id]);
      fail = false;
      t += 1_000;
      reads.length = 0;
      await runStep(store, "m", opts);
      expect(reads).toEqual([[id]]);
      expect(store.getMission("m")?.spend.tokens).toBe(500);
      expect(store.meter.tokensPending("m")).toEqual([]);
      t += 1_000;
      reads.length = 0;
      await runStep(store, "m", opts);
      expect(reads).toEqual([]);
    }),
  );

  test(
    "S1 fix2: two failed reads in a row after a worker settles leave its tokens pending; the next good read charges them",
    withRepo(async (_repo, store) => {
      let t = 1_000_000;
      store.initMission({ slug: "m", goal: "m" });
      addSlices(store, "m", 1);
      const host = new ClockHost(
        () => t,
        () => 30_000,
      );
      let fail = false;
      const source: TokenSource = {
        name: "ledger",
        async read(ws) {
          if (fail) throw new Error("ledger down");
          return new Map(ws.map((w) => [w.id, 500]));
        },
      };
      const opts = { host, ...fast, now: () => t, tokenSources: [source] };
      await runStep(store, "m", opts);
      const id = host.started[0]?.id ?? "";
      fail = true;
      t += 40_000;
      await runStep(store, "m", opts); // the worker settles; its read fails
      t += 1_000;
      await runStep(store, "m", opts); // the pending re-read fails too
      expect(store.meter.tokensPending("m").map((w) => w.id)).toEqual([id]);
      expect(store.getMission("m")?.spend.tokens).toBe(0);
      fail = false;
      t += 1_000;
      await runStep(store, "m", opts);
      expect(store.getMission("m")?.spend.tokens).toBe(500);
      expect(store.meter.tokensPending("m")).toEqual([]);
    }),
  );

  test(
    "security S2: a token read that hangs times out, counts as failed, and its tokens are charged later",
    withRepo(async (_repo, store) => {
      let t = 1_000_000;
      store.initMission({ slug: "m", goal: "m" });
      addSlices(store, "m", 1);
      const host = new ClockHost(
        () => t,
        () => 3_600_000,
      );
      let hang = true;
      const source: TokenSource = {
        name: "slow",
        read(ws, signal) {
          // A hung read that honors its signal, as `TokenSource` requires.
          if (hang)
            return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
          return Promise.resolve(new Map(ws.map((w) => [w.id, 300])));
        },
      };
      const opts = { host, ...fast, now: () => t, tokenSources: [source], tokenReadTimeoutMs: 20 };
      await runStep(store, "m", opts);
      t += 1_000;
      const hung = await runStep(store, "m", opts);
      expect(hung.tokenErrors).toEqual([{ source: "slow", error: "read timed out after 20 ms" }]);
      expect(store.getMission("m")?.spend.workerSeconds).toBe(1);
      expect(store.getMission("m")?.spend.tokens).toBe(0);
      hang = false;
      t += 1_000;
      await runStep(store, "m", opts);
      expect(store.getMission("m")?.spend.tokens).toBe(300);
    }),
  );

  test("S3 fix2: a timed-out token read has its AbortSignal aborted", async () => {
    const seen: unknown[] = [];
    const source: TokenSource = {
      name: "cli",
      read(_ws, signal) {
        signal.addEventListener("abort", () => seen.push((signal.reason as Error).message));
        return new Promise(() => {});
      },
    };
    const { errors } = await readTokens([source], [worker("wa", "a", "builder", null)], 20);
    expect(errors).toEqual([{ source: "cli", error: "read timed out after 20 ms" }]);
    expect(seen).toEqual(["read timed out after 20 ms"]);
  });

  test("S3 fix2: a source that hangs and ignores its signal holds at most one read; later steps skip it", async () => {
    let calls = 0;
    let finish: (m: ReadonlyMap<string, number>) => void = () => {};
    const source: TokenSource = {
      name: "stuck",
      read() {
        calls += 1;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    };
    const ws = [worker("wa", "a", "builder", null)];
    const timedOut = [{ source: "stuck", error: "read timed out after 20 ms" }];
    expect((await readTokens([source], ws, 20)).errors).toEqual(timedOut);
    for (let step = 0; step < 3; step += 1) {
      const r = await readTokens([source], ws, 20);
      expect(r.errors).toEqual([{ source: "stuck", error: "skipped: its previous read is still running" }]);
    }
    expect(calls).toBe(1);
    finish(new Map([["wa", 7]]));
    await new Promise((r) => setTimeout(r, 0));
    expect((await readTokens([source], ws, 20)).errors).toEqual(timedOut);
    expect(calls).toBe(2);
  });

  test(
    "S2 fix2: a token source that always fails pauses the mission after 5 failed reads of a settled worker, starts nothing, and stops reading it until resumed",
    withRepo(async (_repo, store) => {
      let t = 1_000_000;
      store.initMission({ slug: "m", goal: "m", caps: { tokens: 1_000_000 } });
      addSlices(store, "m", 1);
      const host = new ClockHost(
        () => t,
        () => 30_000,
      );
      const reads: string[][] = [];
      const source: TokenSource = {
        name: "ledger",
        async read(ws) {
          reads.push(ws.map((w) => w.id));
          throw new Error("ledger down");
        },
      };
      const opts = { host, ...fast, now: () => t, tokenSources: [source] };
      await runStep(store, "m", opts);
      const id = host.started[0]?.id ?? "";
      t += 40_000;
      const steps = [];
      for (let i = 0; i < 5; i += 1) {
        expect(store.getMission("m")?.status).toBe("active");
        steps.push(await runStep(store, "m", opts)); // the settling read, then 4 re-reads: all fail
        t += 1_000;
      }
      expect(store.getMission("m")?.status).toBe("paused");
      const reason = `token source ledger failed 5 times for worker ${id}; caps can't be enforced`;
      expect(store.meter.lastPause("m")).toMatchObject({ cause: "caps", reason });
      expect(steps.flatMap((s) => kinds(s)).filter((k) => k === "startWorker")).toEqual([]);
      reads.length = 0;
      await runStep(store, "m", opts);
      expect(reads).toEqual([]);
      expect(host.started.map((s) => s.id)).toEqual([id]);
      // Resuming by hand (4.3b's card; no store call yet) reads it once more; another failure pauses again.
      (store as unknown as { db: import("node:sqlite").DatabaseSync }).db
        .prepare("UPDATE missions SET status = 'active' WHERE slug = 'm'")
        .run();
      t += 1_000;
      await runStep(store, "m", opts);
      expect(reads).toEqual([[id]]);
      expect(store.getMission("m")?.status).toBe("paused");
      expect(store.meter.lastPause("m")?.reason).toContain("failed 6 times");
      expect(store.getMission("m")?.spend.tokens).toBe(0);
    }),
  );

  test(
    "S2 fix2: a token source that fails 4 times after a worker settles, then succeeds, charges once and does not pause",
    withRepo(async (_repo, store) => {
      let t = 1_000_000;
      store.initMission({ slug: "m", goal: "m" });
      addSlices(store, "m", 1);
      const host = new ClockHost(
        () => t,
        () => 30_000,
      );
      let failures = 0;
      let down = false;
      const source: TokenSource = {
        name: "ledger",
        async read(ws) {
          if (down && failures < 4) {
            failures += 1;
            throw new Error("ledger down");
          }
          return new Map(ws.map((w) => [w.id, 500]));
        },
      };
      const opts = { host, ...fast, now: () => t, tokenSources: [source] };
      await runStep(store, "m", opts);
      t += 40_000;
      down = true;
      expect((await runStep(store, "m", opts)).tokenErrors).toHaveLength(1);
      for (let i = 0; i < 4; i += 1) {
        t += 1_000;
        await runStep(store, "m", opts);
      }
      expect(failures).toBe(4);
      expect(store.getMission("m")?.spend.tokens).toBe(500);
      expect(store.getMission("m")?.status).toBe("active");
      expect(store.meter.lastPause("m")).toBeNull();
      expect(store.meter.tokensPending("m")).toEqual([]);
    }),
  );

  test("security nit: token error text is cut to TOKEN_ERROR_MAX before it is returned or stored", async () => {
    const long = `/home/secret/${"x".repeat(5_000)}`;
    const source: TokenSource = {
      name: "n".repeat(5_000),
      async read() {
        throw new Error(long);
      },
    };
    const { errors } = await readTokens([source], [worker("wa", "a", "builder", null)]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.error).toBe(long.slice(0, TOKEN_ERROR_MAX));
    expect(errors[0]?.source).toHaveLength(TOKEN_ERROR_MAX);
  });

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
            expect(store.meter.lastPause(slug)?.cause).toBe("caps");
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
