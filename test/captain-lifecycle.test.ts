import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CommandRunner } from "../src/captain/service/exec.js";
import { unfinishedMissions } from "../src/captain/service/lifecycle.js";
import { startMission } from "../src/captain/service/start.js";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { BACKUP_INTERVAL_SEC, renderUnit, unitSlug } from "../src/captain/service/unit.js";
import { type CliDeps, main as cliMain } from "../src/cli.js";
import { harness, plan, refusedWith, systemctlCalls } from "./service-harness.js";
import { FakeHost, withRepo } from "./step-fixtures.js";

const NO_ENV_FILE = path.join(os.tmpdir(), `captain-life-no-env-${process.pid}`, "env");
const UNIT = "pi-fabric-captain@srv-repo.service";

/** A fake `systemctl` that records its calls; `fail` makes `disable` fail. */
function fakeSystemctl(fail = false) {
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

describe("service lifecycle: the unit disables itself when its repo has no unfinished missions", () => {
  test("the unit passes run its own name and the 60 s backup interval; the slug stays last", () => {
    const env = { workingDirectory: "/rel", envFile: "/e/env", pathEnv: "/usr/bin:/bin" };
    const text = renderUnit({
      repoRoot: "/srv/repo",
      slug: "m",
      node: "/n",
      releaseDir: "/rel",
      env,
      unit: UNIT,
    });
    const exec = text.split("\n").find((l) => l.startsWith("ExecStart="));
    expect(exec).toBe(
      `ExecStart="/n" "/rel/dist/cli.js" "run" "--unit" "${UNIT}" "--interval" "${BACKUP_INTERVAL_SEC}" "--env-file" "/e/env" "/srv/repo" "m"`,
    );
    expect(unitSlug(text)).toBe("m");
  });

  test(
    "run --unit disables the unit (not --now) once the last mission is done, and exits 0",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const sys = fakeSystemctl();
      const lines: string[] = [];
      const code = await main(["run", "--unit", UNIT, repo, "m"], {
        run: sys.run,
        out: (l) => lines.push(l),
      });
      expect(code).toBe(RUN_EXIT.merged);
      expect(sys.calls).toEqual([["systemctl", "--user", "disable", UNIT]]);
      expect(lines.at(-1)).toBe(`no unfinished missions left; disabled ${UNIT}`);
    }),
  );

  test(
    "run --unit keeps the unit enabled while another mission in the repo is unfinished",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.initMission({ slug: "n", goal: "later" });
      store.addSlice({ missionSlug: "n", id: "x", title: "X", scopeGlobs: ["x/**"] });
      const sys = fakeSystemctl();
      const lines: string[] = [];
      const code = await main(["run", "--unit", UNIT, repo, "m"], {
        run: sys.run,
        out: (l) => lines.push(l),
      });
      expect(code).toBe(RUN_EXIT.merged);
      expect(sys.calls).toEqual([]);
      expect(lines.at(-1)).toBe(`${UNIT} stays enabled: unfinished missions n`);
    }),
  );

  test(
    "a blocked, paused or empty mission is unfinished; completed and aborted ones are not",
    withRepo(async (repo, store) => {
      for (const slug of ["act", "pau", "blk", "com", "abo"]) {
        store.initMission({ slug, goal: "g" });
        store.addSlice({ missionSlug: slug, id: "a", title: "A", scopeGlobs: ["a/**"] });
      }
      store.initMission({ slug: "empty", goal: "no slices left to do" });
      store.meter.pause("pau", "caps", "cap", 1);
      expect(store.claimSlice("blk", "a").ok).toBe(true);
      expect(store.releaseSlice("blk", "a", "stuck", "blocked").ok).toBe(true);
      setStatus(repo, "com", "completed");
      setStatus(repo, "abo", "aborted");
      expect(unfinishedMissions(store)).toEqual(["act", "blk", "empty", "pau"]);
    }),
  );

  test(
    "a failed disable exits RUN_EXIT.error, so the unit restarts and tries again",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const sys = fakeSystemctl(true);
      const errs: string[] = [];
      const code = await main(["run", "--unit", UNIT, repo, "m"], { run: sys.run, err: (l) => errs.push(l) });
      expect(code).toBe(RUN_EXIT.error);
      expect(errs).toEqual([`systemctl --user disable ${UNIT} failed: Failed to connect to bus`]);
    }),
  );

  test(
    "a foreground run without --unit never runs systemctl; a bad unit name is a usage error",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const sys = fakeSystemctl();
      expect(await main(["run", repo, "m"], { run: sys.run, out: () => {} })).toBe(RUN_EXIT.merged);
      for (const bad of ["other.service", "pi-fabric-captain@x/y.service"])
        expect(await main(["run", "--unit", bad, repo, "m"], { run: sys.run, err: () => {} })).toBe(
          RUN_EXIT.error,
        );
      expect(sys.calls).toEqual([]);
    }),
  );

  test(
    "starting a mission after the unit disabled itself enables and starts it again",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const first = await startMission(repo, "m", h.deps);
        expect(first.code).toBe(0);
        // The installed unit hands run its own name, so run can disable it; unitSlug reads it back.
        const installed = fs.readFileSync(first.unitPath ?? "", "utf8");
        const exec = /^ExecStart=(.*)$/m.exec(installed)?.[1] ?? "";
        const words = [...exec.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
          (m[1] ?? "").replace(/\\(.)/g, "$1"),
        );
        setStatus(repo, "m", "completed");
        const sys = fakeSystemctl();
        const unit = systemctlCalls(h).find((c) => c[2] === "enable")?.[3] as string;
        expect(words.slice(2, 6)).toEqual(["run", "--unit", unit, "--interval"]);
        // Ended early with slice a unmerged: run says so (blocked), and the repo has nothing left to drive.
        expect(await main(["run", "--unit", unit, repo, "m"], { run: sys.run, out: () => {} })).toBe(
          RUN_EXIT.blocked,
        );
        expect(sys.calls).toEqual([["systemctl", "--user", "disable", unit]]);

        store.initMission({ slug: "n", goal: "next", caps: { tokens: 1000, minutes: 60 } });
        store.addSlice({ missionSlug: "n", id: "b", title: "B", scopeGlobs: ["b/**"] });
        h.calls.length = 0;
        expect((await startMission(repo, "n", h.deps)).code).toBe(0);
        expect(
          systemctlCalls(h)
            .map((c) => c.slice(2).join(" "))
            .filter((c) => !c.startsWith("is-active")),
        ).toEqual(["daemon-reload", `enable ${unit}`, `reset-failed ${unit}`, `restart ${unit}`]);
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
      const sys = fakeSystemctl();
      const lines: string[] = [];
      const out = (l: string) => lines.push(l);
      expect(await main(["run", repo, "m"], { run: sys.run, out })).toBe(RUN_EXIT.blocked);
      expect(lines).toContain("blocked m: it has no slices to drive");
      expect(await main(["run", "--unit", UNIT, repo, "m"], { run: sys.run, out })).toBe(RUN_EXIT.blocked);
      expect(sys.calls).toEqual([]);
      expect(lines.at(-1)).toBe(`${UNIT} stays enabled: unfinished missions m`);
      // Once its slice is added and merged, the same unit run disables itself.
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      expect(await main(["run", "--unit", UNIT, repo, "m"], { run: sys.run, out })).toBe(RUN_EXIT.merged);
      expect(sys.calls).toEqual([["systemctl", "--user", "disable", UNIT]]);
    }),
  );
});
