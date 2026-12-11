import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { evaluateIntegrateGate } from "./gate-laws.js";
import type { CaptainStore } from "./store.js";
import type { CommandReceipt, IntegrateResult, RiskClassification, VerifyReceipt } from "./types.js";

const SECURITY_PATH_PATTERN =
  /(?:^|\/)(?:auth|login|session|token|jwt|oauth|secret|crypto|password|key|middleware|rbac|permission|billing|stripe|payment|webhook|sql|migration|schema|security|policy|sandbox|eval|exec)/i;

const FORMAL_PATH_PATTERN =
  /(?:\.bend$|(?:^|\/)(?:LAWS|SPEC|PROOF)\.bend$|(?:^|\/).*(?:gate-laws|quota|budget|rate[-_]?limit|ledger|state[-_]?machine))/i;

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function tryGit(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  return {
    ok: res.status === 0,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

export function classifyRisk(changedFiles: string[], diffLines: number): RiskClassification {
  const securityPaths = changedFiles.filter((f) => SECURITY_PATH_PATTERN.test(f));
  const formalPaths = changedFiles.filter((f) => FORMAL_PATH_PATTERN.test(f));
  const reviewLenses: 1 | 2 | 3 = diffLines <= 80 ? 1 : diffLines <= 300 ? 2 : 3;

  const recommendedReviewers: string[] = ["herdr.reviewer"];
  if (reviewLenses >= 2) recommendedReviewers.push("herdr.agy-reviewer");
  if (reviewLenses >= 3) recommendedReviewers.push("pi-fabric:review");
  if (securityPaths.length > 0) recommendedReviewers.push("captain-security");
  if (formalPaths.length > 0) {
    const hasBend = formalPaths.some((p) => p.endsWith(".bend"));
    recommendedReviewers.push(hasBend ? "herdr.bend-prover" : "herdr.law-guard");
  }

  return {
    diffLines,
    changedFiles,
    reviewLenses,
    securitySensitive: securityPaths.length > 0,
    securityPaths,
    formalSensitive: formalPaths.length > 0,
    formalPaths,
    recommendedReviewers,
  };
}

export function parseWorkflowChecks(workflowMdPath: string): string[] {
  if (!fs.existsSync(workflowMdPath)) return [];
  const lines = fs.readFileSync(workflowMdPath, "utf8").split(/\r?\n/);
  const cmds: string[] = [];
  let inChecks = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^##\s+checks\b/i.test(line)) {
      inChecks = true;
      continue;
    }
    if (inChecks && line.startsWith("## ")) {
      break;
    }
    if (!inChecks || !line || line.startsWith("#")) continue;
    const stripped = line
      .replace(/^[-*]\s+/, "")
      .replace(/^`(.+)`$/, "$1")
      .trim();
    if (stripped) cmds.push(stripped);
  }
  return cmds;
}

export function detectRepoTestCommands(cwd: string, workflowMdPath?: string): string[] {
  if (workflowMdPath) {
    const custom = parseWorkflowChecks(workflowMdPath);
    if (custom.length > 0) return custom;
  }

  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts ?? {};
      const runner = fs.existsSync(path.join(cwd, "bun.lock")) ? "bun run" : "npm run";
      const cmds: string[] = [];
      if (scripts.typecheck) cmds.push(`${runner} typecheck`);
      if (scripts.test && !scripts.test.includes("no test specified")) cmds.push(`${runner} test`);
      if (cmds.length > 0) return cmds;
    } catch {
      // Ignore malformed package.json
    }
  }
  if (fs.existsSync(path.join(cwd, "Cargo.toml"))) return ["cargo test"];
  if (fs.existsSync(path.join(cwd, "go.mod"))) return ["go test ./..."];
  if (fs.existsSync(path.join(cwd, "pyproject.toml"))) return ["pytest"];
  return [];
}

function runShellReceipt(cwd: string, cmd: string, logPath: string): CommandReceipt {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const started = Date.now();
  const res = spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const durationMs = Date.now() - started;
  const exitCode = res.status ?? 1;
  const body = [
    `COMMAND: ${cmd}`,
    `CWD: ${cwd}`,
    `DURATION_MS: ${durationMs}`,
    `EXIT_CODE: ${exitCode}`,
    "--- STDOUT ---",
    res.stdout ?? "",
    "--- STDERR ---",
    res.stderr ?? "",
  ].join("\n");
  fs.writeFileSync(logPath, body, "utf8");
  return { cmd, exitCode, logPath, durationMs };
}

export function prepareBaseWorktree(
  store: CaptainStore,
  slug: string,
): { integrationDir: string; integrationBranch: string } {
  const mission = store.getMission(slug);
  if (!mission) throw new Error(`Unknown mission: ${slug}`);

  if (fs.existsSync(path.join(mission.integrationDir, ".git"))) {
    return { integrationDir: mission.integrationDir, integrationBranch: mission.integrationBranch };
  }

  fs.mkdirSync(path.dirname(mission.integrationDir), { recursive: true });
  const branchExists = tryGit(mission.repoRoot, [
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${mission.integrationBranch}`,
  ]).ok;

  if (branchExists) {
    git(mission.repoRoot, ["worktree", "add", mission.integrationDir, mission.integrationBranch]);
  } else {
    git(mission.repoRoot, [
      "worktree",
      "add",
      "-b",
      mission.integrationBranch,
      mission.integrationDir,
      mission.baseBranch,
    ]);
  }

  return { integrationDir: mission.integrationDir, integrationBranch: mission.integrationBranch };
}

export function prepareSliceWorktree(
  store: CaptainStore,
  slug: string,
  sliceId: string,
): { worktreePath: string; branchName: string; baseRef: string } {
  const mission = store.getMission(slug);
  if (!mission) throw new Error(`Unknown mission: ${slug}`);
  const slice = store.getSlice(slug, sliceId);
  if (!slice) throw new Error(`Unknown slice: ${sliceId}`);

  prepareBaseWorktree(store, slug);

  let baseRef = mission.integrationBranch;
  if (slice.parentSliceId) {
    const parent = store.getSlice(slug, slice.parentSliceId);
    if (
      parent?.branchName &&
      tryGit(mission.repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${parent.branchName}`]).ok
    ) {
      baseRef = parent.branchName;
    }
  }

  const branchName = slice.branchName ?? `slice/${slug}/${sliceId}`;
  const worktreePath = slice.worktreePath ?? path.join(mission.driveDir, "worktrees", sliceId);

  if (!fs.existsSync(path.join(worktreePath, ".git"))) {
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    const branchExists = tryGit(mission.repoRoot, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branchName}`,
    ]).ok;

    if (branchExists) {
      git(mission.repoRoot, ["worktree", "add", worktreePath, branchName]);
    } else {
      git(mission.repoRoot, ["worktree", "add", "-b", branchName, worktreePath, baseRef]);
    }
  }

  store.setSliceWorktree(slug, sliceId, worktreePath, branchName);
  return { worktreePath, branchName, baseRef };
}

export function verifySlice(
  store: CaptainStore,
  slug: string,
  sliceId: string,
  options?: { commands?: string[] },
): VerifyReceipt {
  const mission = store.getMission(slug);
  if (!mission) throw new Error(`Unknown mission: ${slug}`);
  const slice = store.getSlice(slug, sliceId);
  if (!slice) throw new Error(`Unknown slice: ${sliceId}`);
  if (!slice.worktreePath || !fs.existsSync(slice.worktreePath)) {
    throw new Error(`Slice ${sliceId} has no active worktree`);
  }

  const porcelain = git(slice.worktreePath, ["status", "--porcelain"]);
  const dirty = porcelain.length > 0;
  const headSha = git(slice.worktreePath, ["rev-parse", "HEAD"]);

  const diffFilesRaw = tryGit(slice.worktreePath, [
    "diff",
    "--name-only",
    `${mission.integrationBranch}...HEAD`,
  ]).stdout;
  const changedFiles = diffFilesRaw ? diffFilesRaw.split(/\r?\n/).filter(Boolean) : [];

  const numstatRaw = tryGit(slice.worktreePath, [
    "diff",
    "--numstat",
    `${mission.integrationBranch}...HEAD`,
  ]).stdout;
  let diffLines = 0;
  for (const line of numstatRaw.split(/\r?\n/)) {
    const parts = line.split(/\t/);
    const ins = Number.parseInt(parts[0] ?? "0", 10);
    const del = Number.parseInt(parts[1] ?? "0", 10);
    if (!Number.isNaN(ins)) diffLines += ins;
    if (!Number.isNaN(del)) diffLines += del;
  }

  const risk = classifyRisk(changedFiles, diffLines);
  const commands =
    options?.commands ??
    detectRepoTestCommands(slice.worktreePath, path.join(mission.driveDir, "WORKFLOW.md"));

  const receipts: CommandReceipt[] = [];
  if (!dirty) {
    commands.forEach((cmd, idx) => {
      const logPath = path.join(mission.driveDir, "artifacts", `${sliceId}-verify-${idx + 1}.log`);
      receipts.push(runShellReceipt(slice.worktreePath as string, cmd, logPath));
    });
  }

  const passed = !dirty && receipts.every((r) => r.exitCode === 0);
  const receipt: VerifyReceipt = {
    headSha,
    dirty,
    risk,
    commands: receipts,
    passed,
    verifiedAt: Date.now(),
  };

  store.recordVerifyReceipt(slug, sliceId, receipt);
  return receipt;
}

export function integrateSlice(
  store: CaptainStore,
  slug: string,
  sliceId: string,
  options?: { postMergeCommands?: string[]; cleanup?: boolean },
): IntegrateResult {
  const mission = store.getMission(slug);
  if (!mission) throw new Error(`Unknown mission: ${slug}`);
  const slice = store.getSlice(slug, sliceId);
  if (!slice) throw new Error(`Unknown slice: ${sliceId}`);
  if (!slice.worktreePath || !slice.branchName) {
    return { ok: false, reverted: false, reason: "Slice has no worktree or branch", postMergeReceipts: [] };
  }

  const liveHeadSha = git(slice.worktreePath, ["rev-parse", "HEAD"]);
  const gate = evaluateIntegrateGate(slice, liveHeadSha);
  if (!gate.ok) {
    return {
      ok: false,
      reverted: false,
      reason: gate.reasons.join("; "),
      postMergeReceipts: [],
    };
  }

  prepareBaseWorktree(store, slug);

  const mergeRes = tryGit(mission.integrationDir, [
    "merge",
    "--no-ff",
    "-m",
    `captain(${slug}): integrate ${sliceId} - ${slice.title}`,
    slice.branchName,
  ]);
  if (!mergeRes.ok) {
    tryGit(mission.integrationDir, ["merge", "--abort"]);
    return {
      ok: false,
      reverted: false,
      reason: `Merge conflict or failure: ${mergeRes.stderr || mergeRes.stdout}`,
      postMergeReceipts: [],
    };
  }

  const mergeSha = git(mission.integrationDir, ["rev-parse", "HEAD"]);
  const postMergeCommands =
    options?.postMergeCommands ??
    detectRepoTestCommands(mission.integrationDir, path.join(mission.driveDir, "WORKFLOW.md"));

  const postMergeReceipts: CommandReceipt[] = [];
  for (let i = 0; i < postMergeCommands.length; i += 1) {
    const cmd = postMergeCommands[i] as string;
    const logPath = path.join(mission.driveDir, "artifacts", `${sliceId}-post-merge-${i + 1}.log`);
    const receipt = runShellReceipt(mission.integrationDir, cmd, logPath);
    postMergeReceipts.push(receipt);
    if (receipt.exitCode !== 0) {
      git(mission.integrationDir, ["reset", "--hard", "HEAD~1"]);
      store.releaseSlice(slug, sliceId, `Post-merge check failed (${cmd}); auto-reverted HEAD~1`, "reverted");
      return {
        ok: false,
        reverted: true,
        reason: `Post-merge check failed (${cmd}); auto-reverted ${mergeSha}`,
        postMergeReceipts,
      };
    }
  }

  store.markSliceIntegrated(slug, sliceId, mergeSha);

  if (options?.cleanup !== false) {
    tryGit(mission.repoRoot, ["worktree", "remove", slice.worktreePath]);
    tryGit(mission.repoRoot, ["branch", "-d", slice.branchName]);
    store.setSliceWorktree(slug, sliceId, null, null);
  }

  return {
    ok: true,
    reverted: false,
    mergeSha,
    postMergeReceipts,
  };
}
