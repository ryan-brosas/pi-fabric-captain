import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CommandRunner } from "../src/captain/service/exec.js";
import { combineExits, missionExit, unfinishedMissions } from "../src/captain/service/lifecycle.js";
import { startMission } from "../src/captain/service/start.js";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { BACKUP_INTERVAL_SEC, renderUnit } from "../src/captain/service/unit.js";
import type { CliDeps } from "../src/cli.js";
import { main as cliMain } from "./cli-harness.js";
import { harness, plan, refusedWith, systemctlCalls } from "./service-harness.js";
import { FakeHost, markStarted, withRepo } from "./step-fixtures.js";

const NO_ENV_FILE = path.join(os.tmpdir(), `captain-life-no-env-${process.pid}`, "env");
const UNIT = "pi-fabric-captain@srv-repo.service";

/** A fake `systemctl` that records its calls; `fail` makes `disable` fail. */
export function fakeSystemctl(fail = false) {
  const calls: string[][] = [];
  const run: CommandRunner = (file, args) => {
    calls.push([file, ...args]);
    if (fail && args.includes("disable"))
      return { status: 1, stdout: "", stderr: "Failed to connect to bus" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
}

function setStatus(repo: string, slug: string, status: "completed" | "aborted"): void {
  const db = new DatabaseSync(path.join(repo, ".pi", "captains", "captain.sqlite"));
  db.prepare("UPDATE missions SET status = ? WHERE slug = ?").run(status, slug);
  db.close();
}

const main = (argv: readonly string[], deps: CliDeps) =>
  cliMain(argv, { envFile: NO_ENV_FILE, host: new FakeHost(), wait: async () => {}, ...deps });

const addMission = (store: import("../src/captain/store.js").CaptainStore, slug: string) => {
  store.initMission({ slug, goal: "g" });
  store.addSlice({ missionSlug: slug, id: "a", title: "A", scopeGlobs: ["a/**"] });
  markStarted(store, slug);
};

describe("service lifecycle: the unit disables itself when its repo has no unfinished missions", () => {
  test("the unit passes run its own name, the 60 s backup interval and the repo, and no slug", () => {
    const env = { workingDirectory: "/rel", envFile: "/e/env", pathEnv: "/usr/bin:/bin" };
    const text = renderUnit({ repoRoot: "/srv/repo", node: "/n", releaseDir: "/rel", env, unit: UNIT });
    const exec = text.split("\n").find((l) => l.startsWith("ExecStart="));
    expect(exec).toBe(
      `ExecStart="/n" "/rel/dist/cli.js" "run" "--unit" "${UNIT}" "--interval" "${BACKUP_INTERVAL_SEC}" "--env-file" "/e/env" "/srv/repo"`,
    );
  });

  test(
    "run --unit disables the unit (not --now) once the last mission is done, and exits 0",
    withRepo(async (repo, store) => {
      addMission(store, "m");
      const sys = fakeSystemctl();
      const lines: string[] = [];
      const code = await main(["run", "--unit", UNIT, repo], { run: sys.run, out: (l) => lines.push(l) });
      expect(code).toBe(RUN_EXIT.merged);
      expect(sys.calls).toEqual([["systemctl", "--user", "disable", UNIT]]);
      expect(lines).toContain("mission m: 1 integrated");
      expect(lines.at(-1)).toBe(`no unfinished missions left; disabled ${UNIT}`);
    }),
  );

  test(
    "a blocked, paused or empty mission is unfinished; completed and aborted ones are not",
    withRepo(async (repo, store) => {
      for (const slug of ["act", "pau", "blk", "com", "abo"]) addMission(store, slug);
      store.initMission({ slug: "empty", goal: "no slices left to do" });
      markStarted(store, "empty");
      // Created (by Pi's mission_init) but never started: not the service's until start runs for it.
      store.initMission({ slug: "unstarted", goal: "never started" });
      store.addSlice({ missionSlug: "unstarted", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.meter.pause("pau", "caps", "cap", 1);
      expect(store.claimSlice("blk", "a").ok).toBe(true);
      expect(store.releaseSlice("blk", "a", "stuck", "blocked").ok).toBe(true);
      setStatus(repo, "com", "completed");
      setStatus(repo, "abo", "aborted");
      expect(unfinishedMissions(store)).toEqual(["act", "blk", "empty", "pau"]);
    }),
  );

  test(
    "a slice dropped from a card counts as accepted: its mission is finished once the rest merged (4.2b x 4.5c)",
    withRepo(async (repo, store) => {
      addMission(store, "m");
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const db = new DatabaseSync(path.join(repo, ".pi", "captains", "captain.sqlite"));
      db.exec(
        "UPDATE slices SET status = 'integrated' WHERE id = 'a'; UPDATE slices SET status = 'dropped' WHERE id = 'b'",
      );
      db.close();
      expect(unfinishedMissions(store)).toEqual([]);
      const lines: string[] = [];
      expect(missionExit(store, "m", (l) => lines.push(l))).toBe(RUN_EXIT.merged);
    }),
  );

  test("the unit's exit: blocked if any mission is, else paused if any is, else merged", () => {
    const { merged, blocked, paused } = RUN_EXIT;
    expect(combineExits([])).toBe(merged);
    expect(combineExits([merged, merged])).toBe(merged);
    expect(combineExits([merged, paused])).toBe(paused);
    expect(combineExits([paused, blocked, merged])).toBe(blocked);
    expect(combineExits([blocked])).toBe(blocked);
  });

  test(
    "a failed disable exits RUN_EXIT.error, so the unit restarts and tries again",
    withRepo(async (repo, store) => {
      addMission(store, "m");
      const sys = fakeSystemctl(true);
      const errs: string[] = [];
      const code = await main(["run", "--unit", UNIT, repo], {
        run: sys.run,
        out: () => {},
        err: (l) => errs.push(l),
      });
      expect(code).toBe(RUN_EXIT.error);
      expect(errs).toEqual([`systemctl --user disable ${UNIT} failed: Failed to connect to bus`]);
    }),
  );

  test(
    "a foreground run never runs systemctl; usage: --unit takes no slug, a foreground run needs one, a bad unit name fails",
    withRepo(async (repo, store) => {
      addMission(store, "m");
      const sys = fakeSystemctl();
      expect(await main(["run", repo, "m"], { run: sys.run, out: () => {} })).toBe(RUN_EXIT.merged);
      const bad = [
        ["run", "--unit", "other.service", repo],
        ["run", "--unit", "pi-fabric-captain@x/y.service", repo],
        ["run", "--unit", UNIT, repo, "m"],
        ["run", repo],
      ];
      for (const argv of bad) {
        const errs: string[] = [];
        expect(await main(argv, { run: sys.run, err: (l) => errs.push(l) })).toBe(RUN_EXIT.error);
        expect(errs[0]).toContain(
          "pi-fabric-captain run --unit <name> [--env-file <path>] [--interval <seconds>] <repo>",
        );
      }
      expect(sys.calls).toEqual([]);
    }),
  );

  test(
    "starting a mission after the unit disabled itself enables it again; the unchanged unit is started, not restarted",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const first = await startMission(repo, "m", h.deps);
        expect(first.code).toBe(0);
        // The installed unit hands run its own name and the repo, so run can drive the repo and disable it.
        const installed = fs.readFileSync(first.unitPath ?? "", "utf8");
        const exec = /^ExecStart=(.*)$/m.exec(installed)?.[1] ?? "";
        const words = [...exec.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
          (m[1] ?? "").replace(/\\(.)/g, "$1"),
        );
        setStatus(repo, "m", "completed");
        const sys = fakeSystemctl();
        const unit = systemctlCalls(h).find((c) => c[2] === "enable")?.[3] as string;
        expect(words.slice(2, 6)).toEqual(["run", "--unit", unit, "--interval"]);
        expect(words.at(-1)).toBe(fs.realpathSync(repo));
        // m ended early: the repo has nothing left to drive.
        expect(await main(["run", "--unit", unit, repo], { run: sys.run, out: () => {} })).toBe(
          RUN_EXIT.merged,
        );
        expect(sys.calls).toEqual([["systemctl", "--user", "disable", unit]]);

        store.initMission({ slug: "n", goal: "next", caps: { tokens: 1000, minutes: 60 } });
        store.addSlice({ missionSlug: "n", id: "b", title: "B", scopeGlobs: ["b/**"] });
        h.calls.length = 0;
        expect((await startMission(repo, "n", h.deps)).code).toBe(0);
        expect(fs.readFileSync(first.unitPath ?? "", "utf8")).toBe(installed);
        expect(
          systemctlCalls(h)
            .map((c) => c.slice(2).join(" "))
            .filter((c) => !c.startsWith("is-active")),
        ).toEqual(["daemon-reload", `enable ${unit}`, `reset-failed ${unit}`, `start ${unit}`]);
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("review M2: an empty mission is never finished or merged", () => {
  test(
    "pre-flight refuses a mission with no slices (no-slices); nothing is written and systemctl never runs",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g", caps: { tokens: 1000, minutes: 60 } });
      const h = harness();
      try {
        const r = await refusedWith(h, repo, "no-slices");
        expect(r.refusals.find((x) => x.rule === "no-slices")?.reason).toBe(
          "mission m has no slices; add its slices, then start it",
        );
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "run on an empty mission exits blocked, not merged, and says why; under the unit it stays enabled",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      markStarted(store, "m");
      const sys = fakeSystemctl();
      const lines: string[] = [];
      const out = (l: string) => lines.push(l);
      expect(await main(["run", repo, "m"], { run: sys.run, out })).toBe(RUN_EXIT.blocked);
      expect(lines).toContain("blocked m: it has no slices to drive");
      expect(await main(["run", "--unit", UNIT, repo], { run: sys.run, out })).toBe(RUN_EXIT.blocked);
      expect(sys.calls).toEqual([]);
      expect(lines.at(-1)).toBe(`${UNIT} stays enabled: unfinished missions m`);
      // Once its slice is added, the same unit run drives it, merges it and disables itself.
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      expect(await main(["run", "--unit", UNIT, repo], { run: sys.run, out })).toBe(RUN_EXIT.merged);
      expect(sys.calls).toEqual([["systemctl", "--user", "disable", UNIT]]);
    }),
  );
});
