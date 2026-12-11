import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  integrateSlice,
  parseGitVersion,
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

  test("Captain's own gate code needs law-guard", () => {
    const gateFiles = [
      "src/captain/kernel.ts",
      "src/captain/kernel/kernel.mjs",
      "src/captain/kernel/kernel.d.mts",
      "scripts/check-kernel.ts",
      "src/captain/risk.ts",
      "src/captain/caps.ts",
      "src/captain/scope.ts",
      "src/captain/store.ts",
      "src/captain/store-workers.ts",
      "src/captain/git-refinery.ts",
      "src/captain/step/decide.ts",
      "src/captain/step/runner.ts",
    ];
    for (const file of gateFiles) expect(classifyRisk([file], 10).lenses).toContain("law-guard");
    expect(classifyRisk(["src/app/main.ts"], 10).lenses).toEqual(["reviewer"]);
    expect(classifyRisk(["src/captain/types.ts"], 10).lenses).toEqual(["reviewer"]);
  });

  test("the worker boundary needs security-reviewer", () => {
    const boundary = [
      "src/captain/provider.ts",
      "src/herdr/spawn-fence.ts",
      "src/herdr/runner-factory.ts",
      "src/herdr-runners.ts",
      "src/captain/step/hc-host.ts",
      "src/cli.ts",
      "src/herdr/settlement.ts",
      "src/herdr/hc-client.ts",
    ];
    for (const file of boundary) expect(classifyRisk([file], 10).lenses).toContain("security-reviewer");
    expect(classifyRisk(["src/herdr/types.ts"], 10).lenses).toEqual(["reviewer"]);
  });

  test("parses git versions for the 2.41 floor", () => {
    expect(parseGitVersion("git version 2.41.0")).toEqual([2, 41]);
    expect(parseGitVersion("git version 2.53.1.windows.1")).toEqual([2, 53]);
    expect(parseGitVersion("hub version 3")).toBeNull();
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
    // The integration branch comes from the slug, never from a stored row that may be corrupt or edited.
    const edited = { ...m, integrationBranch: "release" };
    expect(refKind(edited, "release")).toBe("other");
    expect(refKind(edited, "captain/ship/integration")).toBe("integration");
  });
});

describe("Captain git Refinery on the kernel merge gate", () => {
  test("binds verify to the SHA and reviews to the patch-id, requires each lens, auto-reverts, and merges", async () => {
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

      const empty = await verifySlice(store, "ship", "s1", { commands: ["true"] });
      expect(empty.patchId).toBe("");
      expect(empty.passed).toBe(false);
      expect(empty.commands).toEqual([]);

      fs.writeFileSync(path.join(wt.worktreePath, "uncommitted.txt"), "dirty\n");
      const dirty = await verifySlice(store, "ship", "s1", { commands: ["true"] });
      expect(dirty.dirty).toBe(true);
      expect(dirty.passed).toBe(false);
      fs.unlinkSync(path.join(wt.worktreePath, "uncommitted.txt"));

      commitFile(wt.worktreePath, "src/auth/token.ts", "export const ok = true;\n", "add auth");
      commitFile(wt.worktreePath, "src/quota-gate.ts", "export const cap = 3;\n", "add quota gate");
      const first = await verifySlice(store, "ship", "s1", { commands: ["true"] });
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

      const second = await verifySlice(store, "ship", "s1", { commands: ["true"] });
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

  test("binds reviews to binary content, counts only passing reviews, needs bend-prover for .bend, and merges the verified commit into the integration branch only", async () => {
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
      const first = await verifySlice(store, "bin", "b1", { commands: ["true"] });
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
      const second = await verifySlice(store, "bin", "b1", { commands: ["true"] });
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

  test("a whitespace-only change after review makes the review stale, and the merge takes the verified commit", async () => {
    const repo = initGitRepo();
    const store = new CaptainStore(repo);
    try {
      store.initMission({ slug: "ws", goal: "Whitespace binds reviews" });
      prepareBaseWorktree(store, "ws");
      store.addSlice({ missionSlug: "ws", id: "w1", title: "Indent", scopeGlobs: ["src/**"] });
      expect(store.claimSlice("ws", "w1").ok).toBe(true);
      const wt = prepareSliceWorktree(store, "ws", "w1");

      commitFile(wt.worktreePath, "src/app.py", "if x:\n    run()\nstop()\n", "stop after the if");
      const first = await verifySlice(store, "ws", "w1", { commands: ["true"] });
      expect(first.passed).toBe(true);
      store.markSliceCompleted("ws", "w1");
      for (const lens of first.risk.lenses) store.recordReview("ws", "w1", pass(lens, first.patchId));

      commitFile(wt.worktreePath, "src/app.py", "if x:\n    run()\n    stop()\n", "stop inside the if");
      const second = await verifySlice(store, "ws", "w1", { commands: ["true"] });
      expect(second.passed).toBe(true);
      expect(second.patchId).not.toBe(first.patchId);
      const stale = integrateSlice(store, "ws", "w1", { postMergeCommands: ["true"] });
      expect(stale.ok).toBe(false);
      expect(stale.reason).toContain("Missing a passing reviewer review of this change (patch-id changed)");

      for (const lens of second.risk.lenses) store.recordReview("ws", "w1", pass(lens, second.patchId));
      const branch = store.getSlice("ws", "w1")?.branchName as string;
      execFileSync("git", ["switch", "-q", "--detach"], { cwd: wt.worktreePath, stdio: "ignore" });
      execFileSync("git", ["branch", "-f", branch, first.headSha], { cwd: wt.worktreePath, stdio: "ignore" });
      const merged = integrateSlice(store, "ws", "w1", { postMergeCommands: ["true"] });
      expect(merged.ok).toBe(true);
      expect(head(repo, `${merged.mergeSha}^2`)).toBe(second.headSha);
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("a renamed or oddly named law file still needs the law card, and a rename counts its lines", async () => {
    const repo = initGitRepo();
    commitFile(repo, "laws/slice.laws.ts", "export const law = 1;\n".repeat(5), "law file");
    commitFile(repo, "src/auth/token.ts", "export const token = 1;\n", "auth file");
    const store = new CaptainStore(repo);
    try {
      store.initMission({ slug: "rn", goal: "Law renames" });
      prepareBaseWorktree(store, "rn");
      store.addSlice({
        missionSlug: "rn",
        id: "r1",
        title: "Move the law",
        scopeGlobs: ["laws/**", "src/**"],
      });
      expect(store.claimSlice("rn", "r1").ok).toBe(true);
      const wt = prepareSliceWorktree(store, "rn", "r1");
      execFileSync("git", ["mv", "laws/slice.laws.ts", "laws/slice-old.ts"], {
        cwd: wt.worktreePath,
        stdio: "ignore",
      });
      fs.mkdirSync(path.join(wt.worktreePath, "src/util"));
      execFileSync("git", ["mv", "src/auth/token.ts", "src/util/helper.ts"], {
        cwd: wt.worktreePath,
        stdio: "ignore",
      });
      execFileSync("git", ["commit", "-m", "move the law and the auth file away"], {
        cwd: wt.worktreePath,
        stdio: "ignore",
      });
      commitFile(wt.worktreePath, "laws/\u00e4.laws.ts", "export const law = 2;\n", "odd name");

      const receipt = await verifySlice(store, "rn", "r1", { commands: ["true"] });
      expect(receipt.passed).toBe(true);
      expect([...receipt.risk.lawPaths].sort()).toEqual(["laws/slice.laws.ts", "laws/\u00e4.laws.ts"].sort());
      expect(receipt.risk.securityPaths).toContain("src/auth/token.ts");
      expect(receipt.risk.lenses).toContain("security-reviewer");
      expect(receipt.risk.lines).toBe(13);
      store.markSliceCompleted("rn", "r1");
      for (const lens of receipt.risk.lenses) store.recordReview("rn", "r1", pass(lens, receipt.patchId));
      const refused = integrateSlice(store, "rn", "r1", { postMergeCommands: ["true"] });
      expect(refused.ok).toBe(false);
      expect(refused.reason).toContain("Edits law files");
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("refuses to verify with a git older than 2.41", async () => {
    const repo = initGitRepo();
    const store = new CaptainStore(repo);
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "old-git-"));
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const oldPath = process.env.PATH;
    try {
      store.initMission({ slug: "og", goal: "Old git" });
      prepareBaseWorktree(store, "og");
      store.addSlice({ missionSlug: "og", id: "g1", title: "G", scopeGlobs: ["g/**"] });
      expect(store.claimSlice("og", "g1").ok).toBe(true);
      const wt = prepareSliceWorktree(store, "og", "g1");
      commitFile(wt.worktreePath, "g/file.txt", "g\n", "g");
      fs.writeFileSync(
        path.join(bin, "git"),
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "git version 2.40.1"; exit 0; fi\nexec ${realGit} "$@"\n`,
        { mode: 0o755 },
      );
      process.env.PATH = `${bin}:${oldPath}`;
      await expect(verifySlice(store, "og", "g1", { commands: ["true"] })).rejects.toThrow(
        "Captain needs git 2.41 or later",
      );
      process.env.PATH = oldPath;
      expect((await verifySlice(store, "og", "g1", { commands: ["true"] })).passed).toBe(true);
    } finally {
      process.env.PATH = oldPath;
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  test("a mode change after review makes the review stale", async () => {
    const repo = initGitRepo();
    const store = new CaptainStore(repo);
    try {
      store.initMission({ slug: "md", goal: "Modes bind reviews" });
      prepareBaseWorktree(store, "md");
      store.addSlice({ missionSlug: "md", id: "m1", title: "Script", scopeGlobs: ["bin/**"] });
      expect(store.claimSlice("md", "m1").ok).toBe(true);
      const wt = prepareSliceWorktree(store, "md", "m1");

      commitFile(wt.worktreePath, "bin/run.sh", "echo hi\n", "script");
      const first = await verifySlice(store, "md", "m1", { commands: ["true"] });
      expect(first.passed).toBe(true);
      store.markSliceCompleted("md", "m1");
      for (const lens of first.risk.lenses) store.recordReview("md", "m1", pass(lens, first.patchId));

      fs.chmodSync(path.join(wt.worktreePath, "bin/run.sh"), 0o755);
      execFileSync("git", ["commit", "-qam", "make it executable"], {
        cwd: wt.worktreePath,
        stdio: "ignore",
      });
      const second = await verifySlice(store, "md", "m1", { commands: ["true"] });
      expect(second.passed).toBe(true);
      expect(second.patchId).toMatch(/^[0-9a-f]{40}$/);
      expect(second.patchId).not.toBe(first.patchId);
      const stale = integrateSlice(store, "md", "m1", { postMergeCommands: ["true"] });
      expect(stale.ok).toBe(false);
      expect(stale.reason).toContain("of this change (patch-id changed)");
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("refuses an oversized diff and unapproved law-file edits, even with every lens passing", async () => {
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
        const receipt = await verifySlice(store, "gate", c.id, { commands: ["true"] });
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
