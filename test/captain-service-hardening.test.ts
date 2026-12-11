import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCommand } from "../src/captain/service/exec.js";
import { contentHash, planRelease, STAMP_FILE, writeRelease } from "../src/captain/service/release.js";
import { startMission } from "../src/captain/service/start.js";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { renderUnit, unitName, verifyUnit } from "../src/captain/service/unit.js";
import { halfMade, harness, override, plan, stampBuild, systemctlCalls } from "./service-harness.js";
import { git, withRepo } from "./step-fixtures.js";

const CLI_SRC = path.resolve(import.meta.dir, "..", "src", "cli.ts");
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
        // Nit 7: start asks whether the unit runs before asking to move anything; that read is the only call.
        expect(systemctlCalls(h)).toEqual([
          ["systemctl", "--user", "is-active", unitName(fs.realpathSync(repo), runCommand)],
        ]);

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
        expect(verbs).toEqual(["is-active", "stop", "daemon-reload", "enable", "reset-failed", "restart"]);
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
      const text = renderUnit({
        repoRoot: "/srv/repo",
        unit: "pi-fabric-captain@x.service",
        node: NODE,
        releaseDir: dir,
        env,
      });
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
      const text = renderUnit({
        repoRoot: "/srv/a$B",
        unit: "pi-fabric-captain@x.service",
        node,
        releaseDir: dir,
        env,
      });
      const exec = text.split("\n").find((l) => l.startsWith("ExecStart=")) ?? "";
      expect(exec.startsWith(`ExecStart="${bin.replace("%", "%%")}/node" `)).toBe(true);
      expect(exec).toContain('"/srv/a$$B"');
      expect(verifyUnit(unitName("/srv/a$B", runCommand), text, runCommand)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A git repo at `<tmp>/pkg` with `/dist/` ignored and one commit; returns its path. */
function pkgRepo(tmp: string): string {
  const pkg = path.join(tmp, "pkg");
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  git(pkg, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(pkg, ".gitignore"), "/dist/\n");
  fs.writeFileSync(path.join(pkg, "package.json"), "{}\n");
  fs.writeFileSync(path.join(pkg, "src.txt"), "v1\n");
  commitAll(pkg, "v1");
  return pkg;
}

function commitAll(pkg: string, msg: string): string {
  git(pkg, ["add", "."]);
  git(pkg, ["-c", "user.name=t", "-c", "user.email=t@e", "commit", "-qm", msg]);
  return git(pkg, ["rev-parse", "HEAD"]);
}

describe("release label", () => {
  test("should-fix 3: a dist built from an older commit is refused, and a dirty build stays -dirty", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-stamp-"));
    try {
      const pkg = pkgRepo(tmp);
      const releases = path.join(tmp, "releases");
      // Commit, build, commit again without rebuilding: refused, never labelled with the new SHA.
      fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "built from v1");
      stampBuild(pkg);
      const v1 = git(pkg, ["rev-parse", "HEAD"]);
      expect(planRelease(pkg, releases, runCommand).id.startsWith(`${v1}-`)).toBe(true);
      fs.writeFileSync(path.join(pkg, "src.txt"), "v2\n");
      const v2 = commitAll(pkg, "v2");
      expect(() => planRelease(pkg, releases, runCommand)).toThrow(`was built from ${v1}, but HEAD is ${v2}`);
      // No stamp at all in a checkout: refused too.
      fs.rmSync(path.join(pkg, "dist", STAMP_FILE));
      expect(() => planRelease(pkg, releases, runCommand)).toThrow("no build stamp");
      // A dirty build, then git stash: the label still says dirty.
      fs.writeFileSync(path.join(pkg, "src.txt"), "uncommitted\n");
      stampBuild(pkg);
      git(pkg, ["stash", "-q"]);
      expect(git(pkg, ["status", "--porcelain"])).toBe("");
      expect(planRelease(pkg, releases, runCommand).id.startsWith(`${v2}-dirty-`)).toBe(true);
      expect(fs.existsSync(releases)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("nit 5: the content hash frames names and lengths, so moved bytes change it", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-hash-"));
    try {
      const tree = (name: string, files: Record<string, string>) => {
        const root = path.join(tmp, name);
        fs.mkdirSync(path.join(root, "dist"), { recursive: true });
        fs.writeFileSync(path.join(root, "package.json"), "{}");
        for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(root, "dist", f), c);
        return root;
      };
      // Unframed, both feed "x\0y\0z": file x holding "y\0z", or an empty x then y holding "z".
      const one = tree("one", { x: "y\0z" });
      const two = tree("two", { x: "", y: "z" });
      expect(contentHash(one)).not.toBe(contentHash(two));
      // Should-fix 3 (M7): with type and name framed but no length, both feed "f\0x\0Af\0y\0B".
      const three = tree("three", { x: "A", y: "B" });
      const four = tree("four", { x: "Af\0y\0B" });
      expect(contentHash(three)).not.toBe(contentHash(four));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("tests for surviving mutants", () => {
  test("should-fix 4a: writeRelease refuses a dist that changed after planRelease", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-race-"));
    try {
      const pkg = pkgRepo(tmp);
      fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "planned");
      stampBuild(pkg);
      const release = planRelease(pkg, path.join(tmp, "releases"), runCommand);
      fs.writeFileSync(path.join(pkg, "dist", "cli.js"), "rebuilt mid-start");
      expect(() => writeRelease(release)).toThrow("dist changed during start");
      expect(fs.existsSync(release.dir)).toBe(false);
      expect(fs.readdirSync(path.join(tmp, "releases"))).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

test("should-fix 4b: an unhandled rejection exits RUN_EXIT.error, not the blocked code", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-reject-"));
  try {
    const script = (install: boolean) => {
      const file = path.join(dir, `reject-${install}.ts`);
      fs.writeFileSync(
        file,
        `import { installCrashExit } from ${JSON.stringify(CLI_SRC)};\n${install ? "installCrashExit();\n" : "void installCrashExit;\n"}void Promise.reject(new Error("boom"));\nsetTimeout(() => {}, 1000);\n`,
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
  "should-fix 4c: warns about an env file of mode 640, readable by the group",
  withRepo(async (repo, store) => {
    plan(store);
    const h = harness();
    try {
      fs.mkdirSync(path.dirname(h.deps.paths.envFile), { recursive: true });
      fs.writeFileSync(h.deps.paths.envFile, "KEY=placeholder\n", { mode: 0o640 });
      fs.chmodSync(h.deps.paths.envFile, 0o640);
      expect((await startMission(repo, "m", h.deps)).code).toBe(0);
      expect(h.lines.some((l) => l.includes("mode 640") && l.includes("chmod 600"))).toBe(true);
    } finally {
      h.cleanup();
    }
  }),
);

test(
  "should-fix 4d: a failed git worktree prune refuses the start",
  withRepo(async (repo, store) => {
    plan(store);
    halfMade(repo);
    const h = harness();
    h.deps.run = override(h.deps.run, (_f, a) =>
      a.includes("worktree") && a.includes("prune") ? "!fatal: prune exploded" : null,
    );
    try {
      const r = await startMission(repo, "m", h.deps);
      expect(r.code).toBe(1);
      expect(r.refusals.map((x) => x.rule)).toEqual(["broken-worktree"]);
      expect(r.refusals[0]?.reason).toContain("git worktree prune failed: fatal: prune exploded");
      expect(r.recovered).toEqual([]);
      expect(systemctlCalls(h).some((c) => c[2] === "enable" || c[2] === "restart")).toBe(false);
    } finally {
      h.cleanup();
    }
  }),
);
