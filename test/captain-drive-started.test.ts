import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandRunner } from "../src/captain/service/exec.js";
import { driveRepo, repoMissions } from "../src/captain/service/lifecycle.js";
import { startMission } from "../src/captain/service/start.js";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { SlotPool } from "../src/captain/slots.js";
import { leaseHolder } from "../src/captain/step/slot.js";
import type { WorkerStartRequest } from "../src/captain/step/types.js";
import type { CaptainStore } from "../src/captain/store.js";
import { main } from "./cli-harness.js";
import { harness } from "./service-harness.js";
import { FakeHost, fast, markStarted, withRepo } from "./step-fixtures.js";

const NO_ENV_FILE = path.join(os.tmpdir(), `captain-drive-started-no-env-${process.pid}`, "env");
const UNIT = "pi-fabric-captain@srv-repo.service";

function systemctl() {
  const calls: string[] = [];
  const run: CommandRunner = (_file, args) => {
    calls.push(args.slice(1).join(" "));
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
}

const unitRun = (repo: string, host: FakeHost, run: CommandRunner, lines: string[] = []) =>
  main(["run", "--unit", UNIT, repo], {
    host,
    run,
    envFile: NO_ENV_FILE,
    wait: async () => {},
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
  });

const statuses = (store: CaptainStore, slug: string) => store.listSlices(slug).map((s) => s.status);

function slice(store: CaptainStore, slug: string): void {
  store.addSlice({ missionSlug: slug, id: `${slug}1`, title: slug, scopeGlobs: [`${slug}/**`] });
}

class HookedHost extends FakeHost {
  constructor(
    private readonly hook: (req: WorkerStartRequest) => void,
    plans: ConstructorParameters<typeof FakeHost>[0] = {},
  ) {
    super(plans);
  }
  override async start(req: WorkerStartRequest) {
    this.hook(req);
    return super.start(req);
  }
}

describe("merge item 2: the unit drives only missions start launched (pre-flight passed)", () => {
  test(
    "an active mission created but never started is not stepped; a refused start leaves it so; after start it is driven",
    withRepo(async (repo, store) => {
      // As Pi's mission_init leaves it: active, with a slice, but no caps yet, and never started.
      store.initMission({ slug: "a", goal: "a" });
      slice(store, "a");
      expect(store.getMission("a")?.status).toBe("active");
      expect(repoMissions(store)).toEqual([]);
      const host = new FakeHost();
      const sys = systemctl();
      expect(await unitRun(repo, host, sys.run)).toBe(RUN_EXIT.merged);
      expect(host.started).toEqual([]);
      expect(statuses(store, "a")).toEqual(["pending"]);
      const h = harness();
      try {
        // Pre-flight refuses (caps unset): no start record, so the unit still leaves it alone.
        const refused = await startMission(repo, "a", h.deps);
        expect(refused.code).toBe(1);
        expect(store.meter.startedMissions().has("a")).toBe(false);
        expect(await unitRun(repo, host, sys.run)).toBe(RUN_EXIT.merged);
        expect(host.started).toEqual([]);
        store.meter.setCaps("a", { tokens: 1000, minutes: 60 }, "test", 1);
        expect((await startMission(repo, "a", h.deps)).code).toBe(0);
      } finally {
        h.cleanup();
      }
      expect(store.meter.startedMissions().has("a")).toBe(true);
      expect(repoMissions(store)).toEqual(["a"]);
      expect(await unitRun(repo, host, sys.run)).toBe(RUN_EXIT.merged);
      expect(statuses(store, "a")).toEqual(["integrated"]);
    }),
  );

  test(
    "an unstarted mission beside a started one: only the started one is driven, and it alone keeps the unit",
    withRepo(async (repo, store) => {
      for (const slug of ["a", "b"]) {
        store.initMission({ slug, goal: slug, caps: { tokens: 1000, minutes: 60 } });
        slice(store, slug);
      }
      markStarted(store, "a");
      const host = new FakeHost();
      const sys = systemctl();
      const lines: string[] = [];
      expect(await unitRun(repo, host, sys.run, lines)).toBe(RUN_EXIT.merged);
      expect(statuses(store, "a")).toEqual(["integrated"]);
      expect(statuses(store, "b")).toEqual(["pending"]);
      expect(new Set(host.started.map((r) => r.missionSlug))).toEqual(new Set(["a"]));
      expect(lines.some((l) => l.includes("mission b"))).toBe(false);
      expect(sys.calls).toEqual([`disable ${UNIT}`]);
    }),
  );
});

/** A heartbeat timer the test fires by hand; `count` is how many timers were started. */
function manualTimer() {
  const timer = { beat: null as (() => void) | null, count: 0, stopped: false };
  const every = (beat: () => void) => {
    timer.beat = beat;
    timer.count += 1;
    return () => {
      timer.stopped = true;
    };
  };
  return { timer, every };
}

function poolFile(): { file: string; rm: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-drive-slots-"));
  return { file: path.join(dir, "slots.sqlite"), rm: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe("merge item 1: the heartbeat and start sweep live in driveMissions, so the unit gets them", () => {
  test(
    "driveRepo sweeps each mission when it first joins (a mid-run one too), one timer beats them all, a beat error ends it",
    withRepo(async (_repo, store) => {
      const tmp = poolFile();
      const pool = new SlotPool({ path: tmp.file, cap: 8 });
      const timer = manualTimer();
      for (const slug of ["a", "b"]) {
        store.initMission({ slug, goal: slug, caps: { tokens: 1000, minutes: 60 } });
        slice(store, slug);
        markStarted(store, slug);
      }
      const repoRoot = store.getMission("a")?.repoRoot ?? "";
      const holder = (slug: string) => leaseHolder({ repoRoot, slug });
      for (const slug of ["a", "b", "c"]) pool.take(`stale-${slug}`, holder(slug), "judge", Date.now());
      const host = new HookedHost(
        (req) => {
          if (req.missionSlug !== "a" || store.getMission("c")) return;
          store.initMission({ slug: "c", goal: "c", caps: { tokens: 1000, minutes: 60 } });
          slice(store, "c");
          markStarted(store, "c");
        },
        { a1: { hang: true }, b1: { hang: true }, c1: { hang: true } },
      );
      const idsAfter: [string, string[]][] = [];
      let waits = 0;
      const beats: [string, string[]][] = [];
      const steps: string[] = [];
      let stepsAtFail = -1;
      const escaped: unknown[] = [];
      const original = pool.beat.bind(pool);
      try {
        const run = driveRepo(store, {
          ...fast,
          host,
          slots: pool,
          every: timer.every,
          unit: UNIT,
          run: systemctl().run,
          out: () => {},
          err: () => {},
          onStep: (_r, slug) => {
            steps.push(slug);
            idsAfter.push([slug, pool.ids().sort()]);
          },
          wait: async () => {
            waits += 1;
            if (waits === 1) {
              pool.beat = (h, ids, now) => {
                beats.push([h.missionSlug, [...ids]]);
                return original(h, ids, now);
              };
              timer.timer.beat?.();
            }
            if (waits === 2) {
              stepsAtFail = steps.length;
              pool.beat = () => {
                throw new Error("disk I/O error");
              };
              try {
                timer.timer.beat?.();
              } catch (e) {
                escaped.push(e);
              }
            }
            if (waits > 2) throw new Error("the run did not end on the beat error");
          },
        });
        await expect(run).rejects.toThrow("disk I/O error");
        const worker = (slug: string) => store.listUnsettledWorkers(slug).map((w) => w.id);
        const workers = { a: worker("a"), b: worker("b"), c: worker("c") };
        for (const ids of Object.values(workers)) expect(ids.length).toBe(1);
        // Pass 1: a and b were swept as they joined; c (created during a's step) had not joined the drive yet.
        expect(idsAfter.slice(0, 2)).toEqual([
          ["a", [...workers.a, "stale-b", "stale-c"].sort()],
          ["b", [...workers.a, ...workers.b, "stale-c"].sort()],
        ]);
        // c was swept when it first joined, just before its first step.
        const cFirst = idsAfter.find(([slug]) => slug === "c");
        expect(cFirst).toEqual(["c", [...workers.a, ...workers.b, ...workers.c].sort()]);
        // One timer for the whole drive, beating every joined mission's live worker.
        expect(timer.timer.count).toBe(1);
        expect(beats.sort()).toEqual([
          ["a", workers.a],
          ["b", workers.b],
          ["c", workers.c],
        ]);
        // The beat error never escaped the timer and no step ran after it; the timer stopped.
        expect(escaped).toEqual([]);
        expect(steps.length).toBe(stepsAtFail);
        expect(timer.timer.stopped).toBe(true);
      } finally {
        pool.beat = original;
        pool.close();
        tmp.rm();
      }
    }),
  );

  test(
    "run --unit opens the pool's real timer and exits RUN_EXIT.error (2) when a beat hits a pool error",
    withRepo(async (repo, store) => {
      const tmp = poolFile();
      // A 60 ms TTL beats every 10 ms on the real timer.
      const pool = new SlotPool({ path: tmp.file, cap: 2, ttlMs: 60 });
      store.initMission({ slug: "a", goal: "a", caps: { tokens: 1000, minutes: 60 } });
      slice(store, "a");
      markStarted(store, "a");
      const errs: string[] = [];
      let waits = 0;
      try {
        const code = await main(["run", "--unit", UNIT, repo], {
          envFile: NO_ENV_FILE,
          host: new FakeHost({ a1: { hang: true } }),
          slots: pool,
          run: systemctl().run,
          out: () => {},
          err: (l) => errs.push(l),
          wait: async () => {
            waits += 1;
            if (waits > 5) throw new Error("run did not end");
            pool.beat = () => {
              throw new Error("database or disk is full");
            };
            await new Promise((resolve) => setTimeout(resolve, 50));
          },
        });
        expect(code).toBe(RUN_EXIT.error);
        expect(waits).toBe(1);
        expect(errs).toEqual([`run ${repo} failed: database or disk is full`]);
      } finally {
        pool.close();
        tmp.rm();
      }
    }),
  );
});
