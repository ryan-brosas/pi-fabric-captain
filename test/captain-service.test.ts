import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareSliceWorktree } from "../src/captain/git-refinery.js";
import { runCommand } from "../src/captain/service/exec.js";
import { checkDrivePaths, findCycle } from "../src/captain/service/preflight.js";
import { startMission } from "../src/captain/service/start.js";
import { probeTools, REQUIRED_TOOLS, resolveTools } from "../src/captain/service/tools.js";
import { renderUnit, unitName, verifyUnit } from "../src/captain/service/unit.js";
import { main } from "./cli-harness.js";
import { fakeTool, harness, plan, refusedWith, systemctlCalls } from "./service-harness.js";
import { commitFile, git, withRepo } from "./step-fixtures.js";

describe("start pre-flight refuses", () => {
  test(
    "a cyclic slice graph",
    withRepo(async (repo, store) => {
      plan(store);
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"], dependsOn: ["c"] });
      store.addSlice({ missionSlug: "m", id: "c", title: "C", scopeGlobs: ["c/**"], dependsOn: ["b"] });
      const h = harness();
      try {
        const r = await refusedWith(h, repo, "cyclic-graph");
        expect(r.refusals[0]?.reason).toContain("b -> c -> b");
        expect(
          findCycle([
            { id: "x", dependsOn: ["y"] },
            { id: "y", dependsOn: [] },
          ]),
        ).toBeNull();
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "a slice without a file scope",
    withRepo(async (repo, store) => {
      plan(store);
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: [] });
      const h = harness();
      try {
        const r = await refusedWith(h, repo, "slice-without-scope");
        expect(r.refusals.find((x) => x.rule === "slice-without-scope")?.reason).toContain("slice b");
      } finally {
        h.cleanup();
      }
    }),
  );

  for (const unset of ["tokens", "minutes"] as const) {
    test(
      `an unset ${unset} cap`,
      withRepo(async (repo, store) => {
        plan(store, { [unset]: null });
        const h = harness();
        try {
          const r = await refusedWith(h, repo, "caps-unset");
          expect(r.refusals.find((x) => x.rule === "caps-unset")?.reason).toContain(`${unset}: unset`);
        } finally {
          h.cleanup();
        }
      }),
    );
  }

  test(
    "a machine that is not Linux, before running any systemd tool",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      h.deps.platform = "darwin";
      try {
        await refusedWith(h, repo, "not-linux");
        expect(h.calls.some((c) => c[0]?.startsWith("systemd"))).toBe(false);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "git older than 2.41 inside the unit environment",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      h.probe.set("git", { status: 0, stdout: "git version 2.40.1\n", stderr: "" });
      try {
        const r = await refusedWith(h, repo, "old-git");
        expect(r.refusals[0]?.reason).toContain("2.40.1");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "a tool that fails inside the exact unit environment",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      h.probe.set("hc", { status: 127, stdout: "", stderr: "hc: libfoo.so: not found\n" });
      try {
        const r = await refusedWith(h, repo, "tool-fails");
        expect(r.refusals[0]?.reason).toContain("libfoo.so");
        const hcProbe = h.calls.find((c) => c[0] === "systemd-run" && c.includes(path.join(h.bin, "hc")));
        expect(hcProbe).toContain("--wait");
        expect(hcProbe).toContain("--user");
        expect(hcProbe).toContain(`PATH=${h.bin}:/usr/bin:/bin`);
        expect(hcProbe).toContain(`EnvironmentFile=-${h.deps.paths.envFile}`);
        // The release is written only after confirmation, so probes run from an empty temp folder.
        const probeDir = path.join(os.tmpdir(), "captain-probe-");
        expect(hcProbe?.some((a) => a.startsWith(`--working-directory=${probeDir}`))).toBe(true);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "a tool missing from PATH",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness(REQUIRED_TOOLS.filter((t) => t !== "agy"));
      try {
        const r = await refusedWith(h, repo, "tool-missing");
        expect(r.refusals[0]?.reason).toBe("agy is not on PATH");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "unit code inside the mission repo",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      h.deps.paths.releasesRoot = path.join(repo, "releases");
      try {
        const r = await refusedWith(h, repo, "unit-code-in-repo");
        expect(r.refusals[0]?.reason).toContain("release");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "driveDir, integrationDir or a slice worktree outside .pi/captains/<slug>",
    withRepo(async (repo, store) => {
      plan(store);
      const mission = store.getMission("m");
      if (!mission) throw new Error("no mission");
      const slices = store.listSlices("m");
      expect(checkDrivePaths(mission, slices)).toEqual([]);
      const away = path.join(repo, "elsewhere");
      const bad = checkDrivePaths(
        { ...mission, driveDir: away, integrationDir: path.join(mission.driveDir, "..", "integration") },
        slices.map((s) => ({ ...s, worktreePath: path.join(mission.driveDir, "..", "other", s.id) })),
      );
      expect(bad.map((b) => b.reason.split(" ")[0])).toEqual(["driveDir", "integrationDir", "slice"]);
      expect(new Set(bad.map((b) => b.rule))).toEqual(new Set(["path-outside-drive"]));
      store.setSliceWorktree("m", "a", "/tmp/not-captain", "captain/m/slice/a");
      const h = harness();
      try {
        await refusedWith(h, repo, "path-outside-drive");
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("start recovers a half-made slice worktree", () => {
  test(
    "moves a non-empty folder with no .git aside, and the next claim adds the worktree again",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = path.join(repo, ".pi", "captains", "m", "worktrees", "a");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "README.md"), "partial");
      const h = harness();
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        expect(r.recovered.map((x) => [x.sliceId, x.state])).toEqual([["a", "no-git"]]);
        expect(fs.readFileSync(path.join(r.recovered[0]?.movedTo ?? "", "README.md"), "utf8")).toBe(
          "partial",
        );
        expect(prepareSliceWorktree(store, "m", "a").worktreePath).toBe(dir);
        expect(git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("captain/m/slice/a");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "moves a .git with a half-done checkout aside, keeps the branch, and the next claim checks it out",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = path.join(repo, ".pi", "captains", "m", "worktrees", "a");
      git(repo, ["worktree", "add", "-b", "captain/m/slice/a", dir, "main"]);
      commitFile(dir, "a/x.txt", "work\n");
      const tip = git(dir, ["rev-parse", "HEAD"]);
      const gitdir = git(dir, ["rev-parse", "--git-dir"]);
      fs.writeFileSync(path.join(gitdir, "locked"), "initializing\n");
      fs.rmSync(path.join(gitdir, "index"));
      const h = harness();
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        expect(r.recovered.map((x) => [x.sliceId, x.state])).toEqual([["a", "half-checkout"]]);
        prepareSliceWorktree(store, "m", "a");
        expect(git(dir, ["rev-parse", "HEAD"])).toBe(tip);
        expect(git(dir, ["status", "--porcelain"])).toBe("");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "refuses, with a reason, a worktree that is its own repo",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = path.join(repo, ".pi", "captains", "m", "worktrees", "a");
      fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
      const h = harness();
      try {
        const r = await refusedWith(h, repo, "broken-worktree");
        expect(r.refusals[0]?.reason).toContain("move it away by hand");
        expect(fs.existsSync(path.join(dir, ".git"))).toBe(true);
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("the generated unit", () => {
  test(
    "pins tools in a fixed PATH, loads the env file, runs the release, and passes systemd-analyze verify",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        const name = path.basename(r.unitPath ?? "");
        expect(name).toBe(unitName(repo, runCommand));
        expect(name.startsWith("pi-fabric-captain@")).toBe(true);
        const text = fs.readFileSync(r.unitPath ?? "", "utf8");
        const release = fs.readdirSync(h.deps.paths.releasesRoot);
        expect(release.length).toBe(1);
        const releaseDir = path.join(h.deps.paths.releasesRoot, release[0] ?? "");
        expect(fs.existsSync(path.join(releaseDir, "dist", "cli.js"))).toBe(true);
        expect(text).toContain(`Environment="PATH=${h.bin}:/usr/bin:/bin"`);
        expect(text).toContain(`EnvironmentFile=-${h.deps.paths.envFile}`);
        expect(text).toContain(`WorkingDirectory=${releaseDir}`);
        expect(text).toContain(`ExecStart="${path.join(h.bin, "node")}" "${releaseDir}/dist/cli.js" "run"`);
        expect(text).not.toContain("bend");
        const node = resolveTools(["node"], process.env.PATH ?? "").pins[0]?.path ?? "";
        const real = renderUnit({
          repoRoot: repo,
          unit: name,
          node,
          releaseDir,
          env: { workingDirectory: releaseDir, envFile: h.deps.paths.envFile, pathEnv: "/usr/bin:/bin" },
        });
        expect(verifyUnit(name, real, runCommand)).toBeNull();
        expect(
          verifyUnit(name, real.replace(/^ExecStart=.*$/m, "ExecStart=relative/node"), runCommand),
        ).not.toBeNull();
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "pins bend only when the repo has a PROOF.bend",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "kernel/PROOF.bend", "# proof\n");
      const h = harness([...REQUIRED_TOOLS]);
      try {
        await refusedWith(h, repo, "tool-missing");
        // The fake bend exits 1 on --version, like Bend 2.0.41; lean joins whenever bend does.
        for (const t of ["bend", "lean"]) fs.writeFileSync(path.join(h.bin, t), fakeTool(t), { mode: 0o755 });
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        const bendProbe = h.calls.find((c) => c[0] === "systemd-run" && c.includes(path.join(h.bin, "bend")));
        expect(bendProbe?.slice(-2)).toEqual([path.join(h.bin, "bend"), "--help"]);
        expect(h.calls.some((c) => c[0] === "systemd-run" && c.includes(path.join(h.bin, "lean")))).toBe(
          true,
        );
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("first start", () => {
  test(
    "shows the unit and, non-interactive, installs nothing without --yes",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      h.deps.yes = false;
      try {
        const code = await main(["start", repo, "m"], { start: h.deps, out: () => {}, err: () => {} });
        expect(code).toBe(1);
        expect(h.lines.some((l) => l.includes("[Service]"))).toBe(true);
        expect(h.lines.some((l) => l.includes("needs --yes"))).toBe(true);
        expect(fs.existsSync(h.deps.paths.unitDir)).toBe(false);
        expect(systemctlCalls(h)).toEqual([]);
        h.lines.length = 0;
        expect(await main(["start", repo, "m", "--yes"], { start: { ...h.deps, yes: true } })).toBe(0);
        const name = unitName(repo, runCommand);
        expect(systemctlCalls(h).map((c) => c.slice(2))).toEqual([
          ["daemon-reload"],
          ["enable", name],
          ["reset-failed", name],
          ["restart", name],
        ]);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "asks on a terminal, and does not ask again while the unit is unchanged",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      const asked: string[] = [];
      let answer = false;
      h.deps.yes = false;
      h.deps.confirm = async (q) => {
        asked.push(q);
        return answer;
      };
      try {
        expect((await startMission(repo, "m", h.deps)).code).toBe(1);
        answer = true;
        expect((await startMission(repo, "m", h.deps)).code).toBe(0);
        expect((await startMission(repo, "m", h.deps)).code).toBe(0);
        expect(asked.length).toBe(2);
        expect(systemctlCalls(h).at(-1)?.[2]).toBe("start");
      } finally {
        h.cleanup();
      }
    }),
  );
});

const userBus = process.env.XDG_RUNTIME_DIR && fs.existsSync(path.join(process.env.XDG_RUNTIME_DIR, "bus"));

test.skipIf(!userBus)("live: a harmless command runs in a transient unit with the unit's environment", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-live-"));
  try {
    const env = { workingDirectory: dir, envFile: path.join(dir, "env"), pathEnv: "/usr/bin:/bin" };
    const ok = probeTools([{ name: "true", path: "/usr/bin/true" }], env, runCommand);
    expect(ok.refusals).toEqual([]);
    expect(ok.versions.has("true")).toBe(true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
