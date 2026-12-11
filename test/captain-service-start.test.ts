import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type CommandRunner, runCommand } from "../src/captain/service/exec.js";
import { planRelease, releaseId, writeRelease } from "../src/captain/service/release.js";
import { startMission } from "../src/captain/service/start.js";
import { REQUIRED_TOOLS } from "../src/captain/service/tools.js";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { renderUnit, unitName, verifyUnit } from "../src/captain/service/unit.js";
import { inspectWorktree, stillRegistered } from "../src/captain/service/worktree-recovery.js";
import { harness, plan, refusedWith, systemctlCalls, writeTools } from "./service-harness.js";
import { commitFile, git, withRepo } from "./step-fixtures.js";

const CLI_SRC = path.resolve(import.meta.dir, "..", "src", "cli.ts");
const NODE = runCommand("sh", ["-c", "command -v node"]).stdout.trim();

function halfMade(repo: string): string {
  const dir = path.join(repo, ".pi", "captains", "m", "worktrees", "a");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), "partial");
  return dir;
}

/** Wraps the harness runner so one command gives a canned answer. */
function override(base: CommandRunner, when: (file: string, args: readonly string[]) => string | null) {
  const run: CommandRunner = (file, args, opts) => {
    const stdout = when(file, args);
    if (stdout === null) return base(file, args, opts);
    return stdout.startsWith("!")
      ? { status: 1, stdout: "", stderr: stdout.slice(1) }
      : { status: 0, stdout, stderr: "" };
  };
  return run;
}

const touchedRepo = (calls: string[][]) =>
  calls.filter((c) => c.includes("prune") || c.includes("unlock") || c.includes("is-active"));

describe("tool probes", () => {
  test(
    "probes bend with --help, since Bend 2.0.41 exits 1 on --version",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "kernel/PROOF.bend", "# proof\n");
      const h = harness([...REQUIRED_TOOLS, "bend", "lean"]);
      try {
        expect(runCommand(path.join(h.bin, "bend"), ["--version"]).status).toBe(1);
        const r = await startMission(repo, "m", h.deps);
        expect(r.refusals).toEqual([]);
        expect(r.code).toBe(0);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "pins lean from ~/.elan/bin and probes it when bend is pinned",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "kernel/PROOF.bend", "# proof\n");
      const h = harness([...REQUIRED_TOOLS, "bend"]);
      try {
        const r = await refusedWith(h, repo, "tool-missing");
        expect(r.refusals.map((x) => x.reason)).toEqual(["lean is not on PATH"]);
        const elan = path.join(h.deps.home ?? "", ".elan", "bin");
        writeTools(elan, ["lean"]);
        const ok = await startMission(repo, "m", h.deps);
        expect(ok.code).toBe(0);
        expect(fs.readFileSync(ok.unitPath ?? "", "utf8")).toContain(`:${elan}:`);
        const leanProbe = h.calls.find((c) => c[0] === "systemd-run" && c.includes(path.join(elan, "lean")));
        expect(leanProbe?.at(-1)).toBe("--version");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "fails closed when git can't tell whether the repo has a PROOF.bend",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      h.deps.run = override(h.deps.run, (_f, a) => (a.includes("ls-files") ? "!fatal: broken index" : null));
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(h.lines.join("\n")).toContain("broken index");
        expect(systemctlCalls(h)).toEqual([]);
        expect(fs.existsSync(h.deps.paths.releasesRoot)).toBe(false);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "refuses a tool binary inside the repo before probing any tool",
    withRepo(async (repo, store) => {
      plan(store);
      const inRepo = path.join(repo, "node_modules", ".bin");
      writeTools(inRepo, REQUIRED_TOOLS);
      const h = harness();
      h.deps.searchPath = inRepo;
      try {
        const r = await refusedWith(h, repo, "unit-code-in-repo");
        expect(r.refusals.length).toBe(REQUIRED_TOOLS.length);
        expect(h.calls.filter((c) => c[0] === "systemd-run")).toEqual([]);
        expect(h.calls.filter((c) => (c[0] ?? "").startsWith(repo))).toEqual([]);
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("a refused or declined start changes nothing", () => {
  test(
    "declined: no release, no recovery, no prune",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = halfMade(repo);
      const h = harness();
      h.deps.yes = false;
      h.deps.confirm = async () => false;
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(1);
        expect(r.refusals.map((x) => x.rule)).toEqual(["not-confirmed"]);
        expect(h.lines.some((l) => l.includes("will move half-made slice a"))).toBe(true);
        expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("partial");
        expect(fs.existsSync(h.deps.paths.releasesRoot)).toBe(false);
        expect(touchedRepo(h.calls)).toEqual([]);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "refused: the half-made worktree stays where it is",
    withRepo(async (repo, store) => {
      plan(store);
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"], dependsOn: ["b"] });
      const dir = halfMade(repo);
      const h = harness();
      try {
        await refusedWith(h, repo, "cyclic-graph");
        expect(fs.existsSync(path.join(dir, "README.md"))).toBe(true);
        expect(touchedRepo(h.calls)).toEqual([]);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "skips worktree recovery while the unit is active, and says so",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = halfMade(repo);
      const h = harness();
      h.state.active = true;
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        expect(r.recovered).toEqual([]);
        expect(fs.existsSync(path.join(dir, "README.md"))).toBe(true);
        expect(h.lines.some((l) => l.includes("is running, so half-made worktrees were left alone"))).toBe(
          true,
        );
        expect(h.calls.some((c) => c.includes("prune"))).toBe(false);
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("one repo path", () => {
  test(
    "refuses a repo path that is not the mission's stored repo root",
    withRepo(async (repo, store) => {
      plan(store);
      const copy = `${repo}-copy`;
      fs.cpSync(repo, copy, { recursive: true });
      const h = harness();
      try {
        const r = await refusedWith(h, copy, "repo-mismatch");
        expect(r.refusals.find((x) => x.rule === "repo-mismatch")?.reason).toContain(repo);
      } finally {
        h.cleanup();
        fs.rmSync(copy, { recursive: true, force: true });
      }
    }),
  );

  test(
    "a symlinked repo path uses the real path for the unit name and ExecStart",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      const link = path.join(h.tmp, "link");
      fs.symlinkSync(repo, link);
      try {
        const real = fs.realpathSync(repo);
        const r = await startMission(link, "m", h.deps);
        expect(r.code).toBe(0);
        expect(path.basename(r.unitPath ?? "")).toBe(unitName(real, runCommand));
        const text = fs.readFileSync(r.unitPath ?? "", "utf8");
        expect(text).toContain(`"run" "${real}" "m"`);
        expect(text).not.toContain(link);
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("the unit text", () => {
  test("escapes $ as $$ and % as %% in ExecStart, and systemd-analyze verify passes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-unit-test-"));
    try {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal ${USER} is what systemd must not expand
      const repoRoot = "/srv/a$HOME${USER}%n";
      const env = { workingDirectory: dir, envFile: path.join(dir, "env"), pathEnv: "/usr/bin:/bin" };
      const text = renderUnit({ repoRoot, slug: "m", node: NODE, releaseDir: dir, env });
      const exec = text.split("\n").find((l) => l.startsWith("ExecStart=")) ?? "";
      expect(exec).toContain('"/srv/a$$HOME$${USER}%%n"');
      expect(exec.replace(/\$\$/g, "").includes("$")).toBe(false);
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal ${USER} is what systemd must not expand
      expect(text).toContain("Description=pi-fabric-captain for /srv/a$HOME${USER}%%n");
      expect(verifyUnit(unitName(repoRoot, runCommand), text, runCommand)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("restarts on failure but not on the blocked exit code", () => {
    const env = { workingDirectory: "/r", envFile: "/e", pathEnv: "/usr/bin" };
    const text = renderUnit({ repoRoot: "/repo", slug: "m", node: "/n", releaseDir: "/r", env });
    expect(text).toContain(`\nRestart=on-failure\nRestartPreventExitStatus=${RUN_EXIT.blocked}\n`);
    expect(new Set(Object.values(RUN_EXIT)).size).toBe(3);
  });

  test("a crash exits RUN_EXIT.error, not the blocked code", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-crash-"));
    try {
      const script = (install: boolean) => {
        const file = path.join(dir, `crash-${install}.ts`);
        fs.writeFileSync(
          file,
          `import { installCrashExit } from ${JSON.stringify(CLI_SRC)};\n${install ? "installCrashExit();\n" : "void installCrashExit;\n"}setTimeout(() => { throw new Error("boom"); }, 0);\n`,
        );
        return spawnSync(process.execPath, [file], { encoding: "utf8", timeout: 30_000 }).status;
      };
      expect(script(false)).toBe(RUN_EXIT.blocked);
      expect(script(true)).toBe(RUN_EXIT.error);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(
    "start refuses a unit that systemd-analyze rejects",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      h.deps.run = override(h.deps.run, (f) => (f === "systemd-analyze" ? "!bad setting" : null));
      try {
        const r = await refusedWith(h, repo, "unit-invalid");
        expect(r.refusals[0]?.reason).toContain("bad setting");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "the unit file write replaces a symlink, not its target",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const target = path.join(h.tmp, "dotfiles-unit");
        fs.writeFileSync(target, "keep");
        fs.mkdirSync(h.deps.paths.unitDir, { recursive: true });
        const unitPath = path.join(h.deps.paths.unitDir, unitName(fs.realpathSync(repo), runCommand));
        fs.symlinkSync(target, unitPath);
        expect((await startMission(repo, "m", h.deps)).code).toBe(0);
        expect(fs.readFileSync(target, "utf8")).toBe("keep");
        expect(fs.lstatSync(unitPath).isSymbolicLink()).toBe(false);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "warns when the env file can be read by group or others",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        fs.mkdirSync(path.dirname(h.deps.paths.envFile), { recursive: true });
        fs.writeFileSync(h.deps.paths.envFile, "KEY=placeholder\n", { mode: 0o600 });
        await startMission(repo, "m", h.deps);
        expect(h.lines.some((l) => l.includes("chmod 600"))).toBe(false);
        fs.chmodSync(h.deps.paths.envFile, 0o644);
        await startMission(repo, "m", h.deps);
        expect(h.lines.some((l) => l.includes("mode 644") && l.includes("chmod 600"))).toBe(true);
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("release id", () => {
  test("a rebuilt dist under the same SHA gets a new release id, and a stale copy is never reused", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-release-"));
    try {
      const pkg = path.join(tmp, "pkg");
      fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
      git(pkg, ["init", "-q", "-b", "main"]);
      fs.writeFileSync(path.join(pkg, ".gitignore"), "/dist/\n");
      fs.writeFileSync(path.join(pkg, "package.json"), "{}\n");
      git(pkg, ["add", "."]);
      git(pkg, ["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qm", "init"]);
      const sha = git(pkg, ["rev-parse", "HEAD"]);
      fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "old");
      const first = releaseId(pkg, runCommand);
      expect(first.startsWith(`${sha}-`)).toBe(true);
      expect(first).not.toContain("dirty");
      const releases = path.join(tmp, "releases");
      writeRelease(planRelease(pkg, releases, runCommand));
      fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "new");
      const second = planRelease(pkg, releases, runCommand);
      expect(second.id).not.toBe(first);
      expect(second.id.startsWith(`${sha}-`)).toBe(true);
      writeRelease(second);
      expect(fs.readFileSync(path.join(second.dir, "dist", "cli.js"), "utf8")).toBe("new");
      fs.writeFileSync(path.join(second.dir, "dist", "cli.js"), "tampered");
      expect(() => writeRelease(second)).toThrow("does not match");
      const nested = path.join(pkg, "vendor", "captain");
      fs.mkdirSync(path.join(nested, "dist"), { recursive: true });
      fs.writeFileSync(path.join(nested, "dist", "cli.js"), "x");
      fs.writeFileSync(path.join(nested, "package.json"), "{}");
      expect(releaseId(nested, runCommand).startsWith("untracked-dirty-")).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("mission and plan rules", () => {
  for (const status of ["completed", "aborted"] as const) {
    test(
      `refuses a ${status} mission`,
      withRepo(async (repo, store) => {
        plan(store);
        const db = new DatabaseSync(path.join(repo, ".pi", "captains", "captain.sqlite"));
        db.prepare("UPDATE missions SET status = ? WHERE slug = 'm'").run(status);
        db.close();
        const h = harness();
        try {
          const r = await refusedWith(h, repo, "mission-finished");
          expect(r.refusals[0]?.reason).toBe(`mission m is ${status}`);
        } finally {
          h.cleanup();
        }
      }),
    );
  }

  test(
    "refuses a slice that depends on an unknown slice",
    withRepo(async (repo, store) => {
      plan(store);
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"], dependsOn: ["ghost"] });
      const h = harness();
      try {
        const r = await refusedWith(h, repo, "unknown-dependency");
        expect(r.refusals[0]?.reason).toBe("slice b depends on unknown slice ghost");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "refuses a symlinked .pi whose drive resolves outside the repo",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      const away = path.join(h.tmp, "away-pi");
      fs.renameSync(path.join(repo, ".pi"), away);
      fs.symlinkSync(away, path.join(repo, ".pi"));
      try {
        const r = await refusedWith(h, repo, "path-outside-drive");
        expect(r.refusals[0]?.reason).toContain("outside the repo");
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("worktree recovery guards", () => {
  test(
    "refuses when git still lists the worktree after prune",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = halfMade(repo);
      const h = harness();
      h.deps.run = override(h.deps.run, (_f, a) =>
        a.includes("worktree") && a.includes("list") ? `worktree ${dir}\n` : null,
      );
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(1);
        expect(r.refusals[0]?.reason).toContain("git still lists it after prune");
      } finally {
        h.cleanup();
      }
    }),
  );

  test("stillRegistered compares real paths", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-reg-"));
    try {
      const real = path.join(tmp, "real");
      fs.mkdirSync(real);
      fs.symlinkSync(real, path.join(tmp, "link"));
      const run: CommandRunner = () => ({ status: 0, stdout: `worktree ${real}/a\n`, stderr: "" });
      expect(stillRegistered(tmp, path.join(tmp, "link", "a"), run)).toBe(true);
      expect(stillRegistered(tmp, path.join(tmp, "other", "a"), run)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test(
    "detects a checkout locked as initializing even when its index exists",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = path.join(repo, ".pi", "captains", "m", "worktrees", "a");
      git(repo, ["worktree", "add", "-b", "captain/m/slice/a", dir, "main"]);
      const gitdir = git(dir, ["rev-parse", "--git-dir"]);
      expect(fs.existsSync(path.join(gitdir, "index"))).toBe(true);
      fs.writeFileSync(path.join(gitdir, "locked"), "initializing\n");
      expect(inspectWorktree(dir, runCommand)).toEqual({
        state: "half-checkout",
        detail: "checkout never finished (locked: initializing)",
      });
    }),
  );
});
