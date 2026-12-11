import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { SliceFrozenError } from "./frozen.js";
import { unsafeBelow } from "./fs-paths.js";
import { type MergeUndo, releaseLostMerge, undoMerge } from "./git-merge-undo.js";
import { LENSES, mayMerge, mayWrite, mergeTarget, type RefKind } from "./kernel.js";
import { type GroupLimits, runInGroup } from "./process-group.js";
import { type MergeWriter, readWriter } from "./merge-writer.js";
import { blameIntegration } from "./proof-blame.js";
import { checkProofs, lawEdits, type ProofOptions, planProofs } from "./proof-check.js";
import { classifyRisk } from "./risk.js";
import { fileList } from "./step/rebase.js";
import type { CaptainStore } from "./store.js";
import { MergeLostError } from "./store-merges.js";
import type { CommandReceipt, IntegrateResult, MissionRecord, SliceRecord, VerifyReceipt } from "./types.js";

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

/**
 * Classifies a branch name before Captain writes it. The integration branch is derived from the slug,
 * not read from the store, so a corrupt or edited mission row can't point a merge at another branch.
 */
export function refKind(mission: Pick<MissionRecord, "slug" | "baseBranch">, ref: string): RefKind {
  const name = ref.replace(/^refs\/heads\//, "");
  const slicePrefix = `captain/${mission.slug}/slice/`;
  if (name === mission.baseBranch || name === "main" || name === "master") return "main";
  if (name === `captain/${mission.slug}/integration`) return "integration";
  if (name.startsWith(slicePrefix) && name.length > slicePrefix.length) return "slice";
  return "other";
}

/** Raw `git diff` output with user diff config off and each rename split into a delete plus an add. */
function gitDiff(cwd: string, args: string[]): string {
  const flags = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];
  const res = spawnSync("git", [...flags, ...args], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (res.status !== 0) throw new Error(`git diff ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

/** `[major, minor]` from `git --version` output, or null when it doesn't parse. */
export function parseGitVersion(text: string): [number, number] | null {
  const m = /git version (\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** Patch-ids count file modes only from git 2.41, so an older git could keep a review across a `chmod`. */
function requireModeAwareGit(cwd: string): void {
  const text = git(cwd, ["--version"]);
  const v = parseGitVersion(text);
  if (!v || v[0] < 2 || (v[0] === 2 && v[1] < 41)) {
    throw new Error(`Captain needs git 2.41 or later, which counts file modes in patch-ids; found "${text}"`);
  }
}

/**
 * `git patch-id --verbatim` of the full diff from `base` to HEAD, or "" when the diff is empty.
 * `--verbatim` is the stable patch-id with whitespace kept, so an indentation change needs new reviews.
 * `--binary --full-index` hash binary content in full, not by abbreviated blob IDs.
 * git 2.41 and later count file-mode changes in the patch-id, so older git is refused.
 */
function patchIdSince(cwd: string, base: string): string {
  requireModeAwareGit(cwd);
  const diff = gitDiff(cwd, ["--binary", "--full-index", base, "HEAD"]);
  if (!diff) return "";
  const id = spawnSync("git", ["patch-id", "--verbatim"], { cwd, encoding: "utf8", input: diff });
  if (id.status !== 0) throw new Error(`git patch-id failed: ${id.stderr}`);
  return id.stdout.trim().split(/\s+/)[0] ?? "";
}

/** The slice's merge-base with the integration branch, and the patch-id of its diff from there. */
function slicePatch(worktreePath: string, integrationBranch: string): { base: string; patchId: string } {
  const base = git(worktreePath, ["merge-base", integrationBranch, "HEAD"]);
  return { base, patchId: patchIdSince(worktreePath, base) };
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

/** Each verify command's bound (spec: a hung verify must not hang the service). Default 20 minutes. */
export const VERIFY_TIMEOUT_MS = 1_200_000;
const VERIFY_LIMITS: GroupLimits = {
  timeoutMs: VERIFY_TIMEOUT_MS,
  killGraceMs: 5_000,
  maxOutputBytes: 16 * 1024 * 1024,
};

/**
 * Runs one verify command in its own process group (`runInGroup`), bounded by `limits`: past the timeout
 * or the output cap the group is killed and the command fails with `reason`.
 */
async function runVerifyCommand(
  cwd: string,
  cmd: string,
  logPath: string,
  limits: GroupLimits,
): Promise<CommandReceipt> {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const started = Date.now();
  const r = await runInGroup({ argv: ["sh", "-c", cmd], cwd, env: process.env }, limits);
  const durationMs = Date.now() - started;
  const exitCode = r.stopped ? 1 : (r.exitCode ?? 1);
  // `exitCode` is 1 for a signal too; `reason` says which, so a receipt never reads a bare "exited 1".
  const reason = r.stopped ?? (r.signal ? `killed by ${r.signal}` : null);
  const head = [`COMMAND: ${cmd}`, `CWD: ${cwd}`, `DURATION_MS: ${durationMs}`, `EXIT_CODE: ${exitCode}`];
  const body = [...head, `STOPPED: ${reason ?? "no"}`, "--- OUTPUT ---", r.output].join("\n");
  fs.writeFileSync(logPath, body, "utf8");
  return { cmd, exitCode, reason, logPath, durationMs };
}

/**
 * Start checked the drive's paths once; the unit then runs for the whole mission. Check a worktree path
 * again right before it is used, so a symlink made since (by a worker, say) never sends a `git worktree
 * add` outside the drive.
 */
function unsafeReason(what: string, p: string, driveDir: string): string | null {
  const why = unsafeBelow(p, driveDir);
  if (!why) return null;
  // Written below the drive yet unsafe: a symlink on the way did it. Otherwise the path itself is outside.
  const rel = path.relative(path.resolve(driveDir), path.resolve(p));
  const written = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  const fix = written
    ? "remove that symlink, then retry"
    : `the path itself is outside ${driveDir}, where Captain writes; fix the stored path, then retry`;
  return `${what} ${why}; ${fix}`;
}

function refuseUnsafe(what: string, p: string, driveDir: string): void {
  const reason = unsafeReason(what, p, driveDir);
  if (reason) throw new Error(reason);
}

export function prepareBaseWorktree(
  store: CaptainStore,
  slug: string,
): { integrationDir: string; integrationBranch: string } {
  const mission = store.getMission(slug);
  if (!mission) throw new Error(`Unknown mission: ${slug}`);
  if (refKind(mission, mission.integrationBranch) !== "integration" || !mayWrite("integration")) {
    throw new Error(
      `Captain may not write ${mission.integrationBranch}: it is not captain/${slug}/integration`,
    );
  }
  refuseUnsafe("integration worktree", mission.integrationDir, mission.driveDir);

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

  const branchName = slice.branchName ?? `captain/${slug}/slice/${sliceId}`;
  if (refKind(mission, branchName) !== "slice" || !mayWrite("slice")) {
    throw new Error(`Captain may not write ${branchName}: it is not a captain/${slug}/slice/* branch`);
  }
  const worktreePath = slice.worktreePath ?? path.join(mission.driveDir, "worktrees", sliceId);

  refuseUnsafe(`slice ${sliceId} worktree`, worktreePath, mission.driveDir);

  if (!fs.existsSync(path.join(worktreePath, ".git"))) {
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    // A worktree folder deleted by hand or lost in a crash is still registered with git, which refuses
    // to add it again. Drop registrations whose folder is gone.
    tryGit(mission.repoRoot, ["worktree", "prune"]);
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

/**
 * Verifies the slice's HEAD: runs the verify commands, then the proof checks Captain runs itself
 * (`proof-check.ts`), and records the receipt, bound to that commit. Every check must pass.
 */
export async function verifySlice(
  store: CaptainStore,
  slug: string,
  sliceId: string,
  options?: { commands?: string[]; proof?: ProofOptions; commandLimits?: Partial<GroupLimits> },
): Promise<VerifyReceipt> {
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

  const { base, patchId } = slicePatch(slice.worktreePath, mission.integrationBranch);
  const changedFiles = gitDiff(slice.worktreePath, ["--name-only", "-z", base, "HEAD"])
    .split("\0")
    .filter(Boolean);
  let diffLines = 0;
  for (const record of gitDiff(slice.worktreePath, ["--numstat", "-z", base, "HEAD"]).split("\0")) {
    const [ins = "", del = ""] = record.split("\t");
    for (const n of [Number.parseInt(ins, 10), Number.parseInt(del, 10)]) {
      if (!Number.isNaN(n)) diffLines += n;
    }
  }

  // A removed or weakened law escapes `planProofs` (nothing left to check), so it escalates as a law edit.
  const risk = classifyRisk(changedFiles, diffLines, lawEdits(slice.worktreePath, base));
  const commands =
    options?.commands ??
    detectRepoTestCommands(slice.worktreePath, path.join(mission.driveDir, "WORKFLOW.md"));

  const receipts: CommandReceipt[] = [];
  const empty = patchId === "";
  if (!dirty && !empty) {
    const limits = { ...VERIFY_LIMITS, ...options?.commandLimits };
    for (const [idx, cmd] of commands.entries()) {
      const logPath = path.join(mission.driveDir, "artifacts", `${sliceId}-verify-${idx + 1}.log`);
      receipts.push(await runVerifyCommand(slice.worktreePath, cmd, logPath, limits));
    }
  }

  // Proofs run even when a command failed: a failed proof escalates, which a human must see. A failed one
  // runs once more at the base, so its reason says what already failed there (MF7).
  const proof = {
    repoRoot: mission.repoRoot,
    logPrefix: path.join(mission.driveDir, "artifacts", `${sliceId}-proof`),
    options: options?.proof,
  };
  const runs =
    dirty || empty
      ? []
      : await checkProofs(planProofs(slice.worktreePath, changedFiles, risk.bend), {
          ...proof,
          worktree: slice.worktreePath,
        });
  const baseDir = path.join(mission.driveDir, "proof-base", sliceId);
  const bendTouched = risk.bend;
  const proofs = await blameIntegration(runs, {
    worktree: slice.worktreePath,
    base,
    baseDir,
    changedFiles,
    bendTouched,
    proof,
  });
  const passed = !dirty && !empty && receipts.every((r) => r.exitCode === 0) && proofs.every((p) => p.passed);
  const receipt: VerifyReceipt = {
    headSha,
    patchId,
    dirty,
    risk,
    commands: receipts,
    proofs,
    passed,
    verifiedAt: Date.now(),
  };

  store.recordVerifyReceipt(slug, sliceId, receipt);
  return receipt;
}

/** Readable reasons for a merge-gate refusal. The decision itself is the kernel's. */
function gateReasons(
  slice: SliceRecord,
  receipt: VerifyReceipt,
  liveHead: string,
  patchId: string,
): string[] {
  const reasons: string[] = [];
  if (!receipt.passed) reasons.push("Verify receipt failed checks");
  if (!receipt.proofs) reasons.push("Verify receipt has no proof checks (written before Captain ran them)");
  for (const p of receipt.proofs ?? []) {
    if (!p.passed) reasons.push(`Proof check ${p.tool} on ${p.files.join(", ")} failed: ${p.reason}`);
  }
  if (receipt.dirty) reasons.push("Worktree was dirty at verify time");
  if (receipt.headSha !== liveHead) {
    reasons.push(`SHA drift detected: verified ${receipt.headSha}, live HEAD is ${liveHead}`);
  }
  const allLenses = LENSES.map((lens) => ({ lens, passed: true, sameChange: true }));
  const facts = { passed: true, clean: true, sameCommit: true };
  if (!mayMerge(receipt.risk, facts, allLenses, true)) {
    reasons.push(`Diff is ${receipt.risk.lines} lines, too big to merge: split it`);
  }
  if (receipt.risk.laws) {
    reasons.push(`Edits law files (${receipt.risk.lawPaths.join(", ")}); needs an approved law-edit card`);
  }
  const missing = receipt.risk.lenses.filter(
    (lens) => !slice.reviews.some((r) => r.lens === lens && r.passed && r.patchId === patchId),
  );
  for (const lens of missing) {
    const stale = slice.reviews.some((r) => r.lens === lens && r.passed);
    reasons.push(`Missing a passing ${lens} review${stale ? " of this change (patch-id changed)" : ""}`);
  }
  return reasons.length > 0 ? reasons : ["Merge gate refused"];
}

/**
 * Output cap for the `merge-tree` probe. A clean merge prints only a tree id; a conflicted one prints every
 * conflicted name, and the gate reason names at most `MAX_NAMED_FILES`. 4 MiB holds every name of any
 * realistic conflict (about 20,000 paths of 200 characters) and keeps the probe's memory bounded on a
 * pathological one. Past it the names are cut short: the probe says `truncated` and the reason says
 * "and at least N more".
 */
export const MERGE_TREE_MAX_BUFFER = 4 * 1024 * 1024;

/**
 * The files a merge of `head` into `branch` would conflict in, or null files when it merges clean.
 * Stdout past `MERGE_TREE_MAX_BUFFER` means conflicts (a clean merge prints only a tree id): git is killed
 * and the probe reports a truncated conflict in the names read so far, dropping the last one, which may be
 * cut off. Stderr, or under Node stdout and stderr together, past the cap (a noisy merge driver or filter)
 * kills git too, but says nothing about conflicts, so it is an error (fail safe: the slice blocks), as is a
 * stdout overflow with no whole name read.
 * `git merge-tree --write-tree` writes only objects: no ref, index or worktree changes.
 * `core.fsmonitor=false` is belt and braces: merge-tree reads trees from the object store and never the
 * index or worktree, which is the only thing a monitor speeds up, so git never starts one here (a mutation
 * that drops it still passes the "never runs a core.fsmonitor hook" test).
 */
export function mergeConflicts(
  cwd: string,
  branch: string,
  head: string,
): { files: string[] | null; truncated?: boolean; error?: string } {
  const res = spawnSync(
    "git",
    [
      "-c",
      "core.fsmonitor=false",
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      "-z",
      `refs/heads/${branch}`,
      head,
    ],
    { cwd, encoding: "utf8", maxBuffer: MERGE_TREE_MAX_BUFFER },
  );
  return classifyMergeTree(res);
}

/**
 * Classifies a `git merge-tree --write-tree --name-only -z` spawnSync result run with `maxBuffer: cap`, as
 * `mergeConflicts` describes. Pure, so each half of the overflow guard is unit-tested on its own.
 */
export function classifyMergeTree(
  res: { status: number | null; stdout?: string | null; stderr?: string | null; error?: Error },
  cap: number = MERGE_TREE_MAX_BUFFER,
): { files: string[] | null; truncated?: boolean; error?: string } {
  const overflow = (res.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS";
  if (overflow) {
    const stdout = res.stdout ?? "";
    const [, ...names] = stdout.split("\0");
    const files = [...new Set(names.slice(0, -1).filter(Boolean))];
    if (Buffer.byteLength(stdout) >= cap && files.length > 0) return { files, truncated: true };
    return {
      files: null,
      error: `output passed the ${cap}-byte cap with no conflict named`,
    };
  }
  if (res.status === 0) return { files: null };
  if (res.status !== 1) return { files: null, error: (res.stderr ?? "").trim() || `exit ${res.status}` };
  const [, ...names] = (res.stdout ?? "").split("\0");
  return { files: [...new Set(names.filter(Boolean))] };
}

/** How a post-merge revert ended, for the slice's reason. */
function revertText(undo: MergeUndo, mergeSha: string): string {
  if (undo.outcome === "undone") return `auto-reverted ${mergeSha}`;
  if (undo.outcome === "nothing") return "the merge added no commit, so nothing was reverted";
  return `merge ${mergeSha} left on the branch: ${undo.reason}`;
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

  const refuse = (reason: string): IntegrateResult => ({
    ok: false,
    reverted: false,
    reason,
    postMergeReceipts: [],
  });
  if (mission.status === "completed" || mission.status === "aborted") {
    return refuse(`Mission ${slug} is ${mission.status}; nothing merges`);
  }
  if (slice.status !== "completed") {
    return refuse(`Slice status must be 'completed', got '${slice.status}'`);
  }
  const target = refKind(mission, mission.integrationBranch);
  if (!mayWrite(target) || target !== mergeTarget()) {
    return refuse(
      `Captain merges only into its integration branch; ${mission.integrationBranch} is ${target}`,
    );
  }
  const receipt = slice.verifyReceipt;
  if (!receipt) return refuse("Missing verify receipt");

  const liveHead = git(slice.worktreePath, ["rev-parse", "HEAD"]);
  const { patchId } = slicePatch(slice.worktreePath, mission.integrationBranch);
  // A receipt with no proof checks (written before Captain ran them) is not a passed verify.
  const verify = {
    passed: receipt.passed && receipt.proofs !== undefined,
    clean: !receipt.dirty,
    sameCommit: receipt.headSha === liveHead,
  };
  const reviews = slice.reviews.map((r) => ({
    lens: r.lens,
    passed: r.passed,
    sameChange: r.patchId === patchId,
  }));
  // Law-file edits merge only with a law-edit card approved for this slice's live patch-id (4.2b).
  const lawEditsApproved = store.cards.lawEditApproved(slug, sliceId, patchId);
  if (!mayMerge(receipt.risk, verify, reviews, lawEditsApproved)) {
    return refuse(gateReasons(slice, receipt, liveHead, patchId).join("; "));
  }

  // Refused here, not thrown from prepareBaseWorktree: a throw would crash the run and restart the unit.
  const unsafe = unsafeReason("integration worktree", mission.integrationDir, mission.driveDir);
  if (unsafe) return refuse(unsafe);
  prepareBaseWorktree(store, slug);
  const checkedOut = tryGit(mission.integrationDir, ["symbolic-ref", "-q", "HEAD"]).stdout;
  if (checkedOut !== `refs/heads/${mission.integrationBranch}`) {
    return refuse(
      `Integration worktree has ${checkedOut || "a detached HEAD"} checked out, not ${mission.integrationBranch}`,
    );
  }

  const probe = mergeConflicts(mission.integrationDir, mission.integrationBranch, liveHead);
  if (probe.error) return refuse(`Could not test the merge for conflicts: ${probe.error}`);
  if (probe.files) {
    return {
      ...refuse(
        `Merge conflicts with ${mission.integrationBranch} in ${fileList(probe.files, probe.truncated)}`,
      ),
      conflictFiles: probe.files,
    };
  }

  // Recorded before the merge, in a transaction that refuses a dropped slice or an ended mission, so a crash
  // anywhere up to the record or release leaves a row the next step undoes (recoverMerges).
  // Its writer (this process) is recorded so another run's recovery skips it while this process lives.
  let writer: MergeWriter;
  try {
    writer = readWriter(process.pid);
  } catch (err) {
    return refuse(`Can't read this process's identity from /proc, so a merge could not be recovered: ${err}`);
  }
  const preHead = git(mission.integrationDir, ["rev-parse", "HEAD"]);
  const inFlight = {
    missionSlug: slug,
    sliceId,
    preHead,
    sliceHead: liveHead,
    startedAt: Date.now(),
    writer,
  };
  try {
    store.merges.begin(inFlight);
  } catch (err) {
    if (!(err instanceof SliceFrozenError)) throw err;
    return refuse(err.message);
  }
  const mergeRes = tryGit(mission.integrationDir, [
    "merge",
    "--no-ff",
    "-m",
    `captain(${slug}): integrate ${sliceId} - ${slice.title}`,
    liveHead,
  ]);
  if (!mergeRes.ok) {
    tryGit(mission.integrationDir, ["merge", "--abort"]);
    store.merges.clear(slug, sliceId);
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
      // Only this slice's own merge commit is undone: an "Already up to date" merge made none.
      const undo = undoMerge(mission, inFlight);
      const what = revertText(undo, mergeSha);
      const released = store.releaseSlice(
        slug,
        sliceId,
        `Post-merge check failed (${cmd}); ${what}`,
        "reverted",
      );
      if (undo.outcome === "left" || !released.ok) store.merges.settle(inFlight, undo, Date.now());
      return {
        ok: false,
        reverted: true,
        reason: `Post-merge check failed (${cmd}); ${what}`,
        postMergeReceipts,
      };
    }
  }

  // Another run can end the mission while this merge runs. markSliceIntegrated re-checks the mission and the
  // slice in the transaction that records the merge; if End won, the merge commit is undone, not kept.
  // Another run's recovery may have reset the branch under the checks: record only a merge the branch holds,
  // and only while its row is still this merge (markSliceIntegrated checks that in its transaction).
  const tip = tryGit(mission.integrationDir, [
    "rev-parse",
    "--verify",
    `refs/heads/${mission.integrationBranch}`,
  ]);
  try {
    if (tip.stdout !== mergeSha)
      throw new MergeLostError(
        `${mission.integrationBranch} is at ${tip.stdout || "?"}, not merge ${mergeSha}`,
      );
    store.markSliceIntegrated(slug, sliceId, mergeSha, inFlight);
  } catch (err) {
    if (err instanceof MergeLostError) return refuse(releaseLostMerge(store, mission, inFlight, err.message));
    if (!(err instanceof SliceFrozenError)) throw err;
    const undo = undoMerge(mission, inFlight);
    store.merges.settle(inFlight, undo, Date.now());
    const what =
      undo.outcome === "left"
        ? `left: ${undo.reason}`
        : undo.outcome === "undone"
          ? "undone"
          : "made no commit";
    return refuse(`${err.message}; merge ${mergeSha} ${what}`);
  }

  if (options?.cleanup !== false) {
    tryGit(mission.repoRoot, ["worktree", "remove", slice.worktreePath]);
    if (refKind(mission, slice.branchName) === "slice" && mayWrite("slice")) {
      tryGit(mission.repoRoot, ["branch", "-d", slice.branchName]);
    }
    store.setSliceWorktree(slug, sliceId, null, null);
  }

  return {
    ok: true,
    reverted: false,
    mergeSha,
    postMergeReceipts,
  };
}
