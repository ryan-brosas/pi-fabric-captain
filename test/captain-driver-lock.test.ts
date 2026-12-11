import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { driverHolder, takeDriverLock } from "../src/captain/service/driver-lock.js";
import {
  type Child,
  captain,
  end,
  endAll,
  holding,
  missions,
  settle,
  start,
  until,
} from "./driver-lock-harness.js";
import { markStarted, withRepo } from "./step-fixtures.js";

const DIST_LOCK = path.resolve(import.meta.dir, "..", "dist", "captain", "service", "driver-lock.js");

afterEach(endAll);

/** A hash of every file under .pi/captains except the driver lock's own files. */
function snapshot(repo: string): string {
  const h = createHash("sha256");
  const walk = (dir: string) => {
    for (const e of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((x, y) => x.name.localeCompare(y.name))) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && !e.name.startsWith("driver.lock")) h.update(p).update(fs.readFileSync(p));
    }
  };
  walk(path.join(repo, ".pi", "captains"));
  return h.digest("hex");
}

describe("one driver per repo (driver lock)", () => {
  test(
    "a second foreground run is refused with the holder's pid, exits 1 and writes nothing",
    withRepo(async (repo, store) => {
      missions(store);
      let holder: Child | undefined;
      try {
        holder = await holding(repo);
        // Frozen, it still holds the lock and writes nothing, so any change below is the second run's.
        holder.proc.kill("SIGSTOP");
        await settle(200);
        const before = snapshot(repo);
        const second = captain(["fg", repo, "n"]);
        expect(await second.exit).toEqual({ code: 1, signal: null });
        expect(second.err().trim()).toBe(`another Captain is driving this repo (pid ${holder.pid})`);
        expect(second.out()).toBe("");
        expect(snapshot(repo)).toBe(before);
        expect(store.listSlices("n").map((s) => s.status)).toEqual(["pending"]);
      } finally {
        await end(holder);
      }
    }),
    60_000,
  );

  test(
    "a holder killed with SIGKILL frees the lock, and the next run takes it",
    withRepo(async (repo, store) => {
      missions(store);
      let holder: Child | undefined;
      let next: Child | undefined;
      try {
        holder = await holding(repo);
        holder.proc.kill("SIGKILL");
        expect((await holder.exit).signal).toBe("SIGKILL");
        expect(driverHolder(repo)).toBeNull();
        next = captain(["fg", repo, "n"]);
        expect(await next.exit).toEqual({ code: 0, signal: null });
        expect(next.out()).toContain("mission n: 1 integrated");
        expect(next.err()).not.toContain("another Captain");
        expect(driverHolder(repo)).toBeNull();
      } finally {
        await end(holder);
        await end(next);
      }
    }),
    60_000,
  );

  test(
    "run --unit waits while a manual run holds the lock, then takes over when it ends",
    withRepo(async (repo, store) => {
      missions(store);
      // The unit drives n, whose builder never finishes, so it is still driving when the test looks.
      markStarted(store, "n");
      let holder: Child | undefined;
      let unit: Child | undefined;
      try {
        holder = await holding(repo);
        unit = captain(["unit", repo], { b: { hang: true } });
        const waiting = `waiting for the Captain driving this repo (pid ${holder.pid})`;
        await until("the unit's waiting line", () => (unit as Child).out().includes(waiting));
        await settle(500);
        expect(unit.proc.exitCode).toBeNull();
        expect(
          unit
            .out()
            .split("\n")
            .filter((l) => l.startsWith("waiting")),
        ).toEqual([waiting]);
        expect(unit.out()).not.toMatch(/step \d/);
        expect(driverHolder(repo)?.pid).toBe(holder.pid);
        holder.proc.kill("SIGTERM");
        expect((await holder.exit).signal).toBe("SIGTERM");
        await until("the unit's take-over", () => (unit as Child).out().includes("driving this repo now"));
        await until("the unit to step", () => /n step \d+ startWorker b builder/.test((unit as Child).out()));
        expect(driverHolder(repo)).toMatchObject({ pid: unit.pid, unit: true, slug: null });
        // A foreground run is now refused by the unit's pid.
        const late = captain(["fg", repo, "n"]);
        expect(await late.exit).toEqual({ code: 1, signal: null });
        expect(late.err().trim()).toBe(`another Captain is driving this repo (pid ${unit.pid})`);
      } finally {
        await end(holder);
        await end(unit);
      }
    }),
    60_000,
  );

  test(
    "a waiting unit ends on SIGTERM and leaves the holder's lock alone",
    withRepo(async (repo, store) => {
      missions(store);
      let holder: Child | undefined;
      let unit: Child | undefined;
      try {
        holder = await holding(repo);
        unit = captain(["unit", repo]);
        await until("the unit's waiting line", () =>
          (unit as Child).out().includes("waiting for the Captain"),
        );
        unit.proc.kill("SIGTERM");
        expect(await unit.exit).toEqual({ code: null, signal: "SIGTERM" });
        expect(driverHolder(repo)?.pid).toBe(holder.pid);
      } finally {
        await end(holder);
        await end(unit);
      }
    }),
    60_000,
  );

  test(
    "item 4, Q50: once a manual run ends, the waiting unit only watches its mission; it stays yours until start",
    withRepo(async (repo, store) => {
      missions(store);
      let holder: Child | undefined;
      let unit: Child | undefined;
      try {
        // Nobody marked m started. Under 4.5c its manual builder's record made it count; Q50 (the user's
        // changed rule): the manual run marks it manual, so the record doesn't make it the service's.
        expect(store.meter.startedMissions().has("m")).toBe(false);
        holder = await holding(repo);
        expect(store.meter.startedMissions().has("m")).toBe(false);
        expect(store.meter.manualMissions()).toEqual(new Set(["m"]));
        expect(holder.err()).toContain("m is run by hand, so it stays yours");
        expect(store.meter.startedMissions().has("n")).toBe(false);
        unit = captain(["unit", repo], { a: { hang: true } });
        await until("the unit's waiting line", () =>
          (unit as Child).out().includes("waiting for the Captain"),
        );
        // The user presses Ctrl-C on the manual run.
        holder.proc.kill("SIGINT");
        expect((await holder.exit).signal).toBe("SIGINT");
        await until("the unit's take-over", () => (unit as Child).out().includes("driving this repo now"));
        // It steps m only for the worker the manual run left behind (settled here: FakeHost doesn't know it).
        await until("the unit to step m", () => /\bm step \d+ /.test((unit as Child).out()));
        // Then nothing is left for it: m stays yours, so no report on m and no hold on the unit.
        await until("the unit's end", () => (unit as Child).out().includes("no unfinished missions left"));
        const text = (unit as Child).out();
        expect(text).not.toMatch(/^mission m: /m);
        expect(text).not.toMatch(/\bm step \d+ (fail|escalate|claim|startWorker|verify|merge|complete) /);
        expect(text).toMatch(/\bm step \d+ settle a builder failed /);
        expect(store.getSlice("m", "a")?.status).toBe("in_progress");
        expect(store.meter.startedMissions().has("m")).toBe(false);
        expect((unit as Child).out()).not.toMatch(/\bn step \d+ /);
        if (process.env.CAPTAIN_SHOW_ITEM4) console.log((unit as Child).out());
      } finally {
        await end(holder);
        await end(unit);
      }
    }),
    60_000,
  );

  test(
    "two different repos never block each other",
    withRepo(async (repoA, storeA) => {
      missions(storeA);
      await withRepo(async (repoB, storeB) => {
        missions(storeB);
        let holder: Child | undefined;
        try {
          holder = await holding(repoA);
          const other = captain(["fg", repoB, "n"]);
          expect(await other.exit).toEqual({ code: 0, signal: null });
          expect(other.out()).toContain("mission n: 1 integrated");
          expect(driverHolder(repoA)?.pid).toBe(holder.pid);
        } finally {
          await end(holder);
        }
      })();
    }),
    60_000,
  );

  test(
    "the lock survives garbage collection, and the holder's own driverHolder, second take and withDriverLock (N1)",
    withRepo(async (repo) => {
      const holder = captain(["lock", repo]);
      try {
        // The child took the lock, then called driverHolder, a second takeDriverLock (refused) and an empty
        // withDriverLock on it, then dropped every reference and forced GC (test/fixtures/driver-child.ts).
        await until("the lock child", () => holder.out().includes("ready"));
        await settle(300);
        expect(driverHolder(repo)?.pid).toBe(holder.pid);
        const r = takeDriverLock(repo, { unit: false, slug: null });
        expect(r.ok).toBe(false);
        expect(r.ok ? null : r.holder?.pid).toBe(holder.pid);
      } finally {
        await end(holder);
      }
      const after = takeDriverLock(repo, { unit: false, slug: null });
      expect(after.ok).toBe(true);
      if (after.ok) after.lock.release();
    }),
    60_000,
  );

  test(
    "a lock held under Node refuses a run under Bun (dist build)",
    withRepo(async (repo, store) => {
      missions(store);
      const script = `import(${JSON.stringify(DIST_LOCK)}).then((m) => { const r = m.takeDriverLock(${JSON.stringify(repo)}, { unit: false, slug: "m" }); globalThis.keep = r; console.log(r.ok ? "ready" : "refused"); setInterval(() => {}, 1000); });`;
      const node = start("node", ["-e", script]);
      try {
        await until("the node holder", () => node.out().includes("ready"));
        const second = captain(["fg", repo, "n"]);
        expect(await second.exit).toEqual({ code: 1, signal: null });
        expect(second.err().trim()).toBe(`another Captain is driving this repo (pid ${node.pid})`);
      } finally {
        await end(node);
      }
    }),
    60_000,
  );

  test("every call that steps missions or writes merges goes through a driver-locked path", () => {
    const src = path.resolve(import.meta.dir, "..", "src");
    const walk = (d: string): string[] =>
      fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(d, e.name);
        return e.isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
      });
    const names = [
      "runStep",
      "runMission",
      "driveMissions",
      "driveRepo",
      "recoverMerges",
      "integrateSlice",
      "applyRebase",
      "rebaseSlice",
      "prepareSliceWorktree",
    ];
    const callers: Record<string, string[]> = Object.fromEntries(names.map((n) => [n, []]));
    for (const file of walk(src)) {
      const text = fs.readFileSync(file, "utf8");
      for (const n of names)
        if (new RegExp(`(?<!function )\\b${n}\\(`).test(text)) callers[n]?.push(path.relative(src, file));
    }
    // readdir order differs between filesystems (ext4's hash seed, tmpfs): compare sorted lists (re-check MF1).
    for (const n of names) callers[n]?.sort();
    // runMission and driveMissions take the lock themselves (withDriverLock), and run and run --unit hold it
    // from before their first step. runStep is unlocked: only driveMissions may call it. Merge recovery
    // (4.2b, at step start), the merge, the rebase and the slice worktree run only inside runStep. A new caller must hold the lock
    // and be added here on purpose.
    expect(callers).toEqual({
      runStep: ["captain/step/drive.ts"],
      runMission: ["cli.ts"],
      driveMissions: ["captain/service/lifecycle.ts"],
      driveRepo: ["cli.ts"],
      recoverMerges: ["captain/step/runner.ts"],
      integrateSlice: ["captain/step/runner.ts"],
      applyRebase: ["captain/step/runner.ts"],
      rebaseSlice: ["captain/step/rebase-apply.ts"],
      prepareSliceWorktree: ["captain/step/runner.ts"],
    });
  });
});
