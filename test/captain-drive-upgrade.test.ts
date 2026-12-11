import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandRunner } from "../src/captain/service/exec.js";
import { driveRepo, repoMissions, unfinishedMissions } from "../src/captain/service/lifecycle.js";
import { startMission } from "../src/captain/service/start.js";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { unitName, unitSlug } from "../src/captain/service/unit.js";
import { SlotPool } from "../src/captain/slots.js";
import { driveMissions, runMission } from "../src/captain/step/drive.js";
import type { CaptainStore } from "../src/captain/store.js";
import { main } from "./cli-harness.js";
import { harness } from "./service-harness.js";
import { commitFile, FakeHost, fast, markStarted, withRepo } from "./step-fixtures.js";

const NO_ENV_FILE = path.join(os.tmpdir(), `captain-drive-upgrade-no-env-${process.pid}`, "env");
const UNIT = "pi-fabric-captain@srv-repo.service";

const statuses = (store: CaptainStore, slug: string) => store.listSlices(slug).map((s) => s.status);

function mission(store: CaptainStore, slug: string): void {
  store.initMission({ slug, goal: slug, caps: { tokens: 1000, minutes: 60 } });
  store.addSlice({ missionSlug: slug, id: `${slug}1`, title: slug, scopeGlobs: [`${slug}1/**`] });
}

/** A fake systemctl that records each call and, on `disable`, what `onDisable` saw. */
function systemctl(onDisable: () => void = () => {}) {
  const calls: string[] = [];
  const run: CommandRunner = (_file, args) => {
    calls.push(args.slice(1).join(" "));
    if (args[1] === "disable") onDisable();
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
}

/** A unit text as the published 4.5a `start` wrote it: `run --env-file <f> <repo> <slug>`. */
function unit45a(repoRoot: string, slug: string, flags: string[] = []): string {
  const words = [
    "/usr/bin/node",
    "/releases/old/dist/cli.js",
    "run",
    ...flags,
    "--env-file",
    "/env",
    repoRoot,
    slug,
  ];
  return [
    "[Unit]",
    `Description=pi-fabric-captain for ${repoRoot}`,
    "",
    "[Service]",
    "Type=exec",
    `ExecStart=${words.map((w) => `"${w}"`).join(" ")}`,
    "",
  ].join("\n");
}

/** Finishes a hanging builder as its agent would: commits its file and writes its report with its token. */
function finishBuilder(host: FakeHost, sliceId: string): void {
  const req = host.started.find((r) => r.sliceId === sliceId && r.role === "builder");
  if (!req) throw new Error(`no builder for ${sliceId}`);
  commitFile(req.cwd, `${sliceId}/file.txt`, `${sliceId}\n`);
  const token = /"token":"([0-9a-f]+)"/.exec(req.prompt)?.[1];
  fs.writeFileSync(req.reportPath, JSON.stringify({ status: "completed", summary: "done", token }), "utf8");
}

describe("re-check MF1: after an upgrade the unit drives the missions an older driver was driving", () => {
  test(
    "a mission with a worker record and no mission.started is listed and driven; the unit disables only once it is done",
    withRepo(async (_repo, store) => {
      for (const slug of ["a", "b", "c"]) mission(store, slug);
      // A 4.5a unit (or a foreground run) drove a: its builder is in flight, and it wrote no mission.started.
      const host = new FakeHost({ a1: { hang: true } });
      await runMission(store, "a", { host, ...fast, maxSteps: 1, wait: async () => {} }).catch(() => {});
      store.addSlice({ missionSlug: "a", id: "a2", title: "a2", scopeGlobs: ["a2/**"] });
      const live = store.listUnsettledWorkers("a").map((w) => w.id);
      expect(live.length).toBe(1);
      expect(statuses(store, "a")).toEqual(["in_progress", "pending"]);
      // The new build's start marks b only; c was created but never started and has no worker.
      markStarted(store, "b");
      expect(store.meter.startedMissions()).toEqual(new Set(["a", "b"]));
      expect(repoMissions(store)).toEqual(["a", "b"]);
      expect(unfinishedMissions(store)).toEqual(["a", "b"]);

      const before = host.started.length;
      const atDisable: string[][] = [];
      const sys = systemctl(() => atDisable.push(statuses(store, "a")));
      let waits = 0;
      const code = await driveRepo(store, {
        host,
        ...fast,
        unit: UNIT,
        run: sys.run,
        out: () => {},
        err: () => {},
        wait: async () => {
          waits += 1;
          // a's old builder is still live, so the unit waits on it instead of disabling.
          expect(sys.calls).toEqual([]);
          if (waits === 1) finishBuilder(host, "a1");
          if (waits > 5) throw new Error("the unit never finished a");
        },
      });
      expect(code).toBe(RUN_EXIT.merged);
      expect(waits).toBeGreaterThan(0);
      // The unit observed and settled a's old worker, and started a2's builder.
      expect(store.listUnsettledWorkers("a")).toEqual([]);
      expect(store.getWorker(live[0] ?? "")?.outcome).toBe("completed");
      const newA = host.started.slice(before).filter((r) => r.missionSlug === "a");
      expect(newA.some((r) => r.sliceId === "a2" && r.role === "builder")).toBe(true);
      expect(statuses(store, "a")).toEqual(["integrated", "integrated"]);
      expect(statuses(store, "b")).toEqual(["integrated"]);
      // c stays untouched, and the unit disabled itself only after a was done.
      expect(statuses(store, "c")).toEqual(["pending"]);
      expect(host.started.some((r) => r.missionSlug === "c")).toBe(false);
      expect(sys.calls).toEqual([`disable ${UNIT}`]);
      expect(atDisable).toEqual([["integrated", "integrated"]]);
    }),
  );

  test(
    "start B over a 4.5a unit that drives A (no worker yet): start marks A too, and the next unit run drives A",
    withRepo(async (repo, store) => {
      for (const slug of ["a", "b", "c"]) mission(store, slug);
      const h = harness();
      try {
        const root = fs.realpathSync(repo);
        const name = unitName(root, h.deps.run);
        fs.mkdirSync(h.deps.paths.unitDir, { recursive: true });
        fs.writeFileSync(path.join(h.deps.paths.unitDir, name), unit45a(root, "a"));
        expect(repoMissions(store)).toEqual([]);
        expect((await startMission(repo, "b", h.deps)).code).toBe(0);
        expect(h.lines).toContain(`${name} was driving mission a; the new unit drives it on`);
      } finally {
        h.cleanup();
      }
      expect(repoMissions(store)).toEqual(["a", "b"]);
      const host = new FakeHost();
      const sys = systemctl();
      const code = await main(["run", "--unit", UNIT, repo], {
        host,
        run: sys.run,
        envFile: NO_ENV_FILE,
        wait: async () => {},
        out: () => {},
        err: () => {},
      });
      expect(code).toBe(RUN_EXIT.merged);
      expect(statuses(store, "a")).toEqual(["integrated"]);
      expect(statuses(store, "b")).toEqual(["integrated"]);
      expect(statuses(store, "c")).toEqual(["pending"]);
      expect(sys.calls).toEqual([`disable ${UNIT}`]);
    }),
  );

  test(
    "N3: start B over a 4.5a unit that drives A, which you ran by hand since: A stays yours, not started",
    withRepo(async (repo, store) => {
      for (const slug of ["a", "b"]) mission(store, slug);
      expect(store.meter.markManual("a", { pid: 1, at: 1 })).toBe(true);
      const h = harness();
      let name = "";
      try {
        const root = fs.realpathSync(repo);
        name = unitName(root, h.deps.run);
        fs.mkdirSync(h.deps.paths.unitDir, { recursive: true });
        fs.writeFileSync(path.join(h.deps.paths.unitDir, name), unit45a(root, "a"));
        expect((await startMission(repo, "b", h.deps)).code).toBe(0);
        expect(h.lines).toContain(
          `${name} was driving mission a, but you ran it by hand, so it stays yours: run start a to have the service drive it`,
        );
        expect(h.lines).not.toContain(`${name} was driving mission a; the new unit drives it on`);
      } finally {
        h.cleanup();
      }
      expect(store.meter.startedMissions()).toEqual(new Set(["b"]));
      expect(store.meter.manualMissions()).toEqual(new Set(["a"]));
      expect(unfinishedMissions(store)).toEqual(["b"]);
    }),
  );

  test("unitSlug reads the slug of a 4.5a ExecStart only; the current unit names none", () => {
    expect(unitSlug(unit45a("/r o/$x", "a"))).toBe("a");
    expect(unitSlug(unit45a("/r", "a", ["--unit", "u.service", "--interval", "60"]))).toBe("a");
    const now = unit45a("/r", "--unit").replace('"/r" "--unit"', '"/r"');
    expect(unitSlug(now)).toBe(null);
    expect(unitSlug(unit45a("/r", "x", ["--unit", "u.service"]).replace(' "x"', ""))).toBe(null);
    expect(unitSlug("[Service]\n")).toBe(null);
  });
});

describe("re-check N3: a beat error during the last step of an idle pass still ends the drive", () => {
  test(
    "driveMissions rethrows it instead of returning",
    withRepo(async (_repo, store) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-upgrade-slots-"));
      const pool = new SlotPool({ path: path.join(dir, "slots.sqlite"), cap: 2 });
      let beat: (() => void) | null = null;
      store.initMission({ slug: "e", goal: "e", caps: { tokens: 1000, minutes: 60 } });
      try {
        const run = driveMissions(store, () => ["e"], {
          ...fast,
          host: new FakeHost(),
          slots: pool,
          every: (b) => {
            beat = b;
            return () => {};
          },
          onStep: () => {
            pool.beat = () => {
              throw new Error("disk I/O error");
            };
            (beat as (() => void) | null)?.();
          },
          wait: async () => {
            throw new Error("an empty mission never waits");
          },
        });
        await expect(run).rejects.toThrow("disk I/O error");
      } finally {
        pool.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }),
  );
});
