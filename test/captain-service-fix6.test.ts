import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand } from "../src/captain/service/exec.js";
import { checkNode } from "../src/captain/service/preflight.js";
import { startMission } from "../src/captain/service/start.js";
import { renderUnit, unitSlug } from "../src/captain/service/unit.js";
import { applyRecovery, inspectWorktree } from "../src/captain/service/worktree-recovery.js";
import {
  type Harness,
  halfMade,
  harness,
  PACKAGE_ROOT,
  plan,
  refusedWith,
  systemctlCalls,
} from "./service-harness.js";
import { git, initGitRepo, withRepo } from "./step-fixtures.js";

const driveOf = (repo: string) => path.join(fs.realpathSync(repo), ".pi", "captains", "m");

describe("codex 1: the default slice worktree path is checked before start", () => {
  test(
    "a symlinked <drive>/worktrees pointing outside the drive is refused, and nothing is written",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const away = path.join(h.tmp, "away");
        fs.mkdirSync(away);
        fs.mkdirSync(driveOf(repo), { recursive: true });
        fs.symlinkSync(away, path.join(driveOf(repo), "worktrees"));
        const r = await refusedWith(h, repo, "path-outside-drive");
        expect(r.refusals.map((x) => x.reason).join("\n")).toContain(
          `slice a worktree ${path.join(driveOf(repo), "worktrees", "a")} resolves to ${path.join(fs.realpathSync(away), "a")}`,
        );
        expect(fs.readdirSync(away)).toEqual([]);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "a dangling <drive>/worktrees symlink is refused as a symlink",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        fs.mkdirSync(driveOf(repo), { recursive: true });
        fs.symlinkSync(path.join(h.tmp, "nowhere"), path.join(driveOf(repo), "worktrees"));
        const r = await refusedWith(h, repo, "path-outside-drive");
        expect(r.refusals.map((x) => x.reason).join("\n")).toContain(
          `slice a worktree ${path.join(driveOf(repo), "worktrees")} is a symlink`,
        );
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("codex 2: recovery moves stay inside the mission drive", () => {
  test(
    "a symlinked <drive>/recovered is refused before anything changes; the half-made folder stays",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = halfMade(repo);
      const h = harness();
      try {
        const away = path.join(h.tmp, "away");
        fs.mkdirSync(away);
        fs.symlinkSync(away, path.join(driveOf(repo), "recovered"));
        const r = await refusedWith(h, repo, "broken-worktree");
        expect(r.refusals[0]?.reason).toContain("Captain won't move it");
        expect(r.refusals[0]?.reason).toContain(`${path.join(driveOf(repo), "recovered")} resolves to`);
        expect(fs.readdirSync(away)).toEqual([]);
        expect(fs.existsSync(path.join(dir, "README.md"))).toBe(true);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "applyRecovery refuses a recovered folder that became a symlink after the plan, and moves nothing",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = halfMade(repo);
      const mission = store.getMission("m");
      if (!mission) throw new Error("no mission");
      const away = fs.mkdtempSync(path.join(path.dirname(fs.realpathSync(repo)), "captain-away-"));
      try {
        fs.symlinkSync(away, path.join(driveOf(repo), "recovered"));
        const move = { sliceId: "a", state: "no-git" as const, detail: "non-empty folder with no .git", dir };
        const r = applyRecovery(mission, [move], runCommand, 1000, "git");
        expect(r.recovered).toEqual([]);
        expect(r.refusals[0]?.reason).toContain("won't move it to");
        expect(r.refusals[0]?.reason).not.toContain("already moved");
        expect(fs.readdirSync(away)).toEqual([]);
        expect(fs.existsSync(path.join(dir, "README.md"))).toBe(true);
      } finally {
        fs.rmSync(away, { recursive: true, force: true });
      }
    }),
  );
});

describe("codex 3: a healthy worktree must belong to this repo", () => {
  test(
    "a valid linked worktree of another repo is refused as foreign and left in place",
    withRepo(async (repo, store) => {
      plan(store);
      const other = initGitRepo();
      const h = harness();
      try {
        const dir = path.join(driveOf(repo), "worktrees", "a");
        git(other, ["worktree", "add", "-b", "theirs", dir, "main"]);
        expect(inspectWorktree(dir, runCommand, "git").state).toBe("healthy");
        const r = await refusedWith(h, repo, "broken-worktree");
        expect(r.refusals[0]?.reason).toContain("it is a worktree of another repo");
        expect(r.refusals[0]?.reason).toContain("move it away by hand");
        expect(fs.existsSync(path.join(dir, "README.md"))).toBe(true);
        expect(git(other, ["worktree", "list", "--porcelain"])).toContain(`worktree ${dir}`);
      } finally {
        h.cleanup();
        fs.rmSync(other, { recursive: true, force: true });
      }
    }),
  );

  test(
    "a worktree of this repo stays healthy",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = path.join(driveOf(repo), "worktrees", "a");
      git(repo, ["worktree", "add", "-b", "captain/m/slice/a", dir, "main"]);
      expect(inspectWorktree(dir, runCommand, "git", repo)).toEqual({ state: "healthy", detail: "ok" });
    }),
  );
});

describe("codex 4: the env file can't replace the pinned PATH", () => {
  for (const line of ["PATH=/home/me/bin:/usr/bin", "  export PATH = /x"]) {
    test(
      `an env file line ${JSON.stringify(line)} is refused before anything is written`,
      withRepo(async (repo, store) => {
        plan(store);
        const h = harness();
        try {
          fs.mkdirSync(path.dirname(h.deps.paths.envFile), { recursive: true });
          fs.writeFileSync(h.deps.paths.envFile, `A=1\n${line}\n`, { mode: 0o600 });
          const r = await refusedWith(h, repo, "env-sets-path");
          expect(r.refusals.find((x) => x.rule === "env-sets-path")?.reason).toContain(
            `${h.deps.paths.envFile} sets PATH`,
          );
        } finally {
          h.cleanup();
        }
      }),
    );
  }

  test(
    "an env file without PATH (MYPATH= does not count) still starts",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        fs.mkdirSync(path.dirname(h.deps.paths.envFile), { recursive: true });
        fs.writeFileSync(h.deps.paths.envFile, "MYPATH=/x\n# PATH=/y\n", { mode: 0o600 });
        expect((await startMission(repo, "m", h.deps)).code).toBe(0);
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("codex 5: the unit's node must meet engines.node", () => {
  test(
    "a probed node v22 is refused with the package.json requirement",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        h.probe.set("node", { status: 0, stdout: "v22.11.0\n", stderr: "" });
        const r = await refusedWith(h, repo, "old-node");
        expect(r.refusals.find((x) => x.rule === "old-node")?.reason).toBe(
          "the unit's node is v22.11.0, but pi-fabric-captain needs node >=24",
        );
      } finally {
        h.cleanup();
      }
    }),
  );

  test("checkNode reads the requirement from package.json and compares numerically", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-node-"));
    const pkg = path.join(tmp, "package.json");
    const want = (range: unknown) =>
      fs.writeFileSync(pkg, JSON.stringify(range === undefined ? {} : { engines: { node: range } }));
    try {
      want(">=24");
      expect(checkNode("v24.0.0\n", pkg)).toEqual([]);
      expect(checkNode("v100.0.0", pkg)).toEqual([]);
      expect(checkNode("v23.99.99", pkg).map((r) => r.rule)).toEqual(["old-node"]);
      want(">=24.2.1");
      expect(checkNode("v24.10.0", pkg)).toEqual([]);
      expect(checkNode("v24.2.1", pkg)).toEqual([]);
      expect(checkNode("v24.2.0", pkg).map((r) => r.rule)).toEqual(["old-node"]);
      expect(checkNode("node 1.0", pkg)[0]?.reason).toContain("not a version");
      want("^24 || ^26");
      expect(checkNode("v24.0.0", pkg)[0]?.reason).toContain("a range start can't check");
      want(undefined);
      expect(checkNode("v1.0.0", pkg)).toEqual([]);
      const real = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"));
      expect(real.engines.node).toBe(">=24");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("codex 6: one unit per repo; a second mission can't replace the running one", () => {
  async function installM(h: Harness, repo: string, store: import("../src/captain/store.js").CaptainStore) {
    plan(store);
    store.initMission({ slug: "n", goal: "g", caps: { tokens: 1000, minutes: 60 } });
    store.addSlice({ missionSlug: "n", id: "a", title: "A", scopeGlobs: ["a/**"] });
    const first = await startMission(repo, "m", h.deps);
    expect(first.code).toBe(0);
    h.calls.length = 0;
    return { unitPath: first.unitPath ?? "", text: fs.readFileSync(first.unitPath ?? "", "utf8") };
  }

  for (const [label, active, stdout] of [
    ["active", true, "active\n"],
    ["activating (auto-restart)", false, "activating\n"],
  ] as const) {
    test(
      `mission n is refused while the unit driving m is ${label}; the unit file is untouched`,
      withRepo(async (repo, store) => {
        const h = harness();
        try {
          const { unitPath, text } = await installM(h, repo, store);
          h.state.active = active;
          const base = h.deps.run;
          h.deps.run = (f, a, o) => {
            if (f === "systemctl" && a[1] === "is-active" && !a.includes("--quiet")) {
              h.calls.push([f, ...a]);
              return { status: active ? 0 : 3, stdout, stderr: "" };
            }
            return base(f, a, o);
          };
          const r = await startMission(repo, "n", h.deps);
          expect(r.code).toBe(1);
          const reason = r.refusals.find((x) => x.rule === "other-mission-running")?.reason ?? "";
          expect(reason).toContain(`mission m is driving`);
          expect(reason).toContain(`(${stdout.trim()})`);
          expect(reason).toContain("systemctl --user stop pi-fabric-captain@");
          expect(reason).toContain("then start n");
          expect(systemctlCalls(h).map((c) => c[2])).toEqual(["is-active"]);
          expect(fs.readFileSync(unitPath, "utf8")).toBe(text);
        } finally {
          h.cleanup();
        }
      }),
    );
  }

  test(
    "mission n starts once the unit driving m is inactive, and the unit then names n",
    withRepo(async (repo, store) => {
      const h = harness();
      try {
        const { unitPath } = await installM(h, repo, store);
        h.state.active = false;
        const r = await startMission(repo, "n", h.deps);
        expect(r.code).toBe(0);
        expect(unitSlug(fs.readFileSync(unitPath, "utf8"))).toBe("n");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "starting m again while it runs keeps today's behaviour (no refusal)",
    withRepo(async (repo, store) => {
      const h = harness();
      try {
        await installM(h, repo, store);
        h.state.active = true;
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        expect(r.refusals).toEqual([]);
      } finally {
        h.cleanup();
      }
    }),
  );

  test("unitSlug reads back the slug renderUnit wrote, escapes included", () => {
    for (const slug of ["m", 'we"ird $HOME %i \\x']) {
      const text = renderUnit({
        repoRoot: "/r",
        slug,
        node: "/usr/bin/node",
        releaseDir: "/rel",
        env: { workingDirectory: "/rel", envFile: "/e", pathEnv: "/usr/bin" },
      });
      expect(unitSlug(text)).toBe(slug);
    }
    expect(unitSlug("[Service]\n")).toBeNull();
  });
});

async function installedThenChanged(h: Harness, repo: string): Promise<{ unitPath: string; old: string }> {
  const first = await startMission(repo, "m", h.deps);
  expect(first.code).toBe(0);
  const unitPath = first.unitPath ?? "";
  fs.writeFileSync(unitPath, `${fs.readFileSync(unitPath, "utf8")}# old\n`);
  return { unitPath, old: fs.readFileSync(unitPath, "utf8") };
}

/** Records the systemctl verbs; `fail` makes a verb exit 1. */
function systemctlVerbs(h: Harness, fail: (verb: string) => boolean): string[] {
  const log: string[] = [];
  const base = h.deps.run;
  h.deps.run = (file, args, opts) => {
    if (file === "systemctl") {
      log.push(args[1] ?? "");
      if (fail(args[1] ?? "")) return { status: 1, stdout: "", stderr: `Job ${args[1]} failed` };
    }
    return base(file, args, opts);
  };
  return log;
}

describe("fix5 review nits: what the rollback says about the new unit file", () => {
  test(
    "Q1: the first daemon-reload fails and the restore hits EACCES; systemd loads it at the next daemon-reload",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      const unitDir = h.deps.paths.unitDir;
      try {
        const { unitPath, old } = await installedThenChanged(h, repo);
        h.state.active = true;
        const log = systemctlVerbs(h, (v) => {
          if (v !== "daemon-reload") return false;
          fs.chmodSync(unitDir, 0o500);
          return true;
        });
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(r.unitState).toBe("running");
        expect(fs.readFileSync(unitPath, "utf8")).not.toBe(old);
        expect(log).toEqual(["is-active", "daemon-reload", "is-active"]);
        const text = h.lines.join("\n");
        expect(text).toContain("could not put the old unit file back: EACCES");
        expect(text).toContain(
          `the new unit file is still at ${unitPath}; systemd loads it at the next daemon-reload`,
        );
        expect(text).not.toContain("systemd has loaded it");
      } finally {
        fs.chmodSync(unitDir, 0o700);
        h.cleanup();
      }
    }),
  );

  test(
    "Q2: enable fails, the old file is back, the rollback's daemon-reload fails; systemd still has the new unit",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const { unitPath, old } = await installedThenChanged(h, repo);
        h.state.active = true;
        let reloads = 0;
        const log = systemctlVerbs(h, (v) => v === "enable" || (v === "daemon-reload" && ++reloads === 2));
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(r.unitState).toBe("running");
        expect(fs.readFileSync(unitPath, "utf8")).toBe(old);
        expect(log).toEqual(["is-active", "daemon-reload", "enable", "daemon-reload", "is-active"]);
        const text = h.lines.join("\n");
        expect(text).toContain(
          "could not finish putting the old unit back (systemctl --user daemon-reload failed",
        );
        expect(text).toContain(
          `the old unit file is back at ${unitPath}, but systemd still has the new unit loaded until a daemon-reload`,
        );
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "Q2 control: when the first daemon-reload already failed, nothing new was loaded, so no such line",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        await installedThenChanged(h, repo);
        h.state.active = true;
        systemctlVerbs(h, (v) => v === "daemon-reload");
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(h.lines.join("\n")).not.toContain("still has the new unit loaded");
      } finally {
        h.cleanup();
      }
    }),
  );
});
