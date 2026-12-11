import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandRunner } from "../src/captain/service/exec.js";
import { repoMissions, unfinishedMissions } from "../src/captain/service/lifecycle.js";
import { startMission } from "../src/captain/service/start.js";
import { RUN_EXIT } from "../src/captain/service/types.js";
import type { WorkerStartRequest } from "../src/captain/step/types.js";
import { repoLabel } from "../src/captain/step/wake.js";
import type { CaptainStore } from "../src/captain/store.js";
import { main } from "./cli-harness.js";
import { harness } from "./service-harness.js";
import { FakeHost, markStarted, withRepo } from "./step-fixtures.js";

const NO_ENV_FILE = path.join(os.tmpdir(), `captain-drive-no-env-${process.pid}`, "env");
const UNIT = "pi-fabric-captain@srv-repo.service";

/** A mission with one slice; `started` records what `start` would (`mission.started`), as most tests here assume. */
function mission(store: CaptainStore, slug: string, started = true): void {
  store.initMission({ slug, goal: slug, caps: { tokens: 1000, minutes: 60 } });
  store.addSlice({ missionSlug: slug, id: `${slug}1`, title: slug, scopeGlobs: [`${slug}/**`] });
  if (started) markStarted(store, slug);
}

/** A fake systemctl; `onDisable` runs once, on the first disable. */
function systemctl(onDisable?: () => void) {
  const calls: string[] = [];
  const run: CommandRunner = (_file, args) => {
    calls.push(args.slice(1).join(" "));
    if (args[1] === "disable" && onDisable) {
      const once = onDisable;
      onDisable = undefined;
      once();
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
}

/** A FakeHost that runs `hook` before each start. */
class HookedHost extends FakeHost {
  constructor(private readonly hook: (req: WorkerStartRequest) => void) {
    super();
  }
  override async start(req: WorkerStartRequest) {
    this.hook(req);
    return super.start(req);
  }
}

async function unitRun(repo: string, host: FakeHost, run: CommandRunner, lines: string[] = []) {
  return main(["run", "--unit", UNIT, repo], {
    host,
    run,
    envFile: NO_ENV_FILE,
    wait: async () => {},
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
  });
}

const statuses = (store: CaptainStore, slug: string) => store.listSlices(slug).map((s) => s.status);

describe("review M1: one unit drives every mission of its repo (ADR 0001)", () => {
  test(
    "two missions: A merges and B is driven in the same run; the unit then disables itself",
    withRepo(async (repo, store) => {
      mission(store, "a");
      mission(store, "b");
      const sys = systemctl();
      const lines: string[] = [];
      expect(await unitRun(repo, new FakeHost(), sys.run, lines)).toBe(RUN_EXIT.merged);
      expect([statuses(store, "a"), statuses(store, "b")]).toEqual([["integrated"], ["integrated"]]);
      expect(sys.calls).toEqual([`disable ${UNIT}`]);
      expect(lines).toContain("a step 1 claim a1 ok");
      expect(lines).toContain("b step 1 claim b1 ok");
      expect(lines.at(-1)).toBe(`no unfinished missions left; disabled ${UNIT}`);
    }),
  );

  test(
    "steps interleave: B starts its worker while A's worker is still live",
    withRepo(async (repo, store) => {
      mission(store, "a");
      mission(store, "b");
      const liveAtBStart: number[] = [];
      const host = new HookedHost((req) => {
        if (req.missionSlug === "b" && req.role === "builder")
          liveAtBStart.push(store.listUnsettledWorkers("a").length);
      });
      expect(await unitRun(repo, host, systemctl().run)).toBe(RUN_EXIT.merged);
      expect(liveAtBStart).toEqual([1]);
      // Every worker carries the repo label the unit's one hc events child listens on.
      expect(new Set(host.started.map((r) => r.labels.repo))).toEqual(new Set([repoLabel(repo)]));
    }),
  );

  test(
    "start B while A is blocked: accepted, B is driven, A stays listed as unfinished and the unit exits blocked, enabled",
    withRepo(async (repo, store) => {
      mission(store, "a");
      expect(store.claimSlice("a", "a1").ok).toBe(true);
      expect(store.releaseSlice("a", "a1", "stuck", "blocked").ok).toBe(true);
      // B's start record comes from startMission itself.
      mission(store, "b", false);
      const h = harness();
      try {
        expect((await startMission(repo, "b", h.deps)).code).toBe(0);
      } finally {
        h.cleanup();
      }
      const sys = systemctl();
      const lines: string[] = [];
      expect(await unitRun(repo, new FakeHost(), sys.run, lines)).toBe(RUN_EXIT.blocked);
      expect(statuses(store, "b")).toEqual(["integrated"]);
      expect(unfinishedMissions(store)).toEqual(["a"]);
      expect(sys.calls).toEqual([]);
      expect(lines).toContain("blocked a1: stuck");
      expect(lines.at(-1)).toBe(`${UNIT} stays enabled: unfinished missions a`);
    }),
  );

  test(
    "a mission started while the driver runs is picked up on its next pass",
    withRepo(async (repo, store) => {
      mission(store, "a");
      const host = new HookedHost((req) => {
        if (req.missionSlug === "a" && req.role === "builder") mission(store, "b");
      });
      expect(await unitRun(repo, host, systemctl().run)).toBe(RUN_EXIT.merged);
      expect(statuses(store, "b")).toEqual(["integrated"]);
      const builders = host.started.filter((r) => r.role === "builder").map((r) => r.missionSlug);
      expect(builders).toEqual(["a", "b"]);
    }),
  );

  test(
    "nit, the start race: a mission that appears as the unit disables itself re-enables it and is driven",
    withRepo(async (repo, store) => {
      mission(store, "a");
      const sys = systemctl(() => mission(store, "c"));
      const lines: string[] = [];
      expect(await unitRun(repo, new FakeHost(), sys.run, lines)).toBe(RUN_EXIT.merged);
      expect(sys.calls).toEqual([`disable ${UNIT}`, `enable ${UNIT}`, `disable ${UNIT}`]);
      expect(statuses(store, "c")).toEqual(["integrated"]);
      expect(lines).toContain(`c appeared as ${UNIT} disabled; enabled it again`);
    }),
  );

  test(
    "the unit steps active unfinished missions, and a paused one only while it has unsettled workers",
    withRepo(async (repo, store) => {
      for (const slug of ["act", "idle", "busy"]) mission(store, slug);
      store.meter.pause("idle", "caps", "cap", 1);
      store.addWorker({
        id: "w1",
        missionSlug: "busy",
        sliceId: "busy1",
        role: "builder",
        terminal: "t1",
        reportPath: path.join(repo, "none.json"),
        tokenHash: "0".repeat(64),
        patchId: null,
        startedAt: 1,
      });
      store.meter.pause("busy", "caps", "cap", 1);
      expect(repoMissions(store)).toEqual(["act", "busy"]);
    }),
  );

  test("repoLabel is the same through a symlinked repo path", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-label-"));
    try {
      fs.mkdirSync(path.join(dir, "real"));
      fs.symlinkSync(path.join(dir, "real"), path.join(dir, "link"));
      expect(repoLabel(path.join(dir, "link"))).toBe(repoLabel(path.join(dir, "real")));
      expect(repoLabel(path.join(dir, "real"))).toMatch(/^[0-9a-f]{16}$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
