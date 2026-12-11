import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandResult } from "../src/captain/service/exec.js";
import { checkNode } from "../src/captain/service/preflight.js";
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

describe("fix7 nit 4: an engines.node range start can't read has its own rule", () => {
  test("^24, >=24 <26, 24.x and a broken package.json are node-range-unreadable, not old-node", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-node-"));
    const pkg = path.join(tmp, "package.json");
    try {
      for (const range of ["^24", ">=24 <26", "24.x", 24]) {
        fs.writeFileSync(pkg, JSON.stringify({ engines: { node: range } }));
        const r = checkNode("v25.1.0", pkg);
        expect(r.map((x) => x.rule)).toEqual(["node-range-unreadable"]);
        expect(r[0]?.reason).toContain("a range start can't check");
      }
      fs.writeFileSync(pkg, "{ not json");
      const broken = checkNode("v25.1.0", pkg);
      expect(broken.map((x) => x.rule)).toEqual(["node-range-unreadable"]);
      expect(broken[0]?.reason).toContain(`could not read engines.node from ${pkg}`);
      fs.writeFileSync(pkg, JSON.stringify({ engines: { node: ">=24" } }));
      expect(checkNode("v23.0.0", pkg).map((x) => x.rule)).toEqual(["old-node"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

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
    "fix8 should-fix 2: unchanged unit, activating, a half-made worktree: no question, worktree left, start not restart",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const first = await startMission(repo, "m", h.deps);
        expect(first.code).toBe(0);
        const dir = halfMade(repo);
        h.lines.length = 0;
        const asked: string[] = [];
        h.deps.yes = false;
        h.deps.confirm = async (q) => {
          asked.push(q);
          return true;
        };
        const log = autoRestarting(h, () => false);
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        expect(asked).toEqual([]);
        expect(r.recovered).toEqual([]);
        expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("partial");
        expect(h.lines.some((l) => l.includes("so half-made worktrees were left alone"))).toBe(true);
        // fix8 nit 2: activating is not running; the line says what systemd said.
        const left = h.lines.find((l) => l.includes("left alone")) ?? "";
        expect(left).toEndWith(
          " may run (systemd says activating), so half-made worktrees were left alone; stop it and start again",
        );
        expect(left).not.toContain("is running");
        expect(log).toEqual(["is-active", "daemon-reload", "enable", "reset-failed", "start"]);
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
