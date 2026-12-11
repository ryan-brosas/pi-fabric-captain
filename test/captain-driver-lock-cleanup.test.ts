import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resumeFromPi } from "../src/captain/provider-control.js";
import {
  DRIVER_INFO_FILE,
  driverHolder,
  driverLockPath,
  takeDriverLock,
} from "../src/captain/service/driver-lock.js";
import type { CommandRunner } from "../src/captain/service/exec.js";
import { serviceDrive, serviceDrives } from "../src/captain/service/lifecycle.js";
import { startFromPi } from "../src/captain/service/pi-start.js";
import { startMission } from "../src/captain/service/start.js";
import { systemdWake } from "../src/captain/service/wake.js";
import { runMission } from "../src/captain/step/drive.js";
import type { CaptainStore } from "../src/captain/store.js";
import { main } from "./cli-harness.js";
import { halfMade, harness, plan, systemctlCalls } from "./service-harness.js";
import { FakeHost, fast, markStarted, withRepo } from "./step-fixtures.js";

const UNIT = "pi-fabric-captain@r.service";

/** driver.json made a non-empty folder, so writing it fails after the take (re-check 2 MF1, probes Q2 and Q2b). */
function brokenInfo(repo: string): string {
  const info = path.join(path.dirname(driverLockPath(repo)), DRIVER_INFO_FILE);
  fs.mkdirSync(path.join(info, "x"), { recursive: true });
  return info;
}

function nextMission(store: CaptainStore): void {
  store.initMission({ slug: "n", goal: "next" });
  store.addSlice({ missionSlug: "n", id: "b", title: "B", scopeGlobs: ["b/**"] });
}

/** A foreground `run <repo> <slug>` in its own process; returns its exit and output. */
function manualRun(repo: string, slug: string) {
  const child = path.join(import.meta.dir, "fixtures", "driver-child.ts");
  return spawnSync(process.execPath, [child, "fg", repo, slug], {
    env: { ...process.env, CAPTAIN_TEST_PLANS: "{}" },
    encoding: "utf8",
    timeout: 30_000,
  });
}

describe("a throw after the driver lock is taken lets go of it (re-check 2 MF1)", () => {
  test(
    "start whose driver.json write fails: exit 2, the lock is free, this process can take it again",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = halfMade(repo);
      const info = brokenInfo(repo);
      const h = harness();
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        // N1 (re-check 3): the error names driver.json before the cause.
        expect(h.lines.join("\n")).toContain(
          `start m failed: can't write the driver info file ${info}: EISDIR`,
        );
        expect(driverHolder(repo, { settleMs: 0 })).toBeNull();
        expect(fs.existsSync(dir)).toBe(true);
        expect(store.meter.startedMissions().has("m")).toBe(false);
        expect(systemctlCalls(h)).toEqual([]);
        // No tmp file left beside it.
        const left = fs.readdirSync(path.dirname(driverLockPath(repo))).filter((f) => f.endsWith(".tmp"));
        expect(left).toEqual([]);
        fs.rmSync(path.join(path.dirname(driverLockPath(repo)), DRIVER_INFO_FILE), { recursive: true });
        const again = takeDriverLock(repo, { unit: true, slug: null });
        expect(again.ok).toBe(true);
        if (again.ok) again.lock.release();
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "Pi's start: the failed captain.start leaves no lock in Pi, and a manual run takes it",
    withRepo(async (repo, store) => {
      plan(store);
      nextMission(store);
      halfMade(repo);
      const info = brokenInfo(repo);
      const h = harness();
      try {
        const r = await startFromPi({ repo, slug: "m", yes: true, overrides: h.deps });
        expect(r.started).toBe(false);
        expect(r.code).toBe(2);
        expect(driverHolder(repo, { settleMs: 0 })).toBeNull();
        fs.rmSync(info, { recursive: true });
        const c = manualRun(repo, "n");
        expect(c.stderr).not.toContain("another Captain is driving this repo");
        expect(c.stdout).toMatch(/step \d/);
        expect(store.getSlice("n", "b")?.status).not.toBe("pending");
        expect(driverHolder(repo, { settleMs: 0 })).toBeNull();
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "release lets go even when driver.json can't be removed",
    withRepo(async (repo) => {
      const r = takeDriverLock(repo, { unit: false, slug: null });
      if (!r.ok) throw new Error("expected the lock");
      const dir = path.dirname(driverLockPath(repo));
      fs.chmodSync(dir, 0o555);
      try {
        expect(() => r.lock.release()).not.toThrow();
        expect(driverHolder(repo, { settleMs: 0 })).toBeNull();
      } finally {
        fs.chmodSync(dir, 0o755);
      }
      const again = takeDriverLock(repo, { unit: false, slug: null });
      expect(again.ok).toBe(true);
      if (again.ok) again.lock.release();
    }),
  );

  test(
    "the unit's wait: a throw after it got the lock (its line to stdout) releases it",
    withRepo(async (repo) => {
      const mine = takeDriverLock(repo, { unit: false, slug: null });
      if (!mine.ok) throw new Error("expected the lock");
      const errs: string[] = [];
      const code = await main(
        ["run", "--unit", "pi-fabric-captain@test.service", "--interval", "0.05", repo],
        {
          host: new FakeHost(),
          envFile: "/nonexistent-captain-test-env",
          run: () => ({ status: 0, stdout: "", stderr: "" }),
          wait: async () => mine.lock.release(),
          out: (l) => {
            if (l.startsWith("the other Captain ended")) throw new Error("EPIPE");
          },
          err: (l) => errs.push(l),
        },
      );
      expect(code).toBe(2);
      expect(errs.join("\n")).toContain("failed: EPIPE");
      expect(driverHolder(repo, { settleMs: 0 })).toBeNull();
      const again = takeDriverLock(repo, { unit: true, slug: null });
      expect(again.ok).toBe(true);
      if (again.ok) again.lock.release();
    }),
    60_000,
  );
});

describe("an unwritable driver.lock (re-check 2 N2)", () => {
  test(
    "an unwritable .pi/captains with a used driver.lock: the take names driver.json and its folder, and lets go (re-check 3 N1)",
    withRepo(async (repo) => {
      const first = takeDriverLock(repo, { unit: false, slug: null });
      if (!first.ok) throw new Error("expected the lock");
      first.lock.release();
      const dir = path.dirname(driverLockPath(repo));
      fs.chmodSync(dir, 0o555);
      try {
        expect(() => takeDriverLock(repo, { unit: false, slug: null })).toThrow(
          `can't write the driver info file ${path.join(dir, DRIVER_INFO_FILE)}: EACCES`,
        );
        expect(() => takeDriverLock(repo, { unit: false, slug: null })).toThrow(
          `; make sure this user can write its folder ${dir}`,
        );
        expect(driverHolder(repo, { settleMs: 0 })).toBeNull();
      } finally {
        fs.chmodSync(dir, 0o755);
      }
    }),
  );

  test(
    "start's error names the file and what to do, and start changes nothing",
    withRepo(async (repo, store) => {
      plan(store);
      halfMade(repo);
      const lock = driverLockPath(repo);
      fs.writeFileSync(lock, "");
      fs.chmodSync(lock, 0o000);
      const h = harness();
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        const text = h.lines.join("\n");
        expect(text).toContain(`start m failed: can't take the driver lock ${lock}: `);
        expect(text).toContain("; make sure this user can read and write it and its folder");
        expect(store.meter.startedMissions().has("m")).toBe(false);
        expect(systemctlCalls(h)).toEqual([]);
      } finally {
        fs.chmodSync(lock, 0o644);
        h.cleanup();
      }
    }),
    60_000,
  );
});

function unitWake() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-wake-"));
  const run: CommandRunner = (file) => ({
    status: 0,
    stdout: file === "systemd-escape" ? `${UNIT}\n` : "",
    stderr: "",
  });
  fs.writeFileSync(path.join(dir, UNIT), `ExecStart="/n" "/cli.js" "run" "--unit" "${UNIT}" "/r"\n`);
  const wake = systemdWake({
    run,
    paths: { unitDir: dir, envFile: path.join(dir, "env"), releasesRoot: dir },
  });
  return { wake, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe("the wake's note for a mission with nothing left to drive (re-check 2 N1)", () => {
  test(
    "a started mission whose slices are all done says so, not run start; an ended one says it ended",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      markStarted(store, "m");
      await runMission(store, "m", { host: new FakeHost({}), ...fast, wait: async () => {} });
      expect(store.getMission("m")?.status).toBe("active");
      expect(serviceDrive(store, "m")).toBe("done");
      expect(serviceDrives(store, "m")).toBe(false);
      const w = unitWake();
      try {
        expect(store.meter.pause("m", "pi", "hold", 1, "me")).toBe(true);
        const r = resumeFromPi(store, "m", "me", "go", w.wake);
        expect(r.wake?.reason).toBe(
          `started ${UNIT} (a no-op if it was running); every slice of m is done, so the service has nothing left to drive`,
        );
        expect(r.message).not.toContain("run start");
        expect(store.meter.end("m", "me", 2)).toBe(true);
        expect(serviceDrive(store, "m")).toBe("ended");
        expect(w.wake(repo, "m", serviceDrive(store, "m")).reason).toBe(
          `started ${UNIT} (a no-op if it was running); mission m has ended, so the service has nothing left to drive`,
        );
      } finally {
        w.cleanup();
      }
    }),
    60_000,
  );
});
