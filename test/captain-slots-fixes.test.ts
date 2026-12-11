import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SlotPool } from "../src/captain/slots.js";
import type { JudgeRequest } from "../src/captain/step/judge.js";
import { runMission, runStep } from "../src/captain/step/runner.js";
import { beatLeases, leaseHolder, leaseSlot } from "../src/captain/step/slot.js";
import type { WorkerHost } from "../src/captain/step/types.js";
import { CaptainStore } from "../src/captain/store.js";
import { main as cliMain } from "../src/cli.js";
import { FakeHost, FakeJudge, fast, initGitRepo, kinds } from "./step-fixtures.js";

const H1 = { repoRoot: "/r1", missionSlug: "m" };
const H2 = { repoRoot: "/r2", missionSlug: "m" };

interface Repo {
  repo: string;
  store: CaptainStore;
  file: string;
  close: () => void;
}

/** A repo with mission `m` and one slice per id, and a temp pool file beside it. */
function openRepo(ids: string[]): Repo {
  const repo = initGitRepo();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-slots-fix-"));
  const store = new CaptainStore(repo);
  store.initMission({ slug: "m", goal: "slot fixes" });
  for (const id of ids) store.addSlice({ missionSlug: "m", id, title: id, scopeGlobs: [`${id}/**`] });
  return {
    repo,
    store,
    file: path.join(dir, "slots.sqlite"),
    close: () => {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function events(store: CaptainStore, kind: string): Record<string, unknown>[] {
  const db = new DatabaseSync(store.dbPath);
  try {
    const rows = db.prepare("SELECT payload FROM events WHERE kind = ? ORDER BY seq").all(kind) as {
      payload: string;
    }[];
    return rows.map((r) => JSON.parse(r.payload));
  } finally {
    db.close();
  }
}

/** A heartbeat timer the test fires by hand. */
function manualTimer() {
  const timer = { beat: null as (() => void) | null, ms: 0, stopped: false };
  const every = (beat: () => void, ms: number) => {
    timer.beat = beat;
    timer.ms = ms;
    return () => {
      timer.stopped = true;
    };
  };
  return { timer, every };
}

describe("slot pool review fixes (4.3b)", () => {
  test("F1: the heartbeat beats a live worker's and a judge's lease through a step longer than the TTL", async () => {
    const r = openRepo(["s0", "s1"]);
    const ttl = 1000;
    const pool = new SlotPool({ path: r.file, cap: 2, ttlMs: ttl });
    const other = new SlotPool({ path: r.file, cap: 2, ttlMs: ttl });
    const { timer, every } = manualTimer();
    let t = 0;
    const midStep: unknown[] = [];
    const fake = new FakeJudge([{ answer: "escalate" }]);
    const judge = {
      ask: async (req: JudgeRequest) => {
        // The judge runs 2.4 ttl; the timer beats every 0.4 ttl, independent of steps.
        for (let i = 0; i < 6; i += 1) {
          t += 400;
          timer.beat?.();
        }
        midStep.push(other.take("x", H2, "worker", t));
        return fake.ask(req);
      },
    };
    try {
      await runMission(r.store, "m", {
        ...fast,
        host: new FakeHost({ s0: { hang: true }, s1: { builder: "failed" } }),
        judge,
        slots: pool,
        now: () => t,
        every,
        wait: async () => {
          if (fake.asked.length > 0 && r.store.getSlice("m", "s0")?.status === "in_progress") {
            r.store.releaseSlice("m", "s0", "by hand", "blocked");
          }
        },
      });
      expect(fake.asked.length).toBe(1);
      expect(midStep).toEqual([{ ok: false, why: "full", live: 2, cap: 2 }]);
      expect(timer.ms).toBe(Math.floor(ttl / 6));
      expect(timer.stopped).toBe(true);
      expect(pool.ids()).toEqual([]);
    } finally {
      pool.close();
      other.close();
      r.close();
    }
  });

  test("F1: the heartbeat timer stops when the run throws", async () => {
    const r = openRepo(["s0"]);
    const pool = new SlotPool({ path: r.file, cap: 2 });
    const { timer, every } = manualTimer();
    const host: WorkerHost = {
      start: async () => ({ terminal: "t" }),
      observe: async () => {
        throw new Error("hc down");
      },
      stop: async () => {},
    };
    try {
      await expect(runMission(r.store, "m", { ...fast, host, slots: pool, every })).rejects.toThrow(
        "hc down",
      );
      expect(timer.beat).not.toBeNull();
      expect(timer.stopped).toBe(true);
    } finally {
      pool.close();
      r.close();
    }
  });

  test("F2: a lost lease with the pool full stops that worker as a failed attempt and records slot.lost", async () => {
    const r = openRepo(["s0"]);
    const ttl = 1000;
    const pool = new SlotPool({ path: r.file, cap: 1, ttlMs: ttl });
    const other = new SlotPool({ path: r.file, cap: 1, ttlMs: ttl });
    const host = new FakeHost({ s0: { hang: true } });
    let t = 0;
    const opts = { ...fast, host, slots: pool, now: () => t };
    // Live workers across both repos: this one's unsettled workers plus the other repo's worker `x`, once leased.
    const liveAll = () => r.store.listUnsettledWorkers("m").length + (other.ids().includes("x") ? 1 : 0);
    try {
      await runStep(r.store, "m", opts);
      const [w] = r.store.listUnsettledWorkers("m");
      if (!w) throw new Error("no worker started");
      expect(liveAll()).toBeLessThanOrEqual(1);
      // The service was down past the TTL; another repo's service reclaims the slot.
      t = 5 * ttl;
      expect(other.take("x", H2, "worker", t).ok).toBe(true);
      const step = await runStep(r.store, "m", opts);
      expect(step.leasesLost).toEqual([w.id]);
      expect(step.applied.find((a) => a.effect.kind === "stopWorker")?.effect).toMatchObject({
        workerId: w.id,
        outcome: "failed",
      });
      expect(host.stopped).toEqual([w.terminal as string]);
      expect(r.store.listUnsettledWorkers("m")).toEqual([]);
      expect(liveAll()).toBeLessThanOrEqual(1);
      // No lease was inserted over the cap.
      expect(pool.ids()).toEqual(["x"]);
      expect(events(r.store, "slot.lost")).toEqual([{ workerId: w.id, sliceId: "s0", at: t }]);
      // The next step sends it through the failure path.
      t += 1;
      expect(kinds(await runStep(r.store, "m", opts))).toContain("fail");
    } finally {
      pool.close();
      other.close();
      r.close();
    }
  });

  test("F2: `run` prints the lost lease", async () => {
    const r = openRepo(["a"]);
    const pool = new SlotPool({ path: r.file, cap: 1 });
    const other = new SlotPool({ path: r.file, cap: 1 });
    const lines: string[] = [];
    let waits = 0;
    try {
      const code = await cliMain(["run", r.repo, "m"], {
        envFile: path.join(os.tmpdir(), `captain-slots-no-env-${process.pid}`, "env"),
        host: new FakeHost({ a: { hang: true } }),
        slots: pool,
        out: (l) => lines.push(l),
        wait: async () => {
          waits += 1;
          if (waits > 50) throw new Error("run did not end");
          // Once the lost worker is stopped, the other service's worker ends, so the failure's judge lease fits.
          if (waits > 1) {
            if (lines.some((l) => l.includes("lease lost"))) other.release("x", H2);
            return;
          }
          // The holder's heartbeat stopped long ago; another service reclaims the slot.
          const db = new DatabaseSync(r.file);
          db.exec("UPDATE leases SET beat_at = 0");
          db.close();
          expect(other.take("x", H2, "worker", Date.now()).ok).toBe(true);
        },
      });
      expect(code).toBe(1);
      const lost = lines.filter((l) => / slots - lease lost for worker [\w-]+: stopping it$/.test(l));
      expect(lost.length).toBe(1);
      expect(events(r.store, "slot.lost").length).toBe(1);
    } finally {
      pool.close();
      other.close();
      r.close();
    }
  });

  test("S1: a run's start frees the holder's leftover judge and worker leases, keeps its live workers' and others'", async () => {
    const r = openRepo([]);
    const pool = new SlotPool({ path: r.file, cap: 4 });
    const mission = r.store.getMission("m");
    if (!mission) throw new Error("no mission");
    const me = leaseHolder(mission);
    try {
      pool.take("stale-judge", me, "judge", Date.now());
      pool.take("stale-worker", me, "worker", Date.now());
      pool.take("theirs", H2, "judge", Date.now());
      await runMission(r.store, "m", { ...fast, host: new FakeHost(), slots: pool, every: () => () => {} });
      expect(pool.ids()).toEqual(["theirs"]);
      expect(pool.judgesHeld(me)).toEqual([]);
      pool.take("live", H1, "worker", 0);
      pool.take("j", H1, "judge", 0);
      expect(pool.freeHolder(H1, ["live"])).toBe(true);
      expect(pool.ids().sort()).toEqual(["live", "theirs"]);
    } finally {
      pool.close();
      r.close();
    }
  });

  test("S2: one holder never beats, frees or adopts another holder's lease, even with the same id", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-slots-s2-"));
    const pool = new SlotPool({ path: path.join(dir, "slots.sqlite"), cap: 3, ttlMs: 1000 });
    try {
      expect(pool.take("w", H2, "worker", 0).ok).toBe(true);
      expect(pool.take("w", H1, "worker", 500)).toEqual({ ok: false, why: "held" });
      expect(pool.beat(H1, ["w"], 900)).toBe(true);
      expect(pool.release("w", H1)).toBe(true);
      expect(pool.ids()).toEqual(["w"]);
      // Not beaten by H1 at 500 or 900, so it expired at 1000.
      expect(pool.live(1000)).toBe(0);
      expect(pool.take("w", H2, "worker", 950).ok).toBe(true);
      expect(pool.sync(H1, ["w"], 960)).toEqual({ lost: ["w"], busy: false });
      expect(pool.live(1900)).toBe(1);
      expect(pool.release("w", H2)).toBe(true);
      expect(pool.ids()).toEqual([]);
    } finally {
      pool.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("S3: a pool locked past busy_timeout waits a take and skips a sync, heartbeat and release, with events", async () => {
    const r = openRepo(["s0"]);
    const pool = new SlotPool({ path: r.file, cap: 2, busyTimeoutMs: 10 });
    const lock = new DatabaseSync(r.file);
    const mission = r.store.getMission("m");
    if (!mission) throw new Error("no mission");
    try {
      lock.exec("BEGIN IMMEDIATE");
      expect(pool.take("w", H1, "worker", 0)).toEqual({ ok: false, why: "busy" });
      expect(pool.sync(H1, [], 0)).toEqual({ lost: [], busy: true });
      expect(pool.beat(H1, [], 0)).toBe(false);
      expect(pool.release("w", H1)).toBe(false);
      expect(leaseSlot(pool, "w", H1, "worker", 0)).toMatchObject({ ok: false, waiting: "slot" });
      const step = await runStep(r.store, "m", { ...fast, host: new FakeHost(), slots: pool, now: () => 7 });
      expect(step.slotWaits).toBe(1);
      expect(r.store.listUnsettledWorkers("m")).toEqual([]);
      beatLeases(r.store, mission, pool, 8);
      expect(events(r.store, "slot.busy")).toEqual([
        { what: "sync", at: 7 },
        { what: "heartbeat", at: 8 },
      ]);
      lock.exec("COMMIT");
      const next = await runStep(r.store, "m", { ...fast, host: new FakeHost(), slots: pool, now: () => 9 });
      expect(next.slotWaits).toBe(0);
      expect(pool.ids().length).toBe(1);
    } finally {
      lock.close();
      pool.close();
      r.close();
    }
  });

  test("N1: a worker whose record throws frees the lease it took", async () => {
    const r = openRepo(["s0"]);
    const pool = new SlotPool({ path: r.file, cap: 2 });
    const add = r.store.addWorker.bind(r.store);
    r.store.addWorker = () => {
      r.store.addWorker = add;
      throw new Error("disk full");
    };
    try {
      await expect(runStep(r.store, "m", { ...fast, host: new FakeHost(), slots: pool })).rejects.toThrow(
        "disk full",
      );
      expect(pool.ids()).toEqual([]);
    } finally {
      pool.close();
      r.close();
    }
  });
});
