import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runCommand } from "../src/captain/service/exec.js";
import { startMission } from "../src/captain/service/start.js";
import { applyRecovery, inspectWorktree } from "../src/captain/service/worktree-recovery.js";
import { halfMade, harness, plan, refusedWith } from "./service-harness.js";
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
