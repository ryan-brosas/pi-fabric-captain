import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand } from "../src/captain/service/exec.js";
import { startMission } from "../src/captain/service/start.js";
import { renderUnit, unitName, verifyUnit } from "../src/captain/service/unit.js";
import { halfMade, harness, plan, systemctlCalls } from "./service-harness.js";
import { withRepo } from "./step-fixtures.js";

const NODE = runCommand("sh", ["-c", "command -v node"]).stdout.trim();
const touched = (calls: string[][]) => calls.filter((c) => c.includes("prune") || c.includes("unlock"));

describe("recovery under an unchanged unit", () => {
  test(
    "should-fix 1: a second start with the unit unchanged asks before moving a half-made worktree",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        expect((await startMission(repo, "m", h.deps)).code).toBe(0);
        const dir = halfMade(repo);
        const asked: string[] = [];
        h.deps.yes = false;
        h.deps.confirm = async (q) => {
          asked.push(q);
          return false;
        };
        h.calls.length = 0;
        const r = await startMission(repo, "m", h.deps);
        expect(asked.length).toBe(1);
        expect(r.code).toBe(1);
        expect(r.refusals.map((x) => x.rule)).toEqual(["not-confirmed"]);
        expect(r.recovered).toEqual([]);
        expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("partial");
        expect(fs.existsSync(path.join(repo, ".pi", "captains", "m", "recovered"))).toBe(false);
        expect(touched(h.calls)).toEqual([]);
        expect(systemctlCalls(h)).toEqual([]);

        h.deps.confirm = undefined;
        const quiet = await startMission(repo, "m", h.deps);
        expect(quiet.code).toBe(1);
        expect(quiet.refusals[0]?.reason).toContain("needs --yes to move half-made worktrees");
        expect(fs.existsSync(path.join(dir, "README.md"))).toBe(true);
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("recovery under an active unit", () => {
  test(
    "nit 3: an active unit whose text changed is stopped, then recovered, then started",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = halfMade(repo);
      const h = harness();
      h.state.active = true;
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        expect(r.recovered.map((x) => x.sliceId)).toEqual(["a"]);
        expect(fs.existsSync(dir)).toBe(false);
        const verbs = systemctlCalls(h).map((c) => c[2]);
        expect(verbs).toEqual(["is-active", "stop", "daemon-reload", "enable", "restart"]);
        const stopAt = h.calls.findIndex((c) => c[0] === "systemctl" && c[2] === "stop");
        const pruneAt = h.calls.findIndex((c) => c.includes("prune"));
        expect(stopAt).toBeGreaterThanOrEqual(0);
        expect(pruneAt).toBeGreaterThan(stopAt);
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("pinned git", () => {
  test(
    "nit 4: worktree recovery runs the pinned git, never a bare git from PATH",
    withRepo(async (repo, store) => {
      plan(store);
      halfMade(repo);
      const h = harness();
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        expect(r.recovered.length).toBe(1);
        expect(h.calls.filter((c) => c[0] === "git")).toEqual([]);
        const pinned = path.join(h.bin, "git");
        expect(h.calls.some((c) => c[0] === pinned && c.includes("prune"))).toBe(true);
        expect(h.calls.some((c) => c[0] === pinned && c.includes("list"))).toBe(true);
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("restart limits", () => {
  test("should-fix 2: a repeating error hits the start limit, and systemd-analyze verify passes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-limit-"));
    try {
      const env = { workingDirectory: dir, envFile: path.join(dir, "env"), pathEnv: "/usr/bin:/bin" };
      const text = renderUnit({ repoRoot: "/srv/repo", slug: "m", node: NODE, releaseDir: dir, env });
      const setting = (key: string) => {
        const line = text.split("\n").find((l) => l.startsWith(`${key}=`));
        return Number(line?.slice(key.length + 1));
      };
      const unitSection = text.slice(text.indexOf("[Unit]"), text.indexOf("[Service]"));
      expect(unitSection).toContain("\nStartLimitIntervalSec=1800\n");
      expect(unitSection).toContain("\nStartLimitBurst=5\n");
      // burst + 1 starts, RestartSec apart, must fall inside the interval or the limit never trips.
      const interval = setting("StartLimitIntervalSec");
      const burst = setting("StartLimitBurst");
      const restart = setting("RestartSec");
      expect(burst).toBeGreaterThan(0);
      expect(restart * burst).toBeLessThan(interval);
      expect(verifyUnit(unitName("/srv/repo", runCommand), text, runCommand)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("nit 1: a $ in the node path stays $ in the executable word, and verify passes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-node-"));
    try {
      const bin = path.join(dir, "bin $X 5%");
      fs.mkdirSync(bin);
      const node = path.join(bin, "node");
      fs.symlinkSync(NODE, node);
      const env = { workingDirectory: dir, envFile: path.join(dir, "env"), pathEnv: "/usr/bin:/bin" };
      const text = renderUnit({ repoRoot: "/srv/a$B", slug: "m", node, releaseDir: dir, env });
      const exec = text.split("\n").find((l) => l.startsWith("ExecStart=")) ?? "";
      expect(exec.startsWith(`ExecStart="${bin.replace("%", "%%")}/node" `)).toBe(true);
      expect(exec).toContain('"/srv/a$$B"');
      expect(verifyUnit(unitName("/srv/a$B", runCommand), text, runCommand)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
