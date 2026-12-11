import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as slotsLaw from "../laws/slots.laws.ts";
import { defaultSlotsPath, SlotPool } from "../src/captain/slots.js";
import { runMission } from "../src/captain/step/drive.js";
import { resolveFailure } from "../src/captain/step/failure.js";
import { runStep } from "../src/captain/step/runner.js";
import { CaptainStore } from "../src/captain/store.js";
import { FakeHost, FakeJudge, fast, initGitRepo, withRepo } from "./step-fixtures.js";

const H1 = { repoRoot: "/r1", missionSlug: "m" };
const H2 = { repoRoot: "/r2", missionSlug: "m" };

function tmpPool(): { file: string; done: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-slots-"));
  return {
    file: path.join(dir, "state", "slots.sqlite"),
    done: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function withPool(fn: (file: string) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const p = tmpPool();
    try {
      await fn(p.file);
    } finally {
      p.done();
    }
  };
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

describe("slot pool (4.3b)", () => {
  test("the default path is XDG_STATE_HOME, else ~/.local/state", () => {
    expect(defaultSlotsPath({ XDG_STATE_HOME: "/s" }, "/h")).toBe("/s/pi-fabric-captain/slots.sqlite");
    expect(defaultSlotsPath({}, "/h")).toBe("/h/.local/state/pi-fabric-captain/slots.sqlite");
  });

  test(
    "two services on one file share the cap; a release frees a slot; taking a held lease again beats it",
    withPool((file) => {
      const a = new SlotPool({ path: file, cap: 2 });
      const b = new SlotPool({ path: file, cap: 2 });
      try {
        expect(a.take("w1", H1, "worker", 0).ok).toBe(true);
        expect(b.take("w2", H2, "judge", 0).ok).toBe(true);
        expect(a.take("w3", H1, "worker", 0)).toEqual({ ok: false, why: "full", live: 2, cap: 2 });
        expect(a.take("w1", H1, "worker", 5).ok).toBe(true);
        b.release("w2", H2);
        expect(a.take("w3", H1, "worker", 5).ok).toBe(true);
        expect(b.ids()).toEqual(["w1", "w3"]);
      } finally {
        a.close();
        b.close();
      }
    }),
  );

  test(
    "an expired lease is reclaimed: a crashed holder's slot is free once its heartbeat is ttl old",
    withPool((file) => {
      const crashed = new SlotPool({ path: file, cap: 1, ttlMs: 1000 });
      crashed.take("dead", H2, "worker", 0);
      crashed.close();
      const pool = new SlotPool({ path: file, cap: 1, ttlMs: 1000 });
      try {
        expect(pool.take("w", H1, "worker", 999).ok).toBe(false);
        expect(pool.live(999)).toBe(1);
        expect(pool.live(1000)).toBe(0);
        expect(pool.take("w", H1, "worker", 1000).ok).toBe(true);
        expect(pool.ids()).toEqual(["w"]);
      } finally {
        pool.close();
      }
    }),
  );

  test(
    "sync beats live leases, frees the holder's orphan workers (not its judges), and re-leases a reclaimed live worker only with room",
    withPool((file) => {
      const pool = new SlotPool({ path: file, cap: 2, ttlMs: 1000 });
      try {
        pool.take("live", H1, "worker", 0);
        pool.take("orphan", H1, "worker", 0);
        expect(pool.sync(H1, ["live"], 900)).toEqual({ lost: [], busy: false });
        expect(pool.ids()).toEqual(["live"]);
        // A judge lease in flight survives the sync: only its own finally (or the TTL) frees it.
        pool.take("judge", H1, "judge", 900);
        expect(pool.sync(H1, ["live"], 900)).toEqual({ lost: [], busy: false });
        expect(pool.ids()).toEqual(["live", "judge"]);
        pool.release("judge", H1);
        // Beaten at 900, so still alive at 1800.
        expect(pool.live(1800)).toBe(1);
        // At 1900 it expired; another holder takes both slots before this one beats again.
        expect(pool.take("x", H2, "worker", 1900).ok).toBe(true);
        expect(pool.take("y", H2, "worker", 1900).ok).toBe(true);
        expect(pool.sync(H1, ["live"], 1900)).toEqual({ lost: ["live"], busy: false });
        pool.release("x", H2);
        expect(pool.sync(H1, ["live"], 1950)).toEqual({ lost: [], busy: false });
        expect(pool.ids().sort()).toEqual(["live", "y"]);
      } finally {
        pool.close();
      }
    }),
  );

  const ttl = 1000;
  const now = 5000;
  /** The real `SlotPool` as a reference for the law rule: `live` leases, then a `give` and a `take`. */
  const poolReference = {
    init: () => ({ live: 0 }),
    step: (
      { cap }: { cap: unknown },
      st: { live: unknown },
      { take, give }: { take: unknown; give: unknown },
    ) => {
      const pool = new SlotPool({ path: ":memory:", cap: Number(cap), ttlMs: ttl });
      try {
        for (let i = 0; i < Number(st.live); i += 1) {
          // A `give` is the oldest lease's heartbeat stopping: it is reclaimed at `now`.
          const beat = give && i === 0 ? now - ttl : now;
          pool.take(`l${i}`, H2, "worker", beat);
        }
        if (take) pool.take("new", H1, "worker", now);
        return { live: pool.live(now) };
      } finally {
        pool.close();
      }
    },
  };

  test("conformance: SlotPool steps like laws/slots.laws.ts `real` (give = a lease whose heartbeat stopped)", () => {
    const agreement = slotsLaw.real.compare(poolReference, { trials: 300, depth: 6, bound: 6 });
    expect(agreement.failure).toBeUndefined();
    expect(agreement.checked).toBeGreaterThan(0);
  });

  test("conformance can fail: the same SlotPool disagrees with the law file's unchecked mutant", () => {
    const agreement = slotsLaw.mutant.compare(poolReference, { trials: 300, depth: 6, bound: 6 });
    expect(agreement.failure).toBeDefined();
  });
});

interface Repo {
  repo: string;
  store: CaptainStore;
  host: FakeHost;
  pool: SlotPool;
}

function openRepo(file: string, cap: number, slices: number): Repo {
  const repo = initGitRepo();
  const store = new CaptainStore(repo);
  store.initMission({ slug: "m", goal: "slots" });
  for (let i = 0; i < slices; i += 1) {
    store.addSlice({ missionSlug: "m", id: `s${i}`, title: `S${i}`, scopeGlobs: [`s${i}/**`] });
  }
  return { repo, store, host: new FakeHost(), pool: new SlotPool({ path: file, cap }) };
}

function closeRepo(r: Repo): void {
  r.store.close();
  r.pool.close();
  fs.rmSync(r.repo, { recursive: true, force: true });
}

const merged = (r: Repo) => r.store.listSlices("m").every((s) => s.status === "integrated");

describe("slot pool in the step (4.3b)", () => {
  for (const seed of [1, 2, 3]) {
    test(
      `seed ${seed}: two missions in two repos sharing one pool never run more workers than slots`,
      withPool(async (file) => {
        const cap = 2;
        const repos = [openRepo(file, cap, 3), openRepo(file, cap, 3)];
        const rand = rng(seed);
        let t = 0;
        let waits = 0;
        let peak = 0;
        try {
          for (let i = 0; i < 200 && !repos.every(merged); i += 1) {
            const r = repos[Math.floor(rand() * repos.length)] as Repo;
            t += Math.floor(rand() * 3000);
            const step = await runStep(r.store, "m", { ...fast, host: r.host, slots: r.pool, now: () => t });
            waits += step.slotWaits;
            const live = repos.flatMap((x) => x.store.listUnsettledWorkers("m"));
            peak = Math.max(peak, live.length);
            expect(live.length).toBeLessThanOrEqual(cap);
            expect(r.pool.live(t)).toBeLessThanOrEqual(cap);
            // Every unsettled worker holds a lease: none started without one.
            const leased = new Set(r.pool.ids());
            for (const w of live) expect(leased.has(w.id)).toBe(true);
            // And no lease outlives its worker: a settled worker frees its slot in the step that settles it.
            const ids = new Set(live.map((w) => w.id));
            expect([...leased].filter((id) => !ids.has(id))).toEqual([]);
          }
          expect(repos.every(merged)).toBe(true);
          expect(peak).toBe(cap);
          expect(waits).toBeGreaterThan(0);
          expect(repos[0]?.pool.ids()).toEqual([]);
        } finally {
          for (const r of repos) closeRepo(r);
        }
      }),
    );
  }

  test(
    "a start with no free slot waits, records no worker, and its waiting time is not charged",
    withPool(async (file) => {
      const r = openRepo(file, 1, 1);
      const blocker = new SlotPool({ path: file, cap: 1 });
      try {
        blocker.take("other-repo-worker", H2, "worker", 0);
        let t = 1000;
        const opts = { ...fast, host: r.host, slots: r.pool, now: () => t };
        const first = await runStep(r.store, "m", opts);
        expect(first.slotWaits).toBe(1);
        const wait = first.applied.find((a) => a.effect.kind === "startWorker");
        expect(wait?.result).toMatchObject({ ok: false, waiting: "slot" });
        expect(r.host.started).toEqual([]);
        expect(r.store.listUnsettledWorkers("m")).toEqual([]);
        expect(r.store.getSlice("m", "s0")?.status).toBe("in_progress");
        // Ten minutes waiting, then the other repo's worker settles.
        t += 600_000;
        expect((await runStep(r.store, "m", opts)).slotWaits).toBe(1);
        blocker.release("other-repo-worker", H2);
        const runWaits: number[] = [];
        const results = await runMission(r.store, "m", {
          ...opts,
          wait: async (ms) => {
            runWaits.push(ms);
            t += 1000;
          },
          onStep: () => {
            t += 1000;
          },
        });
        expect(results.at(-1)?.slotWaits).toBe(0);
        expect(merged(r)).toBe(true);
        const started = r.host.started.length;
        expect(started).toBeGreaterThan(0);
        // Only time after each lease counts: a few steps of 1 s, not the ten minutes spent waiting.
        expect(r.store.getMission("m")?.spend.workerSeconds).toBeLessThan(60);
        expect(r.pool.ids()).toEqual([]);
      } finally {
        blocker.close();
        closeRepo(r);
      }
    }),
  );

  test(
    "runMission keeps stepping while a start waits for a slot instead of ending the run",
    withPool(async (file) => {
      const r = openRepo(file, 1, 1);
      const blocker = new SlotPool({ path: file, cap: 1 });
      try {
        blocker.take("held", H2, "worker", 0);
        let waits = 0;
        const results = await runMission(r.store, "m", {
          ...fast,
          host: r.host,
          slots: r.pool,
          now: () => 1000 + waits,
          wait: async () => {
            waits += 1;
            if (waits === 3) blocker.release("held", H2);
          },
        });
        expect(waits).toBeGreaterThanOrEqual(3);
        expect(results.some((x) => x.slotWaits > 0)).toBe(true);
        expect(merged(r)).toBe(true);
      } finally {
        blocker.close();
        closeRepo(r);
      }
    }),
  );

  test(
    "a stopped worker frees its slot",
    withPool(async (file) => {
      const r = openRepo(file, 2, 1);
      try {
        r.host.started.length = 0;
        const hang = new FakeHost({ s0: { hang: true } });
        let t = 0;
        const opts = { ...fast, host: hang, slots: r.pool, now: () => t };
        await runStep(r.store, "m", opts);
        const [w] = r.store.listUnsettledWorkers("m");
        expect(w && r.pool.ids()).toEqual([w?.id as string]);
        // The slice is blocked by hand: its builder is stopped at the next step and frees its slot.
        r.store.releaseSlice("m", "s0", "by hand", "blocked");
        t += 1000;
        const step = await runStep(r.store, "m", opts);
        expect(step.applied.map((a) => a.effect.kind)).toContain("stopWorker");
        expect(r.pool.ids()).toEqual([]);
      } finally {
        closeRepo(r);
      }
    }),
  );

  test(
    "a judge waits for a slot: the failure stays unresolved and no judge runs; with a slot it runs and frees it",
    withRepo(async (_repo, store) => {
      const p = tmpPool();
      const pool = new SlotPool({ path: p.file, cap: 1 });
      try {
        const mission = store.initMission({ slug: "m", goal: "judge" });
        store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
        store.claimSlice("m", "a");
        const judge = new FakeJudge([{ answer: "retry" }]);
        let n = 0;
        const newId = () => {
          n += 1;
          return `j${n}`;
        };
        const ctx = { store, mission, judge, now: () => 5, newId, slots: pool };
        const fail = {
          kind: "fail" as const,
          sliceId: "a",
          cause: { kind: "work" as const },
          reason: "broke",
        };
        pool.take("busy", H2, "worker", 5);
        const waiting = (await resolveFailure(ctx, fail))();
        expect(waiting).toMatchObject({ ok: false, waiting: "slot" });
        expect(judge.asked).toEqual([]);
        expect(store.getSlice("m", "a")?.status).toBe("in_progress");
        expect(store.getSlice("m", "a")?.retryCount).toBe(0);
        pool.release("busy", H2);
        const done = (await resolveFailure(ctx, fail))();
        expect(done).toMatchObject({ ok: true, next: "retry" });
        expect(judge.asked.length).toBe(1);
        expect(pool.ids()).toEqual([]);
      } finally {
        pool.close();
        p.done();
      }
    }),
  );
});
