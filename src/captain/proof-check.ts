import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveTools, toolHomeDirs } from "./service/tools.js";
import type { ProofLens, ProofReceipt, ProofTool } from "./types.js";

/** What `bend <PROOF.bend> --verdict` prints when every proof checks. */
export const PROOF_PASS = "ALL PROOFS CHECK";

/** The comment that states a law for `gdp-wired check` (`// gdp: law ...`, `# gdp: law ...`, annotations). */
export const GDP_LAW_MARK = "gdp: law";

/** One check Captain runs itself on a slice's verified commit (spec, Formal proofs). */
export interface ProofPlan {
  tool: ProofTool;
  /** The lens whose failure this check's failure is: a failed one always escalates (`kernel.afterFailure`). */
  lens: ProofLens;
  /** Paths relative to the worktree: one `PROOF.bend`, or every changed file with a `gdp: law` comment. */
  files: string[];
}

export interface ProofOptions {
  /** The environment the checks resolve their tools in and run with. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Per check. Default 10 minutes. */
  timeoutMs?: number;
  /** After the timeout or the output cap, how long the group has between SIGTERM and SIGKILL. Default 5 s. */
  killGraceMs?: number;
  /** Stdout and stderr together, per check; more stops it, and it fails. Default 4 MiB. */
  maxOutputBytes?: number;
}

export const PROOF_TIMEOUT_MS = 600_000;
export const PROOF_KILL_GRACE_MS = 5_000;
export const PROOF_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** True when the regular file holds `mark`. Reads in chunks, so a big file never sits in memory whole. */
function holdsMark(file: string, mark: string): boolean {
  let fd: number;
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    fd = fs.openSync(file, "r");
  } catch {
    return false;
  }
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let tail = "";
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) return false;
      const text = tail + chunk.subarray(0, n).toString("latin1");
      if (text.includes(mark)) return true;
      tail = text.slice(-(mark.length - 1));
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Every `PROOF.bend` git tracks in the worktree. Throws when git fails, so a verify can't skip the check. */
export function trackedProofs(worktree: string): string[] {
  const r = spawnSync("git", ["ls-files", "-z", "--", "PROOF.bend", "*/PROOF.bend"], {
    cwd: worktree,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`git ls-files in ${worktree} failed: ${(r.stderr ?? "").trim()}`);
  return r.stdout.split("\0").filter((f) => path.basename(f) === "PROOF.bend");
}

/**
 * The checks a change needs: `bend <PROOF.bend> --verdict` for every tracked `PROOF.bend` when it touches a
 * `.bend` file, and `gdp-wired check` on the changed files that hold a `gdp: law` comment at HEAD.
 */
export function planProofs(
  worktree: string,
  changedFiles: readonly string[],
  bendTouched: boolean,
): ProofPlan[] {
  const plans: ProofPlan[] = [];
  if (bendTouched) {
    for (const file of trackedProofs(worktree))
      plans.push({ tool: "bend", lens: "bend-prover", files: [file] });
  }
  const laws = changedFiles.filter((f) => holdsMark(path.join(worktree, f), GDP_LAW_MARK));
  if (laws.length > 0) plans.push({ tool: "gdp-wired", lens: "law-guard", files: laws });
  return plans;
}

function executable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The argv, cwd and env of a check, or why it can't run. */
type Command = { argv: string[]; cwd: string; env: NodeJS.ProcessEnv } | { missing: string };

/**
 * bend and lean resolve as the unit pins them (`resolveTools` on `PATH`, then `~/.bend/bin` and
 * `~/.elan/bin`); bend runs with both folders first on its `PATH`, since `--verdict` runs Lean.
 * gdp-wired is the mission repo's own devDependency (`node_modules/.bin/gdp-wired`), else the first on
 * `PATH`; never the worktree's, where a builder could plant one that git ignores.
 */
function command(plan: ProofPlan, worktree: string, repoRoot: string, env: NodeJS.ProcessEnv): Command {
  const searchPath = env.PATH ?? "";
  if (plan.tool === "bend") {
    const { pins, missing } = resolveTools(
      ["bend", "lean"],
      searchPath,
      toolHomeDirs(env.HOME ?? os.homedir()),
    );
    if (missing.length > 0) {
      return {
        missing: `${missing.join(" and ")} not found on PATH or in ~/.bend/bin, ~/.elan/bin (bend --verdict needs Lean 4.34.0)`,
      };
    }
    const dirs = [...new Set(pins.map((p) => path.dirname(p.path)))];
    const file = path.join(worktree, plan.files[0] ?? "PROOF.bend");
    return {
      argv: [pins[0]?.path ?? "bend", file, "--verdict"],
      cwd: path.dirname(file),
      env: {
        ...env,
        PATH: [...dirs, searchPath].filter(Boolean).join(path.delimiter),
        BEND_NO_TELEMETRY: "1",
      },
    };
  }
  const own = path.join(repoRoot, "node_modules", ".bin", "gdp-wired");
  const tool = executable(own) ? own : resolveTools(["gdp-wired"], searchPath).pins[0]?.path;
  if (!tool) return { missing: `gdp-wired not found in ${path.dirname(own)} or on PATH` };
  const files = plan.files.map((f) => path.join(worktree, f));
  return { argv: [tool, "check", ...files, "--no-propose"], cwd: worktree, env };
}

interface Exec {
  exitCode: number | null;
  output: string;
  /** Why Captain stopped it or it never ran: a timeout, too much output, or a failed start. */
  stopped: string | null;
}

/**
 * Runs one check in its own process group, stdout and stderr together, capped. At the timeout or past the
 * cap the group gets SIGTERM, then SIGKILL after the grace; the result waits for the grace. When the
 * check exits, whatever it left in its group (Lean) gets the same.
 */
function exec(
  cmd: { argv: string[]; cwd: string; env: NodeJS.ProcessEnv },
  o: Required<Omit<ProofOptions, "env">>,
): Promise<Exec> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let stopped: string | null = null;
    let done = false;
    const [file = "", ...args] = cmd.argv;
    const child = spawn(file, args, {
      cwd: cmd.cwd,
      env: cmd.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const signalGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group is already gone.
      }
    };
    const finish = (exitCode: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ exitCode, output: Buffer.concat(chunks).toString("utf8"), stopped });
    };
    const stop = (why: string): void => {
      if (stopped) return;
      stopped = why;
      signalGroup("SIGTERM");
      setTimeout(() => {
        signalGroup("SIGKILL");
        finish(null);
      }, o.killGraceMs).unref();
    };
    const timer = setTimeout(() => stop(`timed out after ${o.timeoutMs} ms`), o.timeoutMs);
    const take = (chunk: Buffer): void => {
      if (stopped) return;
      const room = o.maxOutputBytes - size;
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, Math.max(0, room)));
        size = o.maxOutputBytes;
        stop(`gave too much output (over ${o.maxOutputBytes} bytes)`);
        return;
      }
      size += chunk.length;
      chunks.push(chunk);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (err: NodeJS.ErrnoException) => {
      stopped ??= `did not start (${err.code ?? err.message})`;
      finish(null);
    });
    child.on("close", (code) => {
      if (stopped) return;
      signalGroup("SIGTERM");
      setTimeout(() => signalGroup("SIGKILL"), o.killGraceMs).unref();
      finish(code);
    });
  });
}

/** Why a finished check failed, or null when it passed: a zero exit, and for bend `ALL PROOFS CHECK` too. */
function failure(plan: ProofPlan, r: Exec): string | null {
  if (r.stopped) return r.stopped;
  if (r.exitCode !== 0) return `exited ${r.exitCode ?? "by a signal"}`;
  if (plan.tool === "bend" && !r.output.includes(PROOF_PASS)) return `did not print ${PROOF_PASS}`;
  return null;
}

export interface ProofContext {
  worktree: string;
  /** The mission repo's main checkout, where its own gdp-wired is installed. */
  repoRoot: string;
  /** Each check's log is `<logPrefix>-<n>.log`. */
  logPrefix: string;
  options?: ProofOptions;
}

/** Runs each planned check in turn and returns what each did. A check that can't run fails. */
export async function runProofs(plans: readonly ProofPlan[], ctx: ProofContext): Promise<ProofReceipt[]> {
  const o = ctx.options ?? {};
  const limits = {
    timeoutMs: o.timeoutMs ?? PROOF_TIMEOUT_MS,
    killGraceMs: o.killGraceMs ?? PROOF_KILL_GRACE_MS,
    maxOutputBytes: o.maxOutputBytes ?? PROOF_MAX_OUTPUT_BYTES,
  };
  const receipts: ProofReceipt[] = [];
  for (const [i, plan] of plans.entries()) {
    const logPath = `${ctx.logPrefix}-${i + 1}.log`;
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const started = Date.now();
    const cmd = command(plan, ctx.worktree, ctx.repoRoot, o.env ?? process.env);
    const r: Exec =
      "missing" in cmd ? { exitCode: null, output: "", stopped: cmd.missing } : await exec(cmd, limits);
    const reason = failure(plan, r);
    const argv = "missing" in cmd ? null : cmd.argv;
    const durationMs = Date.now() - started;
    const head = [
      `COMMAND: ${argv ? JSON.stringify(argv) : "(not run)"}`,
      `EXIT_CODE: ${r.exitCode}`,
      `RESULT: ${reason ?? "passed"}`,
    ];
    fs.writeFileSync(
      logPath,
      [...head, `DURATION_MS: ${durationMs}`, "--- OUTPUT ---", r.output].join("\n"),
      "utf8",
    );
    const { tool, lens, files } = plan;
    receipts.push({
      tool,
      lens,
      files,
      argv,
      passed: reason === null,
      exitCode: r.exitCode,
      reason,
      logPath,
      durationMs,
    });
  }
  return receipts;
}
