import { describe, expect, test } from "bun:test";
import { blindPause, mayStartRead, mustStop } from "../src/captain/kernel.js";
import { decide } from "../src/captain/step/decide.js";
import { runMission } from "../src/captain/step/drive.js";
import { meterPhase } from "../src/captain/step/meter.js";
import { runStep, type StepResult } from "../src/captain/step/runner.js";
import { readTokens, type TokenSource } from "../src/captain/step/tokens.js";
import type { Observation, Snapshot, WorkerHost, WorkerStartRequest } from "../src/captain/step/types.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { MissionRecord, WorkerRecord } from "../src/captain/types.js";
import { fast, missionFixture, slice, withRepo, worker } from "./step-fixtures.js";

/** Workers that run `lifeMs` on a fake clock, then settle failed. */
class ClockHost implements WorkerHost {
  readonly started: string[] = [];
  private readonly runs = new Map<string, number>();
  constructor(
    private readonly clock: () => number,
    private readonly lifeMs: number,
  ) {}
  async start(req: WorkerStartRequest): Promise<{ terminal: string }> {
    this.runs.set(req.labels.worker, this.clock() + this.lifeMs);
    this.started.push(req.labels.worker);
    return { terminal: `t:${req.labels.worker}` };
  }
  async observe(workers: readonly WorkerRecord[]): Promise<Observation[]> {
    return workers.map((w): Observation => {
      const end = this.runs.get(w.id);
      if (end !== undefined && this.clock() < end) return { workerId: w.id, state: "running" };
      return { workerId: w.id, state: "settled", outcome: "failed", verdict: null, summary: "done" };
    });
  }
  async stop(): Promise<void> {}
}

function snap(mission: MissionRecord, extra: Partial<Snapshot> = {}): Snapshot {
  return {
    mission,
    slices: [slice("a", "in_progress", { worktreePath: "/wt/a" }), slice("b", "pending")],
    workers: [worker("wa", "a", "builder", null, { startedAt: 0 })],
    settled: [],
    observations: [{ workerId: "wa", state: "running" }],
    now: 3_600_000,
    ...extra,
  };
}

const tokenCapped = (tokens: number | null, status: MissionRecord["status"] = "active"): MissionRecord => {
  const m = missionFixture("p");
  return { ...m, status, caps: { ...m.caps, tokens } };
};

const failing = (name = "ledger"): TokenSource => ({
  name,
  async read() {
    throw new Error("ledger down");
  },
});

/** Runs a mission the way `captain run` does: `runMission` with a wait between idle steps. */
async function run(store: CaptainStore, source: TokenSource, clock: { t: number }, host: ClockHost) {
  const steps: StepResult[] = [];
  await runMission(store, "m", {
    host,
    ...fast,
    now: () => clock.t,
    intervalMs: 60_000,
    wait: async (ms) => {
      clock.t += ms;
    },
    tokenSources: [source],
    onStep: (r) => steps.push(r),
  });
  return steps;
}

describe("Captain caps metering, 4.3a follow-up", () => {
  test("S1 (P2): with a token cap, a failed read while a worker runs starts nothing and says why", () => {
    const s = snap(tokenCapped(1_000), { tokenErrors: [{ source: "ledger", error: "ledger down" }] });
    const kinds = decide(s).map((e) => e.kind);
    expect(kinds).toEqual(["meter"]);
    const gate = meterPhase(s, s.workers);
    expect(gate.canStart).toBe(false);
    expect(gate.startRefusal).toBe(
      "token source ledger failed this step; tokens are unknown, so no worker starts",
    );
    const ok = meterPhase(snap(tokenCapped(1_000), { tokensReadOk: true, usage: { wa: 1 } }), s.workers);
    expect(ok).toMatchObject({ canStart: true, startRefusal: null });
    const uncapped = decide(snap(tokenCapped(null), { tokenErrors: [{ source: "ledger" }] }));
    expect(uncapped.map((e) => e.kind)).toEqual(["meter", "claim", "prepare", "startWorker"]);
  });

  test("S1 (Codex P1): the no-start on an unknown read is kernel.mayStartRead on the real token meter", () => {
    const below = { spent: 10, cap: 1_000, grace: 100 };
    expect(mayStartRead(below, null, null, true)).toBe(false);
    expect(mayStartRead(below, null, null, false)).toBe(true);
    // SF3: with no token cap there is no cap to protect, so an unknown read neither refuses a start nor pauses.
    expect(mayStartRead(null, null, null, true)).toBe(true);
    expect(blindPause(null, true)).toBe(false);
    expect(blindPause(below, true)).toBe(true);
    expect(mustStop(below, null, null)).toBe(false);
    // Same refusal as a read that failed below the cap, and running workers with a terminal keep running.
    const workers = [worker("wa", "a", "builder", null, { startedAt: 0 })];
    const s = snap(tokenCapped(1_000), {
      workers,
      tokenErrors: [{ source: "ledger", error: "ledger down" }],
    });
    const gate = meterPhase(s, s.workers);
    expect(gate).toMatchObject({ canStart: false, live: workers });
    expect(gate.startRefusal).toContain("tokens are unknown, so no worker starts");
    expect(gate.effects.map((e) => e.kind)).toEqual(["meter"]);
  });

  test(
    "S1: a source that stays down while a worker runs pauses the mission after 5 failed steps, before it settles",
    withRepo(async (_repo, store) => {
      const clock = { t: 1_000_000 };
      store.initMission({ slug: "m", goal: "m", caps: { tokens: 1_000 } });
      store.addSlice({ missionSlug: "m", id: "s0", title: "S0", scopeGlobs: ["s0/**"] });
      const host = new ClockHost(() => clock.t, 10 * 60_000);
      const steps = await run(store, failing(), clock, host);
      const id = host.started[0] ?? "";
      expect(host.started).toEqual([id]);
      const pausedAt = steps.find((r) => r.applied.some((a) => a.effect.kind === "pause" && a.result.ok));
      expect(pausedAt?.step).toBe(6);
      expect(pausedAt?.live).toBe(1);
      expect(store.getMission("m")?.status).toBe("paused");
      expect(store.meter.lastPause("m")?.reason).toBe(
        `token source ledger failed 5 times for worker ${id}; caps can't be enforced`,
      );
    }),
  );

  test(
    "S1: a good read resets a running worker's failed reads in a row",
    withRepo(async (_repo, store) => {
      let t = 1_000_000;
      store.initMission({ slug: "m", goal: "m" });
      store.addSlice({ missionSlug: "m", id: "s0", title: "S0", scopeGlobs: ["s0/**"] });
      const host = new ClockHost(() => t, 60 * 60_000);
      let down = false;
      const source: TokenSource = {
        name: "ledger",
        async read(ws) {
          if (down) throw new Error("ledger down");
          return new Map(ws.map((w) => [w.id, 10]));
        },
      };
      const opts = { host, ...fast, now: () => t, tokenSources: [source] };
      await runStep(store, "m", opts);
      for (const d of [true, true, true, true, false, true, true, true, true]) {
        down = d;
        t += 60_000;
        await runStep(store, "m", opts);
      }
      expect(store.meter.tokenFailures("m")).toEqual({ [host.started[0] ?? ""]: 4 });
      expect(store.getMission("m")?.status).toBe("active");
      expect(store.meter.lastPause("m")).toBeNull();
    }),
  );

  test(
    "S2 (P1): runMission with a source that always fails returns only once the 5-failure pause fires",
    withRepo(async (_repo, store) => {
      const clock = { t: 1_000_000 };
      store.initMission({ slug: "m", goal: "m", caps: { tokens: 1_000_000 } });
      store.addSlice({ missionSlug: "m", id: "s0", title: "S0", scopeGlobs: ["s0/**"] });
      const host = new ClockHost(() => clock.t, 30_000);
      const steps = await run(store, failing(), clock, host);
      expect(steps.at(-1)?.live).toBe(0);
      expect(store.getMission("m")?.status).toBe("paused");
      expect(store.meter.lastPause("m")?.reason).toContain("failed 5 times");
      expect(store.meter.tokensPending("m").length).toBeGreaterThan(0);
    }),
  );

  test(
    "S2: runMission with a source that fails twice, then succeeds, waits for the read and charges it",
    withRepo(async (_repo, store) => {
      const clock = { t: 1_000_000 };
      store.initMission({ slug: "m", goal: "m", caps: { tokens: 1_000_000 } });
      store.addSlice({ missionSlug: "m", id: "s0", title: "S0", scopeGlobs: ["s0/**"] });
      const host = new ClockHost(() => clock.t, 30_000);
      let calls = 0;
      let settled = false;
      const source: TokenSource = {
        name: "ledger",
        async read(ws) {
          settled ||= (await host.observe(ws)).some((o) => o.state === "settled");
          if (settled) calls += 1;
          if (settled && calls <= 2) throw new Error("ledger down");
          return new Map(ws.map((w) => [w.id, 500]));
        },
      };
      await run(store, source, clock, host);
      expect(calls).toBeGreaterThanOrEqual(3);
      expect(store.getMission("m")?.status).toBe("active");
      expect(store.meter.lastPause("m")).toBeNull();
      expect(store.meter.tokensPending("m")).toEqual([]);
      expect(store.getMission("m")?.spend.tokens).toBe(500 * host.started.length);
    }),
  );

  test("S3 (P3): one source shared by two missions reads for both; the same mission still skips", async () => {
    let finish: () => void = () => {};
    const src: TokenSource = {
      name: "shared",
      read: () =>
        new Promise((r) => {
          finish = () => r(new Map([["wa", 1]]));
          setTimeout(finish, 30);
        }),
    };
    const ws = [worker("wa", "a", "builder", null)];
    const [a, b] = await Promise.all([
      readTokens([src], ws, 1_000, "m1"),
      readTokens([src], ws, 1_000, "m2"),
    ]);
    expect([a.errors, b.errors]).toEqual([[], []]);
    const [c, d] = await Promise.all([
      readTokens([src], ws, 1_000, "m1"),
      readTokens([src], ws, 1_000, "m1"),
    ]);
    expect(c.errors).toEqual([]);
    expect(d.errors).toEqual([{ source: "shared", error: "skipped: its previous read is still running" }]);
  });

  test("S3: a pause caused by skipped reads says the last read is still running", () => {
    const ended = worker("wz", "z", "builder", null, { startedAt: 0, endedAt: 1 });
    const error = "skipped: its previous read is still running";
    const effects = decide(
      snap(tokenCapped(1_000), {
        pending: [ended],
        tokenErrors: [{ source: "ledger", error }],
        tokenFailures: { wz: 4 },
      }),
    );
    expect(effects.find((e) => e.kind === "pause")).toEqual({
      kind: "pause",
      cause: "caps",
      reason:
        "token source ledger failed 5 times for worker wz (its last read is still running); caps can't be enforced",
    });
  });

  test("SF3: with no token cap, a 5th failed read pauses nothing and blocks no start, running or settled", () => {
    const ended = worker("wz", "z", "builder", null, { startedAt: 0, endedAt: 1 });
    const errors = [{ source: "ledger", error: "ledger down" }];
    for (const s of [
      snap(tokenCapped(null), { pending: [ended], tokenErrors: errors, tokenFailures: { wz: 4 } }),
      snap(tokenCapped(null), { tokenErrors: errors, tokenFailures: { wa: 4 } }),
    ]) {
      const effects = decide(s);
      expect(effects.map((e) => e.kind)).not.toContain("pause");
      expect(effects.map((e) => e.kind).slice(-3)).toEqual(["claim", "prepare", "startWorker"]);
      expect(effects.find((e) => e.kind === "meter" && e.failedReads === 5)).toBeDefined();
      expect(meterPhase(s, s.workers)).toMatchObject({ canStart: true, startRefusal: null });
    }
  });

  test(
    "SF3: with no token cap, runMission on a source that stays down keeps starting, keeps tokens pending, and ends",
    withRepo(async (_repo, store) => {
      const clock = { t: 1_000_000 };
      store.initMission({ slug: "m", goal: "m" });
      for (const id of ["s0", "s1"])
        store.addSlice({ missionSlug: "m", id, title: id, scopeGlobs: [`${id}/**`] });
      const host = new ClockHost(() => clock.t, 10 * 60_000);
      const steps = await run(store, failing(), clock, host);
      expect(host.started).toHaveLength(2);
      expect(steps.at(-1)?.live).toBe(0);
      expect(steps.length).toBeLessThan(60);
      expect(store.getMission("m")?.status).toBe("active");
      expect(store.meter.lastPause("m")).toBeNull();
      expect(
        store.meter
          .tokensPending("m")
          .map((w) => w.id)
          .sort(),
      ).toEqual([...host.started].sort());
      expect(Math.max(...Object.values(store.meter.tokenFailures("m")))).toBeGreaterThanOrEqual(5);
      expect(steps.filter((r) => r.tokenErrors.length > 0).length).toBeGreaterThanOrEqual(5);
    }),
  );

  test(
    "SF1 (probe Q1): a step with no token source keeps the failed-read count: 4 failed, 1 unread, 1 failed pauses",
    withRepo(async (_repo, store) => {
      let t = 1_000_000;
      store.initMission({ slug: "m", goal: "m", caps: { tokens: 1_000_000 } });
      store.addSlice({ missionSlug: "m", id: "s0", title: "S0", scopeGlobs: ["s0/**"] });
      const host = new ClockHost(() => t, 60 * 60_000);
      const withSource = { host, ...fast, now: () => t, tokenSources: [failing()] };
      const noSource = { host, ...fast, now: () => t };
      await runStep(store, "m", noSource);
      const id = host.started[0] ?? "";
      for (let i = 0; i < 4; i += 1) {
        t += 60_000;
        await runStep(store, "m", withSource);
      }
      expect(store.meter.tokenFailures("m")).toEqual({ [id]: 4 });
      t += 60_000;
      await runStep(store, "m", noSource);
      expect(store.meter.tokenFailures("m")).toEqual({ [id]: 4 });
      t += 60_000;
      await runStep(store, "m", withSource);
      expect(store.meter.tokenFailures("m")).toEqual({ [id]: 5 });
      expect(store.getMission("m")?.status).toBe("paused");
      expect(store.meter.lastPause("m")?.reason).toBe(
        `token source ledger failed 5 times for worker ${id}; caps can't be enforced`,
      );
    }),
  );

  test(
    "SF2 (probe Q2): overlapping steps add their failed reads: a slow step that snapshots 0 lands on 4 and gives 5",
    withRepo(async (_repo, store) => {
      let t = 1_000_000;
      store.initMission({ slug: "m", goal: "m" });
      store.addSlice({ missionSlug: "m", id: "s0", title: "S0", scopeGlobs: ["s0/**"] });
      const host = new ClockHost(() => t, 60 * 60_000);
      let release: () => void = () => {};
      let first = true;
      const source: TokenSource = {
        name: "ledger",
        read: () => {
          if (!first) return Promise.reject(new Error("ledger down"));
          first = false;
          return new Promise((_, reject) => {
            release = () => reject(new Error("late fail"));
          });
        },
      };
      const opts = { host, ...fast, now: () => t, tokenSources: [source], tokenReadTimeoutMs: 2_000_000_000 };
      await runStep(store, "m", { host, ...fast, now: () => t });
      const id = host.started[0] ?? "";
      t += 60_000;
      const slow = runStep(store, "m", opts);
      const seconds: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        await new Promise((r) => setTimeout(r, 5));
        t += 60_000;
        await runStep(store, "m", opts);
        seconds.push(store.getMission("m")?.spend.workerSeconds ?? -1);
      }
      expect(store.meter.tokenFailures("m")).toEqual({ [id]: 4 });
      release();
      await slow;
      seconds.push(store.getMission("m")?.spend.workerSeconds ?? -1);
      expect(store.meter.tokenFailures("m")).toEqual({ [id]: 5 });
      expect(seconds).toEqual([120, 180, 240, 300, 300]);
    }),
  );

  test(
    "N1 (G8): a settled worker past the limit keeps its count while paused and charged for owed seconds; resumed, one failure re-pauses",
    withRepo(async (_repo, store) => {
      let t = 1_000_000;
      store.initMission({ slug: "m", goal: "m", caps: { tokens: 1_000_000 } });
      store.addSlice({ missionSlug: "m", id: "s0", title: "S0", scopeGlobs: ["s0/**"] });
      const host = new ClockHost(() => t, 30_000);
      const opts = { host, ...fast, now: () => t, tokenSources: [failing()] };
      await runStep(store, "m", opts);
      const id = host.started[0] ?? "";
      t += 40_000;
      for (let i = 0; i < 5; i += 1) {
        await runStep(store, "m", opts);
        t += 1_000;
      }
      expect(store.getMission("m")?.status).toBe("paused");
      expect(store.meter.tokenFailures("m")).toEqual({ [id]: 5 });
      // Stop time charged later: the worker now owes 120 s, and is unread while the mission is paused.
      const db = (store as unknown as { db: import("node:sqlite").DatabaseSync }).db;
      db.prepare("UPDATE workers SET ended_at = ended_at + 120000 WHERE id = ?").run(id);
      const before = store.getMission("m")?.spend.workerSeconds ?? 0;
      const owed = await runStep(store, "m", opts);
      const meter = owed.applied.find((a) => a.effect.kind === "meter")?.effect;
      expect(meter).toMatchObject({ kind: "meter", workerId: id, failedReads: 5 });
      expect(meter).not.toHaveProperty("tokenRead");
      expect(store.getMission("m")?.spend.workerSeconds).toBe(before + 120);
      expect(store.meter.tokenFailures("m")).toEqual({ [id]: 5 });
      db.prepare("UPDATE missions SET status = 'active' WHERE slug = 'm'").run();
      t += 1_000;
      await runStep(store, "m", opts);
      expect(store.getMission("m")?.status).toBe("paused");
      expect(store.meter.lastPause("m")?.reason).toContain("failed 6 times");
    }),
  );

  test("N1 (P4): a token read timeout outside 1..2^31-1 ms is refused", async () => {
    const src: TokenSource = { name: "s", read: async () => new Map([["wa", 1]]) };
    const ws = [worker("wa", "a", "builder", null)];
    for (const ms of [3_000_000_000, 0, -1, 1.5, Number.NaN]) {
      await expect(readTokens([src], ws, ms)).rejects.toThrow(RangeError);
    }
    expect((await readTokens([src], ws, 2 ** 31 - 1)).errors).toEqual([]);
  });

  test("N2: a fast read's signal is not aborted after the timeout passes", async () => {
    let signal: AbortSignal | undefined;
    const src: TokenSource = {
      name: "fast",
      async read(_ws, s) {
        signal = s;
        return new Map([["wa", 1]]);
      },
    };
    expect((await readTokens([src], [worker("wa", "a", "builder", null)], 20)).errors).toEqual([]);
    await new Promise((r) => setTimeout(r, 60));
    expect(signal?.aborted).toBe(false);
  });

  test("N3: a mission that is not active gets no pause effect from failed reads", () => {
    const ended = worker("wz", "z", "builder", null, { startedAt: 0, endedAt: 1 });
    const s = snap(tokenCapped(1_000, "paused"), {
      pending: [ended],
      tokenErrors: [{ source: "ledger" }],
      tokenFailures: { wz: 9 },
    });
    const effects = decide(s);
    expect(effects.map((e) => e.kind)).toEqual(["meter", "meter"]);
    expect(meterPhase(s, s.workers)).toMatchObject({ canStart: false, startRefusal: null });
  });
});
