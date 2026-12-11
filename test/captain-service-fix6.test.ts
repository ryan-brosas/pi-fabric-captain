import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { harness, plan, refusedWith } from "./service-harness.js";
import { withRepo } from "./step-fixtures.js";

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
