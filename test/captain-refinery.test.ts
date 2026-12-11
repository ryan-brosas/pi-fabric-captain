import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  integrateSlice,
  prepareBaseWorktree,
  prepareSliceWorktree,
  refKind,
  verifySlice,
} from "../src/captain/git-refinery.js";
import { LENSES, type Lens } from "../src/captain/kernel.js";
import { classifyRisk, LENS_TEMPLATES } from "../src/captain/risk.js";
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
  return head(cwd);
}

function commitBytes(cwd: string, relPath: string, bytes: Buffer, message: string): string {
  const full = path.join(cwd, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, bytes);
  execFileSync("git", ["add", relPath], { cwd, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", message], { cwd, stdio: "ignore" });
  return head(cwd);
}

function head(cwd: string, ref = "HEAD"): string {
  return execFileSync("git", ["rev-parse", ref], { cwd, encoding: "utf8" }).trim();
}

function pass(lens: Lens, patchId: string) {
  return {
    lens,
    runner: LENS_TEMPLATES[lens].runner,
    passed: true,
    patchId,
    findings: "PASS",
    recordedAt: 1,
  };
}

describe("Captain risk classification and lens table", () => {
  test("classifyRisk returns the kernel risk facts, their paths and the required lenses", () => {
    const sec = classifyRisk(["src/auth/jwt.ts", "laws/quota.bend"], 120);
    expect(sec).toMatchObject({
      lines: 120,
      security: true,
      stateful: false,
      bend: true,
      laws: false,
      securityPaths: ["src/auth/jwt.ts"],
      bendPaths: ["laws/quota.bend"],
      statefulPaths: [],
      lenses: ["reviewer", "agy-reviewer", "security-reviewer", "bend-prover"],
    });

    const both = classifyRisk(["src/quota-gate.ts", "src/kernel/main.bend"], 10);
    expect(both.lenses).toEqual(["reviewer", "law-guard", "bend-prover"]);
    expect(both.statefulPaths).toEqual(["src/quota-gate.ts"]);

    for (const lawFile of ["laws/slice.laws.ts", "src/captain/kernel/LAWS.bend", "kernel/SPEC.bend"]) {
      const r = classifyRisk([lawFile], 5);
      expect(r.laws).toBe(true);
      expect(r.lawPaths).toEqual([lawFile]);
    }
    expect(classifyRisk(["src/captain/kernel/PROOF.bend"], 5).laws).toBe(false);
    expect(classifyRisk(["README.md"], 80).lenses).toEqual(["reviewer"]);
  });

  test("every lens runs the built-in template of the same name", () => {
    expect(Object.keys(LENS_TEMPLATES).sort()).toEqual([...LENSES].sort());
    for (const lens of LENSES) {
      expect(LENS_TEMPLATES[lens]).toEqual({ template: lens, runner: `herdr.${lens}` });
      expect(fs.existsSync(path.resolve(import.meta.dir, "../templates", `${lens}.md`))).toBe(true);
    }
  });

  test("refKind classifies git refs before any write", () => {
    const m = { slug: "ship", baseBranch: "develop", integrationBranch: "captain/ship/integration" };
    expect(refKind(m, "captain/ship/integration")).toBe("integration");
    expect(refKind(m, "refs/heads/captain/ship/slice/s1")).toBe("slice");
    expect(refKind(m, "develop")).toBe("main");
    expect(refKind(m, "main")).toBe("main");
    expect(refKind(m, "master")).toBe("main");
    expect(refKind(m, "captain/other/slice/s1")).toBe("other");
    expect(refKind(m, "captain/ship/slice/")).toBe("other");
    expect(refKind(m, "slice/ship/s1")).toBe("other");
  });
});

describe("Captain git Refinery on the kernel merge gate", () => {
  test("binds verify to the SHA and reviews to the patch-id, requires each lens, auto-reverts, and merges", () => {
    const repo = initGitRepo();
    const store = new CaptainStore(repo);
    try {
      const mainBefore = head(repo);
      store.initMission({ slug: "ship", goal: "Ship refinery" });
      const base = prepareBaseWorktree(store, "ship");
      expect(base.integrationBranch).toBe("captain/ship/integration");
      expect(fs.existsSync(path.join(base.integrationDir, ".git"))).toBe(true);

      store.addSlice({ missionSlug: "ship", id: "s1", title: "Auth + quota", scopeGlobs: ["src/**"] });
      expect(store.claimSlice("ship", "s1").ok).toBe(true);
      const wt = prepareSliceWorktree(store, "ship", "s1");
      expect(wt.branchName).toBe("captain/ship/slice/s1");

      const empty = verifySlice(store, "ship", "s1", { commands: ["true"] });
      expect(empty.patchId).toBe("");
      expect(empty.passed).toBe(false);
      expect(empty.commands).toEqual([]);

      fs.writeFileSync(path.join(wt.worktreePath, "uncommitted.txt"), "dirty\n");
      const dirty = verifySlice(store, "ship", "s1", { commands: ["true"] });
      expect(dirty.dirty).toBe(true);
      expect(dirty.passed).toBe(false);
      fs.unlinkSync(path.join(wt.worktreePath, "uncommitted.txt"));

      commitFile(wt.worktreePath, "src/auth/token.ts", "export const ok = true;\n", "add auth");
      commitFile(wt.worktreePath, "src/quota-gate.ts", "export const cap = 3;\n", "add quota gate");
      const first = verifySlice(store, "ship", "s1", { commands: ["true"] });
      expect(first.passed).toBe(true);
      expect(first.patchId).toMatch(/^[0-9a-f]{40}$/);
      expect(first.risk.lenses).toEqual(["reviewer", "security-reviewer", "law-guard"]);

      const notDone = integrateSlice(store, "ship", "s1", { postMergeCommands: ["true"] });
      expect(notDone.reason).toBe("Slice status must be 'completed', got 'in_progress'");

      store.markSliceCompleted("ship", "s1");
      store.recordReview("ship", "s1", pass("reviewer", first.patchId));
      const needLenses = integrateSlice(store, "ship", "s1", { postMergeCommands: ["true"] });
      expect(needLenses.ok).toBe(false);
      expect(needLenses.reason).toBe(
        "Missing a passing security-reviewer review; Missing a passing law-guard review",
      );

      store.recordReview("ship", "s1", pass("security-reviewer", first.patchId));
      store.recordReview("ship", "s1", pass("law-guard", first.patchId));
      expect(() =>
        store.recordReview("ship", "s1", {
          ...pass("reviewer", first.patchId),
          lens: "captain-security" as Lens,
        }),
      ).toThrow("Unknown review lens: captain-security");

      const newHead = commitFile(
        wt.worktreePath,
        "src/auth/more.ts",
        "export const more = 1;\n",
        "more auth",
      );
      const drift = integrateSlice(store, "ship", "s1", { postMergeCommands: ["true"] });
      expect(drift.ok).toBe(false);
      expect(drift.reason).toContain(
        `SHA drift detected: verified ${first.headSha}, live HEAD is ${newHead}`,
      );

      const second = verifySlice(store, "ship", "s1", { commands: ["true"] });
      expect(second.passed).toBe(true);
      expect(second.patchId).not.toBe(first.patchId);
      const stale = integrateSlice(store, "ship", "s1", { postMergeCommands: ["true"] });
      expect(stale.ok).toBe(false);
      expect(stale.reason).toBe(
        ["reviewer", "security-reviewer", "law-guard"]
          .map((l) => `Missing a passing ${l} review of this change (patch-id changed)`)
          .join("; "),
      );

      for (const lens of second.risk.lenses) store.recordReview("ship", "s1", pass(lens, second.patchId));
      const integrationBefore = head(base.integrationDir);
      const reverted = integrateSlice(store, "ship", "s1", { postMergeCommands: ["false"] });
      expect(reverted.ok).toBe(false);
      expect(reverted.reverted).toBe(true);
      expect(head(base.integrationDir)).toBe(integrationBefore);
      expect(store.getSlice("ship", "s1")?.status).toBe("reverted");

      store.markSliceCompleted("ship", "s1");
      const merged = integrateSlice(store, "ship", "s1", { postMergeCommands: ["true"] });
      expect(merged.ok).toBe(true);
      expect(merged.reverted).toBe(false);
      expect(head(repo, "captain/ship/integration")).toBe(merged.mergeSha as string);
      expect(store.getSlice("ship", "s1")?.status).toBe("integrated");
      expect(fs.existsSync(wt.worktreePath)).toBe(false);
      expect(head(repo)).toBe(mainBefore);
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("binds reviews to binary content, counts only passing reviews, needs bend-prover for .bend, and merges the verified commit into the integration branch only", () => {
    const repo = initGitRepo();
    execFileSync("git", ["config", "color.ui", "always"], { cwd: repo, stdio: "ignore" });
    const store = new CaptainStore(repo);
    try {
      const mainBefore = head(repo);
      store.initMission({ slug: "bin", goal: "Binary review binding" });
      const base = prepareBaseWorktree(store, "bin");
      store.addSlice({
        missionSlug: "bin",
        id: "b1",
        title: "Logo + kernel",
        scopeGlobs: ["assets/**", "src/**"],
      });
      expect(store.claimSlice("bin", "b1").ok).toBe(true);
      const wt = prepareSliceWorktree(store, "bin", "b1");

      commitBytes(wt.worktreePath, "assets/logo.bin", Buffer.from([0, 1, 2, 3, 255, 0, 7]), "logo v1");
      commitFile(wt.worktreePath, "src/kernel/extra.bend", "def main() -> u32:\n  0\n", "bend");
      const first = verifySlice(store, "bin", "b1", { commands: ["true"] });
      expect(first.passed).toBe(true);
      expect(first.patchId).toMatch(/^[0-9a-f]{40}$/);
      expect(first.risk.lenses).toEqual(["reviewer", "bend-prover"]);
      store.markSliceCompleted("bin", "b1");

      store.recordReview("bin", "b1", pass("reviewer", first.patchId));
      store.recordReview("bin", "b1", {
        ...pass("bend-prover", first.patchId),
        passed: false,
        findings: "FAIL",
      });
      const failed = integrateSlice(store, "bin", "b1", { postMergeCommands: ["true"] });
      expect(failed.ok).toBe(false);
      expect(failed.reason).toBe("Missing a passing bend-prover review");
      store.recordReview("bin", "b1", pass("bend-prover", first.patchId));

      commitBytes(wt.worktreePath, "assets/logo.bin", Buffer.from([0, 1, 2, 3, 255, 0, 8]), "logo v2");
      const second = verifySlice(store, "bin", "b1", { commands: ["true"] });
      expect(second.passed).toBe(true);
      expect(second.patchId).toMatch(/^[0-9a-f]{40}$/);
      expect(second.patchId).not.toBe(first.patchId);
      const stale = integrateSlice(store, "bin", "b1", { postMergeCommands: ["true"] });
      expect(stale.ok).toBe(false);
      expect(stale.reason).toContain("Missing a passing reviewer review of this change (patch-id changed)");

      for (const lens of second.risk.lenses) store.recordReview("bin", "b1", pass(lens, second.patchId));
      execFileSync("git", ["switch", "-q", "-c", "elsewhere"], { cwd: base.integrationDir, stdio: "ignore" });
      const elsewhereBefore = head(repo, "elsewhere");
      const wrongRef = integrateSlice(store, "bin", "b1", { postMergeCommands: ["true"] });
      expect(wrongRef.ok).toBe(false);
      expect(wrongRef.reason).toBe(
        "Integration worktree has refs/heads/elsewhere checked out, not captain/bin/integration",
      );
      expect(head(repo, "elsewhere")).toBe(elsewhereBefore);

      execFileSync("git", ["switch", "-q", "captain/bin/integration"], {
        cwd: base.integrationDir,
        stdio: "ignore",
      });
      const merged = integrateSlice(store, "bin", "b1", { postMergeCommands: ["true"] });
      expect(merged.ok).toBe(true);
      expect(head(repo, "captain/bin/integration")).toBe(merged.mergeSha as string);
      expect(head(repo, `${merged.mergeSha}^2`)).toBe(second.headSha);
      expect(head(repo)).toBe(mainBefore);
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("refuses an oversized diff and unapproved law-file edits, even with every lens passing", () => {
    const repo = initGitRepo();
    const store = new CaptainStore(repo);
    try {
      store.initMission({ slug: "gate", goal: "Gate limits" });
      const base = prepareBaseWorktree(store, "gate");
      const integrationBefore = head(base.integrationDir);
      store.addSlice({ missionSlug: "gate", id: "big", title: "Big", scopeGlobs: ["docs/**"] });
      store.addSlice({ missionSlug: "gate", id: "law", title: "Law", scopeGlobs: ["laws/**"] });

      const cases = [
        { id: "big", file: "docs/big.txt", body: "line\n".repeat(301), reason: "Diff is 301 lines, too big" },
        {
          id: "law",
          file: "laws/slice.laws.ts",
          body: "export const law = 1;\n",
          reason: "Edits law files (laws/slice.laws.ts); needs an approved law-edit card",
        },
      ];
      for (const c of cases) {
        expect(store.claimSlice("gate", c.id).ok).toBe(true);
        const wt = prepareSliceWorktree(store, "gate", c.id);
        commitFile(wt.worktreePath, c.file, c.body, c.id);
        const receipt = verifySlice(store, "gate", c.id, { commands: ["true"] });
        expect(receipt.passed).toBe(true);
        store.markSliceCompleted("gate", c.id);
        for (const lens of receipt.risk.lenses) store.recordReview("gate", c.id, pass(lens, receipt.patchId));
        const res = integrateSlice(store, "gate", c.id, { postMergeCommands: ["true"] });
        expect(res.ok).toBe(false);
        expect(res.reason).toContain(c.reason);
      }
      expect(store.getSlice("gate", "big")?.verifyReceipt?.risk.lenses).toEqual(["reviewer", "agy-reviewer"]);
      expect(store.getSlice("gate", "law")?.verifyReceipt?.risk.lenses).toEqual(["reviewer", "law-guard"]);
      expect(head(base.integrationDir)).toBe(integrationBefore);
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
