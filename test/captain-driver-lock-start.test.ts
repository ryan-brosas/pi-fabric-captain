import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { answerCard } from "../src/captain/cards.js";
import { resumeFromPi } from "../src/captain/provider-control.js";
import { driverHolder } from "../src/captain/service/driver-lock.js";
import { serviceDrives, unfinishedMissions } from "../src/captain/service/lifecycle.js";
import type { CommandRunner } from "../src/captain/service/exec.js";
import { startFromPi } from "../src/captain/service/pi-start.js";
import { startMission } from "../src/captain/service/start.js";
import { runMission } from "../src/captain/step/drive.js";
import { systemdWake } from "../src/captain/service/wake.js";
import { type Child, captain, end, endAll, holding, until } from "./driver-lock-harness.js";
import { halfMade, harness, plan, systemctlCalls } from "./service-harness.js";
import { FakeHost, FakeJudge, fast, markStarted, withRepo } from "./step-fixtures.js";

afterEach(endAll);

const UNIT = "pi-fabric-captain@r.service";

/** systemctl and systemd-escape stubbed, every call kept; an installed `run --unit` unit file in a temp dir. */
function unitWake() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-wake-"));
  const calls: string[][] = [];
  const run: CommandRunner = (file, args) => {
    calls.push([file, ...args]);
    return { status: 0, stdout: file === "systemd-escape" ? `${UNIT}\n` : "", stderr: "" };
  };
  fs.writeFileSync(path.join(dir, UNIT), `ExecStart="/n" "/cli.js" "run" "--unit" "${UNIT}" "/r"\n`);
  const wake = systemdWake({
    run,
    paths: { unitDir: dir, envFile: path.join(dir, "env"), releasesRoot: dir },
  });
  const started = () => calls.filter((c) => c[0] === "systemctl" && c.includes("start")).length;
  return { wake, started, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe("start, card answers and resume beside a manual run (Q48 A)", () => {
  test(
    "start goes ahead: it marks the mission, starts the unit, which waits, and leaves half-made worktrees to the manual run (N4)",
    withRepo(async (repo, store) => {
      plan(store);
      store.initMission({ slug: "n", goal: "next" });
      store.addSlice({ missionSlug: "n", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const dir = halfMade(repo);
      const h = harness();
      let holder: Child | undefined;
      let unit: Child | undefined;
      try {
        // Nobody drives the repo when start looks; the manual run starts while start waits at its y/N.
        expect(driverHolder(repo)).toBeNull();
        h.deps.yes = false;
        h.deps.confirm = async () => {
          holder = await holding(repo, "n", { b: { hang: true } });
          return true;
        };
        const r = await startMission(repo, "m", h.deps);
        const pid = (holder as Child).pid;
        expect(r.refusals).toEqual([]);
        expect(r.code).toBe(0);
        expect(r.recovered).toEqual([]);
        expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("partial");
        expect(h.lines).toContain(
          `another Captain (a manual run, pid ${pid}) is driving this repo, so half-made worktrees were left alone; the driver that holds the lock owns them`,
        );
        expect(h.lines.at(-1)).toBe(
          `the service will start driving m when the manual run (pid ${pid}) ends.`,
        );
        // A new unit file: start's last systemctl step is restart, which starts it.
        expect(systemctlCalls(h).some((c) => c.includes("start") || c.includes("restart"))).toBe(true);
        expect(store.meter.startedMissions().has("m")).toBe(true);
        // The unit start launched (a real `run --unit` here) waits for the manual run.
        unit = captain(["unit", repo]);
        const waiting = `waiting for the Captain driving this repo (pid ${pid})`;
        await until("the unit's waiting line", () => (unit as Child).out().includes(waiting));
        expect((unit as Child).out()).not.toMatch(/step \d/);
        // Pi's start: the same, and its message is that line.
        const pi = await startFromPi({ repo, slug: "m", yes: true, overrides: h.deps });
        expect(pi.started).toBe(true);
        expect(pi.message).toBe(`the service will start driving m when the manual run (pid ${pid}) ends.`);
        expect(fs.existsSync(path.join(dir, "README.md"))).toBe(true);
      } finally {
        await end(holder);
        await end(unit);
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "with the unit holding the lock, start goes ahead as before and names no manual run",
    withRepo(async (repo, store) => {
      plan(store);
      store.initMission({ slug: "u", goal: "unit" });
      store.addSlice({ missionSlug: "u", id: "c", title: "C", scopeGlobs: ["c/**"] });
      markStarted(store, "u");
      const h = harness();
      let unit: Child | undefined;
      try {
        unit = captain(["unit", repo], { c: { hang: true } });
        await until("the unit's builder", () => / startWorker c builder /.test((unit as Child).out()));
        expect(driverHolder(repo)).toMatchObject({ pid: unit.pid, unit: true, slug: null });
        const ok = await startMission(repo, "m", h.deps);
        expect(ok.refusals).toEqual([]);
        expect(ok.code).toBe(0);
        expect(systemctlCalls(h).some((c) => c.includes("start") || c.includes("restart"))).toBe(true);
        expect(h.lines.at(-1)).toMatch(/^started .* it drives every started mission of the repo$/);
        expect(h.lines.join("\n")).not.toContain("manual run");
      } finally {
        await end(unit);
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "a card answer's or resume's wake starts the unit beside a manual run and says who drives the mission",
    withRepo(async (repo, store) => {
      plan(store);
      store.initMission({ slug: "n", goal: "next" });
      store.addSlice({ missionSlug: "n", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const w = unitWake();
      let holder: Child | undefined;
      try {
        holder = await holding(repo, "n", { b: { hang: true } });
        const pid = holder.pid;
        // Same mission as the manual run: it drives it now.
        expect(w.wake(repo, "n")).toEqual({
          woke: true,
          unit: UNIT,
          reason: `started ${UNIT} (a no-op if it was running); the manual run (pid ${pid}) drives n now and picks this up itself, and the service waits until it ends`,
        });
        // Another mission: the service drives it once the manual run ends.
        const other = `started ${UNIT} (a no-op if it was running); it waits for the manual run (pid ${pid}) of mission n and drives m when that run ends`;
        expect(w.wake(repo, "m")).toEqual({ woke: true, unit: UNIT, reason: other });
        expect(w.started()).toBe(2);
        // Resume goes through the same wake (cards.ts's answerCard does too); m counts as started here.
        markStarted(store, "m");
        store.meter.pause("m", "pi", "test", 1, "test");
        const resumed = resumeFromPi(store, "m", "test", "go on", w.wake);
        expect(resumed.resumed).toBe(true);
        expect(resumed.message).toContain(`Service: ${other}.`);
        expect(w.started()).toBe(3);
        await end(holder);
        expect(w.wake(repo, "m").reason).toBe(`started ${UNIT} (a no-op if it was running)`);
      } finally {
        await end(holder);
        w.cleanup();
      }
    }),
    60_000,
  );
});

describe("the wake's note follows the unit's own mission rule (re-check N1)", () => {
  test(
    "a resumed mission the unit won't drive says to run start; once started, it says the service drives it after the manual run (P5)",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.initMission({ slug: "n", goal: "g" });
      store.addSlice({ missionSlug: "n", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const w = unitWake();
      let holder: Child | undefined;
      try {
        holder = await holding(repo, "m");
        const pid = holder.pid;
        // Pi pauses n before anyone started it, then resumes it: no mission.started, no workers.
        expect(store.meter.pause("n", "pi", "hold", 1, "me")).toBe(true);
        const r = resumeFromPi(store, "n", "me", "go", w.wake);
        expect(serviceDrives(store, "n")).toBe(false);
        expect(unfinishedMissions(store)).not.toContain("n");
        expect(r.wake?.reason).toBe(
          `started ${UNIT} (a no-op if it was running); run start n to have the service drive it`,
        );
        // Started, the same resume says the unit drives n once the manual run of m ends.
        markStarted(store, "n");
        expect(store.meter.pause("n", "pi", "hold", 3, "me")).toBe(true);
        const again = resumeFromPi(store, "n", "me", "go", w.wake);
        expect(serviceDrives(store, "n")).toBe(true);
        expect(again.wake?.reason).toBe(
          `started ${UNIT} (a no-op if it was running); it waits for the manual run (pid ${pid}) of mission m and drives n when that run ends`,
        );
      } finally {
        await end(holder);
        w.cleanup();
      }
    }),
    60_000,
  );

  test(
    "a card answer passes the wake that same rule",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Cards" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const host = new FakeHost({ a: { builder: "failed" } });
      const judge = new FakeJudge([{ answer: "retry" }]);
      await runMission(store, "m", { host, judge, ...fast, wait: async () => {} });
      const card = store.cards.open("m")[0];
      if (!card) throw new Error("expected a card");
      const seen: (boolean | undefined)[] = [];
      const wake = (_root: string, _slug: string, drives?: boolean) => {
        seen.push(drives);
        return { woke: true, unit: UNIT, reason: "ok" };
      };
      const input = { slug: "m", cardId: card.id, option: "retry", answeredBy: "t", via: "cli" as const };
      expect(answerCard(store, input, wake).ok).toBe(true);
      expect(seen).toEqual([serviceDrives(store, "m")]);
      expect(seen).toEqual([true]);
    }),
    60_000,
  );
});
