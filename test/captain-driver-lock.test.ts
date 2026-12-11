import { describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resumeFromPi } from "../src/captain/provider-control.js";
import { driverHolder, takeDriverLock } from "../src/captain/service/driver-lock.js";
import { startFromPi } from "../src/captain/service/pi-start.js";
import { startMission } from "../src/captain/service/start.js";
import type { CaptainStore } from "../src/captain/store.js";
import { harness, plan, refusedWith, systemctlCalls } from "./service-harness.js";
import { markStarted, type Plan, withRepo } from "./step-fixtures.js";

const CHILD = path.join(import.meta.dir, "fixtures", "driver-child.ts");
const DIST_LOCK = path.resolve(import.meta.dir, "..", "dist", "captain", "service", "driver-lock.js");

/** One real separate process, with its output so far and how it ended. */
interface Child {
  proc: ChildProcess;
  pid: number;
  out: () => string;
  err: () => string;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function start(file: string, args: string[], env: Record<string, string> = {}): Child {
  const proc = spawn(file, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  proc.stdout?.on("data", (d) => {
    out += String(d);
  });
  proc.stderr?.on("data", (d) => {
    err += String(d);
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    proc.on("exit", (code, signal) => resolve({ code, signal })),
  );
  return { proc, pid: proc.pid ?? -1, out: () => out, err: () => err, exit };
}

/** `fg <repo> <slug>`, `unit <repo>` or `lock <repo>` in its own bun process (test/fixtures/driver-child.ts). */
const captain = (args: string[], plans: Record<string, Plan> = {}) =>
  start(process.execPath, [CHILD, ...args], { CAPTAIN_TEST_PLANS: JSON.stringify(plans) });

async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Kills a child that is still running and waits for it. */
async function end(child: Child | undefined, signal: NodeJS.Signals = "SIGKILL") {
  if (!child) return;
  if (child.proc.exitCode === null && child.proc.signalCode === null) child.proc.kill(signal);
  await child.exit;
}

/** Mission m with slice a whose builder never finishes (the holder stays busy), and mission n with slice b. */
const HANG = { a: { hang: true } };
function missions(store: CaptainStore): void {
  store.initMission({ slug: "m", goal: "held", caps: { tokens: 1000, minutes: 60 } });
  store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
  store.initMission({ slug: "n", goal: "next" });
  store.addSlice({ missionSlug: "n", id: "b", title: "B", scopeGlobs: ["b/**"] });
}

/** A foreground run of m that holds the lock with a builder that never finishes. */
async function holding(repo: string, slug = "m"): Promise<Child> {
  const holder = captain(["fg", repo, slug], HANG);
  await until("the holder's builder", () => / startWorker [ab] builder /.test(holder.out()));
  expect(driverHolder(repo)).toMatchObject({ pid: holder.pid, unit: false, slug });
  return holder;
}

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
      const holder = await holding(repo);
      holder.proc.kill("SIGKILL");
      expect((await holder.exit).signal).toBe("SIGKILL");
      expect(driverHolder(repo)).toBeNull();
      const next = captain(["fg", repo, "n"]);
      expect(await next.exit).toEqual({ code: 0, signal: null });
      expect(next.out()).toContain("mission n: 1 integrated");
      expect(next.err()).not.toContain("another Captain");
      expect(driverHolder(repo)).toBeNull();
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
    "Pi start and resume don't start the unit while a manual run holds the lock; a unit holder doesn't block start",
    withRepo(async (repo, store) => {
      plan(store);
      store.initMission({ slug: "n", goal: "next" });
      store.addSlice({ missionSlug: "n", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const h = harness();
      let holder: Child | undefined;
      let unit: Child | undefined;
      try {
        holder = captain(["fg", repo, "n"], { b: { hang: true } });
        await until("the holder's builder", () => / startWorker b builder /.test((holder as Child).out()));
        const r = await refusedWith(h, repo, "manual-run");
        expect(r.refusals[0]?.reason).toContain(
          `another Captain is driving this repo (pid ${holder.pid}), a manual run of mission n`,
        );
        const pi = await startFromPi({ repo, slug: "m", yes: true, overrides: h.deps });
        expect(pi.started).toBe(false);
        expect(pi.message).toContain(`manual-run: another Captain is driving this repo (pid ${holder.pid})`);
        expect(systemctlCalls(h)).toEqual([]);
        store.meter.pause("m", "pi", "test", 1, "test");
        const resumed = resumeFromPi(store, "m", "test", "go on");
        expect(resumed.resumed).toBe(true);
        expect(resumed.message).toContain(
          `A manual Captain run (pid ${holder.pid}) drives this repo: it drives only mission n; start m once it ends.`,
        );
        await end(holder);
        expect(driverHolder(repo)).toBeNull();
        store.meter.pause("m", "pi", "test", 2, "test");
        expect(resumeFromPi(store, "m", "test", "go on").message).toContain("start it again");
        // The unit holding the lock is the repo's own driver: start goes ahead (a restart replaces it).
        // A fresh mission u (n's builder died with the holder, so n would block and end the unit).
        store.initMission({ slug: "u", goal: "unit" });
        store.addSlice({ missionSlug: "u", id: "c", title: "C", scopeGlobs: ["c/**"] });
        markStarted(store, "u");
        unit = captain(["unit", repo], { c: { hang: true } });
        await until("the unit's builder", () => / startWorker c builder /.test((unit as Child).out()));
        expect(driverHolder(repo)).toMatchObject({ pid: unit.pid, unit: true, slug: null });
        const ok = await startMission(repo, "m", h.deps);
        expect(ok.refusals).toEqual([]);
        expect(ok.code).toBe(0);
        expect(systemctlCalls(h).some((c) => c.includes("start") || c.includes("restart"))).toBe(true);
      } finally {
        await end(holder);
        await end(unit);
        h.cleanup();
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
    "the lock survives garbage collection of its handle (Bun closes a collected DatabaseSync)",
    withRepo(async (repo) => {
      const holder = captain(["lock", repo]);
      try {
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

  test("only the CLI's run and the unit's driveRepo step missions outside the step loop itself", () => {
    const src = path.resolve(import.meta.dir, "..", "src");
    const walk = (d: string): string[] =>
      fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(d, e.name);
        return e.isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
      });
    const callers = walk(src)
      .filter((f) => !f.includes(`${path.sep}step${path.sep}`))
      .filter((f) => /\b(runStep|driveMissions|runMission|driveRepo)\(/.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(src, f));
    // Each new caller must take the driver lock first (cli.ts lockRepo) and be added here.
    expect(callers.sort()).toEqual(["captain/service/lifecycle.ts", "cli.ts"]);
  });
});
