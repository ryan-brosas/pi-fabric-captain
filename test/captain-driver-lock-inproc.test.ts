import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  DRIVER_INFO_FILE,
  driverHolder,
  driverLockPath,
  PI_SETTLE_MS,
  takeDriverLock,
} from "../src/captain/service/driver-lock.js";
import { systemdWake } from "../src/captain/service/wake.js";
import { driveMissions, runMission } from "../src/captain/step/drive.js";
import type { CaptainStore } from "../src/captain/store.js";
import { type Child, captain, end, endAll, until } from "./driver-lock-harness.js";
import { FakeHost, fast, withRepo } from "./step-fixtures.js";

afterEach(endAll);

function oneSlice(store: CaptainStore): void {
  store.initMission({ slug: "m", goal: "g" });
  store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
}

const quiet = { ...fast, wait: async () => {} };

describe("the step loop takes the driver lock itself (N5)", () => {
  test(
    "runMission and driveMissions hold the lock while they step and release it after",
    withRepo(async (repo, store) => {
      oneSlice(store);
      store.initMission({ slug: "n", goal: "g" });
      store.addSlice({ missionSlug: "n", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const seen: (number | undefined)[] = [];
      const look = () => seen.push(driverHolder(repo, { settleMs: 0 })?.pid);
      await runMission(store, "m", { ...quiet, host: new FakeHost(), onStep: look });
      expect(store.getSlice("m", "a")?.status).toBe("integrated");
      expect(driverHolder(repo)).toBeNull();
      await driveMissions(store, () => ["n"], { ...quiet, host: new FakeHost(), onStep: look });
      expect(store.getSlice("n", "b")?.status).toBe("integrated");
      expect(driverHolder(repo)).toBeNull();
      expect(seen.length).toBeGreaterThan(1);
      expect(new Set(seen)).toEqual(new Set([process.pid]));
    }),
    60_000,
  );

  test(
    "inside a lock the process already holds, they borrow it and leave it held",
    withRepo(async (repo, store) => {
      oneSlice(store);
      const r = takeDriverLock(repo, { unit: false, slug: "m" });
      if (!r.ok) throw new Error("expected the lock");
      try {
        await runMission(store, "m", { ...quiet, host: new FakeHost() });
        expect(driverHolder(repo)).toMatchObject({ pid: process.pid, slug: "m" });
        expect(takeDriverLock(repo, { unit: false, slug: null }).ok).toBe(false);
      } finally {
        r.lock.release();
      }
      expect(driverHolder(repo)).toBeNull();
    }),
    60_000,
  );

  test(
    "a second step loop running at the same time in one process is refused, taken or borrowed (re-check N2)",
    withRepo(async (repo, store) => {
      oneSlice(store);
      const line = `a step loop in this process (pid ${process.pid}) is already driving this repo`;
      let second: Promise<unknown> | undefined;
      // The second loop starts while the first is inside its first step. Its refusal rejects at once; mark it
      // handled now, since 4.6's verify awaits real processes and an unhandled rejection fails the test.
      const firstStep = () => {
        second ??= runMission(store, "m", { ...quiet, host: new FakeHost() });
        second.catch(() => {});
      };
      await runMission(store, "m", { ...quiet, host: new FakeHost(), onStep: firstStep });
      await expect(second).rejects.toThrow(line);
      expect(store.getSlice("m", "a")?.status).toBe("integrated");
      expect(driverHolder(repo)).toBeNull();
      // Under the CLI's own take (a borrow), two loops at once are refused the same way.
      const r = takeDriverLock(repo, { unit: true, slug: null });
      if (!r.ok) throw new Error("expected the lock");
      try {
        let inner: Promise<unknown> | undefined;
        const look = () => {
          inner ??= driveMissions(store, () => ["m"], { ...quiet, host: new FakeHost() });
          inner.catch(() => {});
        };
        await driveMissions(store, () => ["m"], { ...quiet, host: new FakeHost(), onStep: look });
        await expect(inner).rejects.toThrow(line);
        // One after the other is fine, and the owner's lock stays held.
        await driveMissions(store, () => ["m"], { ...quiet, host: new FakeHost() });
        expect(driverHolder(repo)).toMatchObject({ pid: process.pid, unit: true });
      } finally {
        r.lock.release();
      }
      expect(driverHolder(repo)).toBeNull();
    }),
    60_000,
  );

  test(
    "beside another process's lock they throw the refusal line and step nothing",
    withRepo(async (repo, store) => {
      oneSlice(store);
      let holder: Child | undefined;
      try {
        holder = captain(["lock", repo]);
        await until("the lock child", () => (holder as Child).out().includes("ready"));
        const line = `another Captain is driving this repo (pid ${holder.pid})`;
        await expect(runMission(store, "m", { ...quiet, host: new FakeHost() })).rejects.toThrow(line);
        await expect(driveMissions(store, () => ["m"], { ...quiet, host: new FakeHost() })).rejects.toThrow(
          line,
        );
        expect(store.getSlice("m", "a")?.status).toBe("pending");
        expect(store.listUnsettledWorkers("m")).toEqual([]);
      } finally {
        await end(holder);
      }
    }),
    60_000,
  );
});

describe("driverHolder edge cases (N3, N6)", () => {
  test(
    "with /proc/locks unreadable it doesn't throw: a live holder's driver.json is trusted as a manual run, else null",
    withRepo(async (repo) => {
      const none = { procLocks: path.join(repo, "no-such-proc-locks") };
      const r = takeDriverLock(repo, { unit: true, slug: null });
      if (!r.ok) throw new Error("expected the lock");
      try {
        expect(driverHolder(repo, none)).toEqual({
          pid: process.pid,
          unit: false,
          slug: null,
          since: r.lock.holder.since,
        });
      } finally {
        r.lock.release();
      }
      expect(fs.existsSync(driverLockPath(repo))).toBe(true);
      expect(driverHolder(repo, none)).toBeNull();
    }),
  );

  test(
    "a driver.json that lags gives the cautious answer within the short Pi settle",
    withRepo(async (repo) => {
      const r = takeDriverLock(repo, { unit: true, slug: null });
      if (!r.ok) throw new Error("expected the lock");
      try {
        const info = path.join(path.dirname(driverLockPath(repo)), DRIVER_INFO_FILE);
        fs.writeFileSync(info, JSON.stringify({ pid: 1, unit: true, slug: null, since: 1 }));
        const t = performance.now();
        expect(driverHolder(repo, { settleMs: PI_SETTLE_MS })).toEqual({
          pid: process.pid,
          unit: false,
          slug: null,
          since: 0,
        });
        expect(performance.now() - t).toBeLessThan(400);
      } finally {
        r.lock.release();
      }
    }),
  );

  test(
    "a card answer's or resume's wake doesn't block on a lagging driver.json: it waits PI_SETTLE_MS, not 500 ms",
    withRepo(async (repo) => {
      const unitDir = fs.mkdtempSync(path.join(repo, ".units-"));
      const name = "pi-fabric-captain@r.service";
      fs.writeFileSync(path.join(unitDir, name), `ExecStart="/n" "/cli.js" "run" "--unit" "${name}" "/r"\n`);
      const wake = systemdWake({
        run: (file) => ({ status: 0, stdout: file === "systemd-escape" ? `${name}\n` : "", stderr: "" }),
        paths: { unitDir, envFile: path.join(unitDir, "env"), releasesRoot: unitDir },
      });
      const r = takeDriverLock(repo, { unit: true, slug: null });
      if (!r.ok) throw new Error("expected the lock");
      try {
        const info = path.join(path.dirname(driverLockPath(repo)), DRIVER_INFO_FILE);
        fs.writeFileSync(info, JSON.stringify({ pid: 1, unit: true, slug: null, since: 1 }));
        const t = performance.now();
        const woke = wake(repo, "m");
        expect(performance.now() - t).toBeLessThan(400);
        expect(woke.reason).toContain(
          `it waits for another Captain (pid ${process.pid}) and drives m when that one ends`,
        );
      } finally {
        r.lock.release();
      }
    }),
  );

  test(
    "CAPTAIN_DEBUG_DRIVER_LOCK logs the /proc/locks lines when driver.lock exists but nobody holds it",
    withRepo(async (repo) => {
      const r = takeDriverLock(repo, { unit: false, slug: null });
      if (r.ok) r.lock.release();
      const ino = fs.statSync(driverLockPath(repo)).ino;
      const spy = spyOn(console, "error").mockImplementation(() => {});
      const before = process.env.CAPTAIN_DEBUG_DRIVER_LOCK;
      try {
        expect(driverHolder(repo)).toBeNull();
        expect(spy).not.toHaveBeenCalled();
        process.env.CAPTAIN_DEBUG_DRIVER_LOCK = "1";
        expect(driverHolder(repo)).toBeNull();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(String(spy.mock.calls[0]?.[0])).toBe(
          `driver-lock debug: no holder for ${driverLockPath(repo)} (inode ${ino}); /proc/locks lines for it: none`,
        );
      } finally {
        if (before === undefined) delete process.env.CAPTAIN_DEBUG_DRIVER_LOCK;
        else process.env.CAPTAIN_DEBUG_DRIVER_LOCK = before;
        spy.mockRestore();
      }
    }),
  );
});
