import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyRisk,
  integrateSlice,
  prepareBaseWorktree,
  prepareSliceWorktree,
  verifySlice,
} from "../src/captain/git-refinery.js";
import { CaptainStore } from "../src/captain/store.js";

function initGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-refinery-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Captain Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "captain@example.com"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# test\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  return dir;
}

function commitFile(cwd: string, relPath: string, content: string, message: string): string {
  const full = path.join(cwd, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  execFileSync("git", ["add", relPath], { cwd, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", message], { cwd, stdio: "ignore" });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
}

describe("Captain git Refinery", () => {
  test("classifyRisk detects security paths, Bend/formal law paths, and cross-harness reviewers", () => {
    const risk = classifyRisk(["src/auth/jwt.ts", "laws/quota.bend"], 120);
    expect(risk.reviewLenses).toBe(2);
    expect(risk.securitySensitive).toBe(true);
    expect(risk.formalSensitive).toBe(true);
    expect(risk.recommendedReviewers).toContain("herdr.reviewer");
    expect(risk.recommendedReviewers).toContain("herdr.agy-reviewer");
    expect(risk.recommendedReviewers).toContain("captain-security");
    expect(risk.recommendedReviewers).toContain("herdr.bend-prover");
  });

  test("rejects dirty trees, enforces SHA binding + security/formal gates, auto-reverts on post-merge failure, and merges cleanly", () => {
    const repo = initGitRepo();
    const store = new CaptainStore(repo);
    try {
      const mainBefore = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      store.initMission({ slug: "ship", goal: "Ship refinery" });
      const base = prepareBaseWorktree(store, "ship");
      expect(fs.existsSync(path.join(base.integrationDir, ".git"))).toBe(true);

      store.addSlice({ missionSlug: "ship", id: "s1", title: "Auth + quota", scopeGlobs: ["src/**"] });
      expect(store.claimSlice("ship", "s1").ok).toBe(true);
      const wt = prepareSliceWorktree(store, "ship", "s1");

      // Dirty worktree fails verify
      fs.writeFileSync(path.join(wt.worktreePath, "uncommitted.txt"), "dirty\n");
      const dirtyReceipt = verifySlice(store, "ship", "s1", { commands: ["true"] });
      expect(dirtyReceipt.dirty).toBe(true);
      expect(dirtyReceipt.passed).toBe(false);
      fs.unlinkSync(path.join(wt.worktreePath, "uncommitted.txt"));

      // Commit security + formal files
      commitFile(wt.worktreePath, "src/auth/token.ts", "export const ok = true;\n", "add auth");
      commitFile(wt.worktreePath, "src/quota-gate-laws.ts", "export const cap = 3;\n", "add laws");

      const okReceipt = verifySlice(store, "ship", "s1", { commands: ["true"] });
      expect(okReceipt.passed).toBe(true);
      expect(okReceipt.risk.securitySensitive).toBe(true);
      expect(okReceipt.risk.formalSensitive).toBe(true);

      // Integrate blocked until completed + review + security + formal pass
      const blocked1 = integrateSlice(store, "ship", "s1", { postMergeCommands: ["true"] });
      expect(blocked1.ok).toBe(false);
      expect(blocked1.reason).toContain("completed");

      store.markSliceCompleted("ship", "s1");
      store.recordReview("ship", "s1", "review", {
        reviewer: "rev1",
        runner: "herdr.reviewer",
        passed: true,
        findings: "PASS",
        recordedAt: Date.now(),
      });
      const blockedSec = integrateSlice(store, "ship", "s1", { postMergeCommands: ["true"] });
      expect(blockedSec.ok).toBe(false);
      expect(blockedSec.reason).toContain("Security-sensitive");
      expect(blockedSec.reason).toContain("Formal/stateful-law");

      store.recordReview("ship", "s1", "security", {
        reviewer: "sec",
        runner: "captain-security",
        passed: true,
        findings: "PASS",
        recordedAt: Date.now(),
      });
      store.recordReview("ship", "s1", "formal", {
        reviewer: "law",
        runner: "herdr.law-guard",
        passed: true,
        findings: "PASS",
        recordedAt: Date.now(),
      });

      // Post-merge test failure triggers auto-revert HEAD~1
      const integrationBefore = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: base.integrationDir,
        encoding: "utf8",
      }).trim();
      const reverted = integrateSlice(store, "ship", "s1", { postMergeCommands: ["false"] });
      expect(reverted.ok).toBe(false);
      expect(reverted.reverted).toBe(true);
      const integrationAfterRevert = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: base.integrationDir,
        encoding: "utf8",
      }).trim();
      expect(integrationAfterRevert).toBe(integrationBefore);

      // Re-complete and integrate cleanly
      store.markSliceCompleted("ship", "s1");
      const merged = integrateSlice(store, "ship", "s1", { postMergeCommands: ["true"] });
      expect(merged.ok).toBe(true);
      expect(merged.reverted).toBe(false);
      expect(fs.existsSync(wt.worktreePath)).toBe(false);

      // Root main branch stayed untouched
      const mainAfter = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      expect(mainAfter).toBe(mainBefore);
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
