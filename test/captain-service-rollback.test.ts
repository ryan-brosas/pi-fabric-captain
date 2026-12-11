import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandResult, CommandRunner } from "../src/captain/service/exec.js";
import { runCommand } from "../src/captain/service/exec.js";
import { contentHash, STAMP_FILE } from "../src/captain/service/release.js";
import { startMission } from "../src/captain/service/start.js";
import { unitName } from "../src/captain/service/unit.js";
import {
  type Harness,
  halfMade,
  harness,
  override,
  plan,
  refusedWith,
  stampBuild,
  systemctlCalls,
} from "./service-harness.js";
import { git, withRepo } from "./step-fixtures.js";

const verbs = (h: Harness) => systemctlCalls(h).map((c) => c.slice(2));

/** Records every systemctl call, including ones an override answers; `fail` names verbs that exit 1. */
function systemctlLog(h: Harness, fail: (verb: string) => boolean): string[][] {
  const log: string[][] = [];
  const base: CommandRunner = h.deps.run;
  h.deps.run = (file, args, opts) => {
    if (file === "systemctl") {
      log.push(args.slice(1));
      if (fail(args[1] ?? "")) return { status: 1, stdout: "", stderr: `Job ${args[1]} failed` };
    }
    return base(file, args, opts);
  };
  return log;
}

describe("should-fix 1: a failure after stopping an active unit starts the old unit again", () => {
  test(
    "probe A: prune fails after stop; the old unit is started and the result says it runs",
    withRepo(async (repo, store) => {
      plan(store);
      halfMade(repo);
      const h = harness();
      h.state.active = true;
      const name = unitName(fs.realpathSync(repo), runCommand);
      h.deps.run = override(h.deps.run, (_f, a) =>
        a.includes("prune") ? "!fatal: index.lock exists" : null,
      );
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(r.unitState).toBe("running");
        expect(r.refusals.map((x) => x.rule)).toEqual(["broken-worktree"]);
        expect(verbs(h)).toEqual([
          ["is-active", "--quiet", name],
          ["stop", name],
          ["reset-failed", name],
          ["start", name],
        ]);
        const text = h.lines.join("\n");
        expect(text).toContain("is running again on its old unit");
        expect(text).not.toContain("refused");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "probe A, start fails too: the result says the unit is stopped",
    withRepo(async (repo, store) => {
      plan(store);
      halfMade(repo);
      const h = harness();
      h.state.active = true;
      h.deps.run = override(h.deps.run, (_f, a) =>
        a.includes("prune") ? "!fatal: index.lock exists" : null,
      );
      const log = systemctlLog(h, (v) => v === "start");
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(r.unitState).toBe("stopped");
        expect(log.map((a) => a[0])).toEqual(["is-active", "stop", "reset-failed", "start", "is-active"]);
        expect(h.lines.join("\n")).toContain("is stopped: start stopped it, then failed");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "probe B: the unit file write fails with EACCES after stop; the old unit is started",
    withRepo(async (repo, store) => {
      plan(store);
      halfMade(repo);
      const h = harness();
      h.state.active = true;
      const name = unitName(fs.realpathSync(repo), runCommand);
      fs.mkdirSync(h.deps.paths.unitDir, { recursive: true });
      fs.chmodSync(h.deps.paths.unitDir, 0o500);
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(r.unitState).toBe("running");
        expect(r.recovered.map((x) => x.sliceId)).toEqual(["a"]);
        expect(verbs(h)).toEqual([
          ["is-active", "--quiet", name],
          ["stop", name],
          ["reset-failed", name],
          ["start", name],
        ]);
        const text = h.lines.join("\n");
        expect(text).toContain("EACCES");
        expect(text).toContain("is running again on its old unit");
      } finally {
        fs.chmodSync(h.deps.paths.unitDir, 0o700);
        h.cleanup();
      }
    }),
  );

  test(
    "a failing restart after the new unit was written puts the old unit file back first",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const first = await startMission(repo, "m", h.deps);
        expect(first.code).toBe(0);
        const unitPath = first.unitPath ?? "";
        fs.writeFileSync(unitPath, `${fs.readFileSync(unitPath, "utf8")}# old\n`);
        const old = fs.readFileSync(unitPath, "utf8");
        halfMade(repo);
        h.state.active = true;
        const log = systemctlLog(h, (v) => v === "restart");
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(r.unitState).toBe("running");
        expect(fs.readFileSync(unitPath, "utf8")).toBe(old);
        expect(log.map((a) => a[0])).toEqual([
          "is-active",
          "stop",
          "daemon-reload",
          "enable",
          "reset-failed",
          "restart",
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

describe("should-fix 2: reset-failed before start", () => {
  test(
    "reset-failed runs right before start, and its failure is ignored",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      const name = unitName(fs.realpathSync(repo), runCommand);
      try {
        expect((await startMission(repo, "m", h.deps)).code).toBe(0);
        const log = systemctlLog(h, (v) => v === "reset-failed");
        expect((await startMission(repo, "m", h.deps)).code).toBe(0);
        expect(log).toEqual([["daemon-reload"], ["enable", name], ["reset-failed", name], ["start", name]]);
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("should-fix 3 (M3): re-plan after stop", () => {
  test(
    "a worktree the stopped driver finished is healthy on re-plan and does not move",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = halfMade(repo);
      const h = harness();
      h.state.active = true;
      h.deps.run = override(h.deps.run, (f, a) => {
        if (f === "systemctl" && a[1] === "stop") {
          // The driver finishes its checkout as it shuts down.
          fs.rmSync(dir, { recursive: true, force: true });
          git(repo, ["worktree", "add", "-q", "-b", "captain/m/slice/a", dir, "main"]);
        }
        return null;
      });
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        expect(r.recovered).toEqual([]);
        expect(fs.existsSync(path.join(dir, ".git"))).toBe(true);
        expect(fs.existsSync(path.join(repo, ".pi", "captains", "m", "recovered"))).toBe(false);
        expect(h.calls.some((c) => c.includes("prune"))).toBe(false);
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("nit 7: an active, unchanged unit", () => {
  test(
    "does not ask about moving worktrees, since nothing will move",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        expect((await startMission(repo, "m", h.deps)).code).toBe(0);
        const dir = halfMade(repo);
        h.state.active = true;
        const asked: string[] = [];
        h.deps.yes = false;
        h.deps.confirm = async (q) => {
          asked.push(q);
          return false;
        };
        const r = await startMission(repo, "m", h.deps);
        expect(asked).toEqual([]);
        expect(r.code).toBe(0);
        expect(fs.existsSync(path.join(dir, "README.md"))).toBe(true);
        expect(h.lines.some((l) => l.includes("will move"))).toBe(false);
        expect(h.lines.some((l) => l.includes("left alone"))).toBe(true);
      } finally {
        h.cleanup();
      }
    }),
  );
});

/** A git package with `/dist/` ignored, one commit and a stamped dist. */
function stampedPkg(tmp: string): string {
  const pkg = path.join(tmp, "pkg");
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  git(pkg, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(pkg, ".gitignore"), "/dist/\n");
  fs.writeFileSync(path.join(pkg, "package.json"), "{}\n");
  git(pkg, ["add", "."]);
  git(pkg, ["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qm", "v1"]);
  fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "built");
  stampBuild(pkg);
  return pkg;
}

describe("build refusals", () => {
  test(
    "nit 1: a stale or missing build stamp refuses the start with exit 1",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const pkg = stampedPkg(h.tmp);
        h.deps.packageRoot = pkg;
        fs.writeFileSync(path.join(pkg, "src.txt"), "v2\n");
        git(pkg, ["add", "."]);
        git(pkg, ["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qm", "v2"]);
        const stale = await refusedWith(h, repo, "bad-build");
        expect(stale.refusals[0]?.reason).toContain("run `bun run build` again");
        fs.rmSync(path.join(pkg, "dist", STAMP_FILE));
        const missing = await refusedWith(h, repo, "bad-build");
        expect(missing.refusals[0]?.reason).toContain("no build stamp; run `bun run build`");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "nit 2: a symlink in dist is refused with a clear message",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const pkg = stampedPkg(h.tmp);
        fs.symlinkSync("cli.js", path.join(pkg, "dist", "link.js"));
        expect(() => contentHash(pkg)).toThrow("is a symlink");
        h.deps.packageRoot = pkg;
        const r = await refusedWith(h, repo, "bad-build");
        expect(r.refusals[0]?.reason).toContain(`${path.join(pkg, "dist", "link.js")} is a symlink`);
      } finally {
        h.cleanup();
      }
    }),
  );

  test("nit 3: hashTree orders names by code unit, not by locale", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-order-"));
    try {
      fs.mkdirSync(path.join(tmp, "dist"));
      fs.writeFileSync(path.join(tmp, "package.json"), "{}");
      fs.writeFileSync(path.join(tmp, "dist", "a"), "lower");
      fs.writeFileSync(path.join(tmp, "dist", "B"), "upper");
      // "B" (0x42) sorts before "a" (0x61) by code unit; localeCompare puts "a" first.
      const want = crypto
        .createHash("sha256")
        .update("f\x00B\x005\x00upper")
        .update("f\x00a\x005\x00lower")
        .update("\0package.json\0{}")
        .digest("hex")
        .slice(0, 12);
      expect(contentHash(tmp)).toBe(want);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

/** Installs the unit, then edits its file so the next start sees a changed unit; returns the old text. */
async function installedThenChanged(h: Harness, repo: string): Promise<{ unitPath: string; old: string }> {
  const first = await startMission(repo, "m", h.deps);
  expect(first.code).toBe(0);
  const unitPath = first.unitPath ?? "";
  fs.writeFileSync(unitPath, `${fs.readFileSync(unitPath, "utf8")}# old\n`);
  return { unitPath, old: fs.readFileSync(unitPath, "utf8") };
}

describe("fix4 should-fix 4: the common upgrade (changed, active, no moves) rolls back", () => {
  test(
    "restart fails: the old file is back, the old unit is started, unitState says so",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const { unitPath, old } = await installedThenChanged(h, repo);
        h.state.active = true;
        const log = systemctlLog(h, (v) => v === "restart");
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(r.unitState).toBe("running");
        expect(fs.readFileSync(unitPath, "utf8")).toBe(old);
        expect(log.map((a) => a[0])).toEqual([
          "is-active",
          "daemon-reload",
          "enable",
          "reset-failed",
          "restart",
          "daemon-reload",
          "reset-failed",
          "start",
        ]);
        expect(h.lines.join("\n")).toContain("is running again on its old unit");
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("fix4 should-fix 3: the rollback's own failures leave the unit stopped and say why", () => {
  test(
    "M5: the rollback's daemon-reload fails; unitState is stopped and the message names the reload",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        await installedThenChanged(h, repo);
        h.state.active = true;
        let reloads = 0;
        // A failed restart has stopped the unit.
        const log = systemctlLog(h, (v) => {
          if (v === "restart") h.state.active = false;
          return v === "restart" || (v === "daemon-reload" && ++reloads === 2);
        });
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(r.unitState).toBe("stopped");
        expect(log.map((a) => a[0])).not.toContain("start");
        const text = h.lines.join("\n");
        expect(text).toContain("could not start it again (systemctl --user daemon-reload failed");
        expect(text).not.toContain("is running again");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "M6: the old unit file can't be put back; unitState is stopped and the message names the failure",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      const unitDir = h.deps.paths.unitDir;
      try {
        await installedThenChanged(h, repo);
        h.state.active = true;
        const log = systemctlLog(h, (v) => {
          if (v !== "restart") return false;
          h.state.active = false;
          fs.chmodSync(unitDir, 0o500);
          return true;
        });
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(r.unitState).toBe("stopped");
        expect(log.map((a) => a[0])).not.toContain("start");
        const text = h.lines.join("\n");
        expect(text).toContain("could not put the old unit file back: EACCES");
        expect(text).not.toContain("is running again");
      } finally {
        fs.chmodSync(unitDir, 0o700);
        h.cleanup();
      }
    }),
  );
});

describe("fix4 nit 1: a recovery that fails after the move says where the folder went", () => {
  test(
    "prune fails after the rename; the refusal names recovered/a-<now>",
    withRepo(async (repo, store) => {
      plan(store);
      halfMade(repo);
      const h = harness();
      h.deps.run = override(h.deps.run, (_f, a) =>
        a.includes("prune") ? "!fatal: index.lock exists" : null,
      );
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(1);
        const moved = path.join(fs.realpathSync(repo), ".pi", "captains", "m", "recovered", "a-1000");
        expect(r.refusals[0]?.reason).toContain(`the folder was already moved to ${moved}`);
        expect(fs.existsSync(path.join(moved, "README.md"))).toBe(true);
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("fix4 build refusals before any copy", () => {
  test(
    "should-fix 2: a dist/ that is itself a symlink is refused with exit 1 and the build text",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const pkg = stampedPkg(h.tmp);
        fs.renameSync(path.join(pkg, "dist"), path.join(pkg, "real"));
        fs.symlinkSync("real", path.join(pkg, "dist"));
        h.deps.packageRoot = pkg;
        const r = await refusedWith(h, repo, "bad-build");
        expect(r.refusals[0]?.reason).toContain(`${path.join(pkg, "dist")} is a symlink`);
        expect(r.refusals[0]?.reason).toContain("run `bun run build` again");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "should-fix 2: a package.json that is a symlink is refused with exit 1 and the build text",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const pkg = stampedPkg(h.tmp);
        fs.renameSync(path.join(pkg, "package.json"), path.join(pkg, "real.json"));
        fs.symlinkSync("real.json", path.join(pkg, "package.json"));
        h.deps.packageRoot = pkg;
        const r = await refusedWith(h, repo, "bad-build");
        expect(r.refusals[0]?.reason).toContain(`${path.join(pkg, "package.json")} is a symlink`);
      } finally {
        h.cleanup();
      }
    }),
  );

  for (const [label, make] of [
    ["is `{`", (f: string) => fs.writeFileSync(f, "{")],
    ["is empty", (f: string) => fs.writeFileSync(f, "")],
    [
      "is a directory",
      (f: string) => {
        fs.rmSync(f);
        fs.mkdirSync(f);
      },
    ],
  ] as const) {
    test(
      `should-fix 1: a stamp that ${label} is refused with exit 1 and the build text`,
      withRepo(async (repo, store) => {
        plan(store);
        const h = harness();
        try {
          const pkg = stampedPkg(h.tmp);
          make(path.join(pkg, "dist", STAMP_FILE));
          h.deps.packageRoot = pkg;
          const r = await refusedWith(h, repo, "bad-build");
          expect(r.refusals[0]?.reason).toContain("is not a build stamp");
          expect(r.refusals[0]?.reason).toContain("run `bun run build` again");
        } finally {
          h.cleanup();
        }
      }),
    );
  }
});

/** Answers the rollback's own `is-active <unit>` (no --quiet) with `answer`; the pre-flight one still asks state. */
function finalIsActive(h: Harness, answer: CommandResult): void {
  const base: CommandRunner = h.deps.run;
  h.deps.run = (file, args, opts) =>
    file === "systemctl" && args[1] === "is-active" && !args.includes("--quiet")
      ? answer
      : base(file, args, opts);
}

describe("fix5 should-fix 1: when the rollback can't finish, unitState comes from systemd", () => {
  test(
    "P1: every daemon-reload fails, restart never runs; unitState running, no 'start stopped it'",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const { unitPath, old } = await installedThenChanged(h, repo);
        h.state.active = true;
        const log = systemctlLog(h, (v) => v === "daemon-reload");
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(r.unitState).toBe("running");
        expect(fs.readFileSync(unitPath, "utf8")).toBe(old);
        expect(log.map((a) => a[0])).toEqual(["is-active", "daemon-reload", "daemon-reload", "is-active"]);
        const text = h.lines.join("\n");
        expect(text).toContain("is running: start failed and could not finish putting the old unit back");
        expect(text).not.toContain("start stopped it");
        expect(text).not.toContain("new unit file is still");
      } finally {
        h.cleanup();
      }
    }),
  );

  for (const [label, answer, state, says] of [
    ["active", { status: 0, stdout: "active\n", stderr: "" }, "running", "is running:"],
    ["inactive", { status: 3, stdout: "inactive\n", stderr: "" }, "stopped", "is stopped:"],
    [
      "activating (auto-restart, exit 3)",
      { status: 3, stdout: "activating\n", stderr: "" },
      "unknown",
      "is in an unknown state (systemd says activating, so it may run again)",
    ],
    [
      "unable to run",
      { status: null, stdout: "", stderr: "spawnSync systemctl ETIMEDOUT" },
      "unknown",
      "is in an unknown state (systemctl --user is-active",
    ],
  ] as const) {
    test(
      `P2: enable fails and the restore hits EACCES; is-active says ${label}, unitState is ${state}`,
      withRepo(async (repo, store) => {
        plan(store);
        const h = harness();
        const unitDir = h.deps.paths.unitDir;
        try {
          const { unitPath, old } = await installedThenChanged(h, repo);
          h.state.active = true;
          const log = systemctlLog(h, (v) => {
            if (v !== "enable") return false;
            fs.chmodSync(unitDir, 0o500);
            return true;
          });
          finalIsActive(h, answer);
          const r = await startMission(repo, "m", h.deps);
          expect(r.code).toBe(2);
          expect(r.unitState).toBe(state);
          expect(fs.readFileSync(unitPath, "utf8")).not.toBe(old);
          expect(log.map((a) => a[0])).toEqual(["is-active", "daemon-reload", "enable"]);
          const text = h.lines.join("\n");
          expect(text).toContain(says);
          expect(text).toContain("could not put the old unit file back: EACCES");
          expect(text).toContain(`the new unit file is still at ${unitPath} and systemd has loaded it`);
          expect(text).not.toContain("start stopped it");
        } finally {
          fs.chmodSync(unitDir, 0o700);
          h.cleanup();
        }
      }),
    );
  }
});

describe("fix5 nit 3: nothing was stopped, so the unit is 'still running', not 'running again'", () => {
  test(
    "enable fails, the old file is restored; the message says still running on its old unit",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const { unitPath, old } = await installedThenChanged(h, repo);
        h.state.active = true;
        const log = systemctlLog(h, (v) => v === "enable");
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(r.unitState).toBe("running");
        expect(fs.readFileSync(unitPath, "utf8")).toBe(old);
        expect(log.map((a) => a[0])).toEqual([
          "is-active",
          "daemon-reload",
          "enable",
          "daemon-reload",
          "reset-failed",
          "start",
        ]);
        const text = h.lines.join("\n");
        expect(text).toContain("is still running on its old unit");
        expect(text).not.toContain("running again");
      } finally {
        h.cleanup();
      }
    }),
  );
});
