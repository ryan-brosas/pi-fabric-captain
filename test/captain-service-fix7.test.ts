import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import type { CommandResult } from "../src/captain/service/exec.js";
import { startMission } from "../src/captain/service/start.js";
import { type Harness, halfMade, harness, installedThenChanged, plan } from "./service-harness.js";
import { withRepo } from "./step-fixtures.js";

const ACTIVATING: CommandResult = { status: 3, stdout: "activating\n", stderr: "" };

/** systemd's answer for a unit in auto-restart: `is-active` exits 3 and prints "activating"; `fail` verbs exit 1. */
function autoRestarting(h: Harness, fail: (verb: string) => boolean): string[] {
  const log: string[] = [];
  const base = h.deps.run;
  h.deps.run = (file, args, opts) => {
    if (file !== "systemctl") return base(file, args, opts);
    const verb = args[1] ?? "";
    log.push(verb);
    h.calls.push([file, ...args]);
    if (verb === "is-active") return ACTIVATING;
    if (fail(verb)) return { status: 1, stdout: "", stderr: `Job ${verb} failed` };
    return { status: 0, stdout: "", stderr: "" };
  };
  return log;
}

describe("fix7 should-fix 1: an auto-restarting unit (is-active exit 3, activating) may run", () => {
  test(
    "upgrade with a half-made worktree: the unit is stopped before recovery; a failing restart puts the old file back",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const { unitPath, old } = await installedThenChanged(h, repo);
        halfMade(repo);
        h.calls.length = 0;
        const log = autoRestarting(h, (v) => v === "restart");
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(r.recovered.map((x) => x.sliceId)).toEqual(["a"]);
        expect(log.slice(0, 2)).toEqual(["is-active", "stop"]);
        const stopAt = h.calls.findIndex((c) => c[0] === "systemctl" && c[2] === "stop");
        const pruneAt = h.calls.findIndex((c) => c.includes("prune"));
        expect(stopAt).toBeGreaterThanOrEqual(0);
        expect(pruneAt).toBeGreaterThan(stopAt);
        expect(log).toContain("restart");
        expect(fs.readFileSync(unitPath, "utf8")).toBe(old);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "upgrade with no moves: enable fails, so the old unit file is restored and the old unit started",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const { unitPath, old } = await installedThenChanged(h, repo);
        const log = autoRestarting(h, (v) => v === "enable");
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(fs.readFileSync(unitPath, "utf8")).toBe(old);
        expect(log).toEqual([
          "is-active",
          "daemon-reload",
          "enable",
          "daemon-reload",
          "reset-failed",
          "start",
        ]);
      } finally {
        h.cleanup();
      }
    }),
  );
});
