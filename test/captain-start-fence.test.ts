import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CommandRunner } from "../src/captain/service/exec.js";
import { startMission } from "../src/captain/service/start.js";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { main } from "./cli-harness.js";
import { harness, installedThenChanged, plan, systemctlCalls } from "./service-harness.js";
import { FakeHost, withRepo } from "./step-fixtures.js";

const NO_ENV_FILE = path.join(os.tmpdir(), `captain-start-fence-no-env-${process.pid}`, "env");
const REFUSED = "Captain controls are refused inside a Captain mission folder";
const STILL_MARKED = "mission m is still marked started:";

/** A slice worktree folder under the repo's fenced `.pi/captains/`: a Captain worker's own cwd. */
function workerCwd(repo: string): string {
  const dir = path.join(repo, ".pi", "captains", "m", "worktrees", "a");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function eventCount(repo: string): number {
  const db = new DatabaseSync(path.join(repo, ".pi", "captains", "captain.sqlite"), { readOnly: true });
  try {
    return Number((db.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n);
  } finally {
    db.close();
  }
}

function systemctl() {
  const calls: string[] = [];
  const run: CommandRunner = (_file, args) => {
    calls.push(args.join(" "));
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
}

describe("re-check N2: the CLI's start and run refuse a Captain mission folder", () => {
  test(
    "start from a worker's cwd exits 1 with the guard's message, writes no event and runs nothing; from the repo root it starts",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      const lines: string[] = [];
      const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
      try {
        const before = eventCount(repo);
        const code = await main(["start", repo, "m", "--yes"], {
          start: h.deps,
          cwd: workerCwd(repo),
          ...io,
        });
        expect(code).toBe(1);
        expect(lines.join("\n")).toContain(REFUSED);
        expect(lines.join("\n")).not.toContain(STILL_MARKED);
        expect(h.calls).toEqual([]);
        expect(systemctlCalls(h)).toEqual([]);
        expect(eventCount(repo)).toBe(before);
        expect(store.meter.startedMissions().has("m")).toBe(false);
        expect(fs.existsSync(h.deps.paths.unitDir)).toBe(false);

        expect(await main(["start", repo, "m", "--yes"], { start: h.deps, cwd: repo, ...io })).toBe(0);
        expect(store.meter.startedMissions().has("m")).toBe(true);
        expect(systemctlCalls(h).length).toBeGreaterThan(0);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "run <repo> <slug> from a worker's cwd exits blocked and steps nothing; from the repo root it steps",
    withRepo(async (repo, store) => {
      plan(store);
      const lines: string[] = [];
      const deps = {
        envFile: NO_ENV_FILE,
        wait: async () => {},
        out: (l: string) => lines.push(l),
        err: (l: string) => lines.push(l),
      };
      const host = new FakeHost();
      const before = eventCount(repo);
      expect(await main(["run", repo, "m"], { ...deps, host, cwd: workerCwd(repo) })).toBe(RUN_EXIT.blocked);
      expect(lines.join("\n")).toContain(REFUSED);
      expect(host.started).toEqual([]);
      expect(eventCount(repo)).toBe(before);
      lines.length = 0;
      await main(["run", repo, "m"], { ...deps, host, cwd: repo });
      expect(lines.join("\n")).not.toContain(REFUSED);
      expect(host.started.length).toBeGreaterThan(0);
    }),
  );

  test(
    "run --unit from a worker's cwd exits blocked with no systemctl call; from the release folder it drives",
    withRepo(async (repo, store) => {
      plan(store);
      const unit = "pi-fabric-captain@srv-repo.service";
      const lines: string[] = [];
      const sys = systemctl();
      const host = new FakeHost();
      const deps = {
        host,
        run: sys.run,
        envFile: NO_ENV_FILE,
        wait: async () => {},
        out: (l: string) => lines.push(l),
        err: (l: string) => lines.push(l),
      };
      const args = ["run", "--unit", unit, repo];
      expect(await main(args, { ...deps, cwd: workerCwd(repo) })).toBe(RUN_EXIT.blocked);
      expect(lines.join("\n")).toContain(REFUSED);
      expect(sys.calls).toEqual([]);
      lines.length = 0;
      expect(await main(args, { ...deps, cwd: os.tmpdir() })).toBe(RUN_EXIT.merged);
      expect(lines.join("\n")).not.toContain(REFUSED);
      expect(sys.calls).toEqual([`--user disable ${unit}`]);
    }),
  );
});

describe("re-check N1: a start that fails after marking says the mission stays marked", () => {
  test(
    "systemctl enable fails on a new unit: exit 2, the mark stays, and the line says how to stop it",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      const base = h.deps.run;
      h.deps.run = (file, args, opts) =>
        file === "systemctl" && args[1] === "enable"
          ? { status: 1, stdout: "", stderr: "Failed to enable unit" }
          : base(file, args, opts);
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(store.meter.startedMissions().has("m")).toBe(true);
        const text = h.lines.join("\n");
        expect(text).toContain("systemctl --user enable");
        expect(text).toContain(STILL_MARKED);
        expect(text).toContain("drives it the next time it runs");
        expect(text).toContain("captain.pause or /captain pause m");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "a failing restart rolls back to the old unit: exit 2, the mark stays, and the line says the unit drives it",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        await installedThenChanged(h, repo);
        // Only the rollback start under test may leave the mark; drop the one the install wrote.
        const db = new DatabaseSync(path.join(repo, ".pi", "captains", "captain.sqlite"));
        db.prepare("DELETE FROM events WHERE kind = 'mission.started'").run();
        db.close();
        expect(store.meter.startedMissions().has("m")).toBe(false);
        h.state.active = true;
        h.lines.length = 0;
        const base = h.deps.run;
        h.deps.run = (file, args, opts) =>
          file === "systemctl" && args[1] === "restart"
            ? { status: 1, stdout: "", stderr: "Job restart failed" }
            : base(file, args, opts);
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(r.unitState).toBe("running");
        expect(store.meter.startedMissions().has("m")).toBe(true);
        const text = h.lines.join("\n");
        expect(text).toContain("is running again on its old unit");
        expect(text).toContain(STILL_MARKED);
        expect(text).toContain("captain.pause or /captain pause m");
      } finally {
        h.cleanup();
      }
    }),
  );
});
