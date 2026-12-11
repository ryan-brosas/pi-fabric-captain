import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type GroupRun, runInGroup } from "./process-group.js";
import { gdpWiredTool, repoGdpWired, resolveTools, toolHomeDirs } from "./service/tools.js";
import type { ProofLens, ProofReceipt, ProofTool } from "./types.js";

/** What `bend <PROOF.bend> --verdict` prints when every proof checks. */
export const PROOF_PASS = "ALL PROOFS CHECK";

/** One `git grep -E` pattern for a law line, and the pathspecs it applies to. */
export interface LawRule {
  files: readonly string[];
  line: string;
}

/** The law tag after a comment opener, then a word end (`gdp: lawful` is no law). */
const TAG = "[[:space:]]*gdp:[[:space:]]*law([^[:alnum:]_]|$)";
/** The `GdpLaw`, `gdp.law` or `gdp_law` annotation, and a Rust `#[doc = "gdp: law ..."]`. */
const MARKS = ["@(GdpLaw|gdp\\.law|gdp_law)([^[:alnum:]_]|$)", `#\\[doc[[:space:]]*=[[:space:]]*"${TAG}`];

/**
 * A law line in a file gdp-wired 0.66.0 reads with its TS/JS reader (`scopedTS`, `cli.js`), which reads a
 * law only on its own line: after leading whitespace, a comment opener (`//`, `/*`, `*`, `#`, `--`, `%`)
 * then the tag, or a mark. A mark inside a string or mid-line in prose is no law there.
 */
export const OWN_LINE_LAW = `^[[:space:]]*((//+|/\\*|\\*+|#+|--|%+)${TAG}|${MARKS.join("|")})`;

/**
 * A law line in every other file gdp-wired 0.66.0 reads: its `laws.js` `FORMS`, which `lawsIn` applies
 * anywhere on a line, so a law trailing a `def` or `fun` line, or an annotation after `public`, counts.
 */
export const ANY_LINE_LAW = `(#|//|--|%|/\\*|^[[:space:]]*\\*)${TAG}|${MARKS.join("|")}`;

const exts = (list: readonly string[]) => list.map((ext) => `*.${ext}`);

/**
 * Each extension gdp-wired 0.66.0 reads (`EXT` in its `dist/core/cli.js`) under the rule its reader keeps:
 * own-line for the ones `scoped` hands to `scopedTS` (`/\.[cm]?[jt]sx?$/`), anywhere for the rest.
 */
export const LAW_RULES: readonly LawRule[] = [
  { files: exts(["ts", "mts", "tsx", "js", "mjs"]), line: OWN_LINE_LAW },
  {
    files: exts([
      ...["py", "rb", "ex", "exs", "java", "kt", "go", "rs", "swift"],
      ...["c", "h", "cpp", "cc", "cxx", "hpp", "sol"],
    ]),
    line: ANY_LINE_LAW,
  },
];

/** Every extension gdp-wired 0.66.0 reads, as `git grep` pathspecs. */
export const LAW_FILES: readonly string[] = LAW_RULES.flatMap((r) => r.files);

/**
 * The `git grep` argvs (after `git`) for law lines, one per `LAW_RULES` entry, at `rev` or, when null, in
 * the work tree's tracked files. Callers run each and merge (the file sets are disjoint). `planProofs`,
 * `lawEdits` and the pre-flight's `gdpWiredNeed` use it.
 */
export function lawGrep(rev: string | null, flags: readonly string[] = []): string[][] {
  return LAW_RULES.map((r) => [
    "grep",
    "-I",
    ...flags,
    "-E",
    "-e",
    r.line,
    ...(rev ? [rev] : []),
    "--",
    ...r.files,
  ]);
}

/** One check Captain runs itself on a slice's verified commit (spec, Formal proofs). */
export interface ProofPlan {
  tool: ProofTool;
  /** The lens whose failure this check's failure is: a failed one always escalates (`kernel.afterFailure`). */
  lens: ProofLens;
  /** Paths relative to the worktree: one `PROOF.bend`, or every changed file with a law line (`LAW_RULES`). */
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
 * `.bend` file, and `gdp-wired check` on the changed files that hold a law line (`lawLines`) at HEAD.
 * Throws when git fails, so a verify can't skip the check.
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
  const marked = lawLines(worktree, "HEAD");
  const laws = changedFiles.filter((f) => marked.has(f));
  if (laws.length > 0) plans.push({ tool: "gdp-wired", lens: "law-guard", files: laws });
  return plans;
}

/**
 * Each tracked file's trimmed law lines (`lawGrep`) at commit `rev`; files without one are absent.
 * One `git grep` per law rule over the whole tree. Throws when git fails, so a verify can't skip the check.
 */
export function lawLines(worktree: string, rev: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const argv of lawGrep(rev, ["-z"])) {
    const r = spawnSync("git", argv, { cwd: worktree, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0 && r.status !== 1)
      throw new Error(`git grep for law lines at ${rev} failed: ${(r.stderr ?? "").trim()}`);
    addLawLines(out, r.stdout ?? "", rev);
  }
  return out;
}

/** Adds each `git grep -z` match (`<rev>:<path>\0<line>\n`) to `out`, by path. */
function addLawLines(out: Map<string, string[]>, text: string, rev: string): void {
  // A path may hold a newline, a line never holds a NUL (-I).
  for (let at = 0; at < text.length; ) {
    const nameEnd = text.indexOf("\0", at);
    if (nameEnd < 0) break;
    const lineEnd = text.indexOf("\n", nameEnd);
    const file = text.slice(at + rev.length + 1, nameEnd);
    const line = text.slice(nameEnd + 1, lineEnd < 0 ? text.length : lineEnd).trim();
    const lines = out.get(file);
    if (lines) lines.push(line);
    else out.set(file, [line]);
    at = lineEnd < 0 ? text.length : lineEnd + 1;
  }
}

/**
 * Files whose laws a change removed or weakened: each file that held a law line at `base` and, at HEAD, no
 * longer has every one of those lines (a deleted mark, an edited law text, a deleted or renamed file).
 * A law the change adds is not an edit. These escalate like a law-file edit (4.2a).
 */
export function lawEdits(worktree: string, base: string): string[] {
  const before = lawLines(worktree, base);
  const after = lawLines(worktree, "HEAD");
  const edited: string[] = [];
  for (const [file, lines] of before) {
    const left = [...(after.get(file) ?? [])];
    const lost = lines.some((line) => {
      const i = left.indexOf(line);
      if (i >= 0) left.splice(i, 1);
      return i < 0;
    });
    if (lost) edited.push(file);
  }
  return edited.sort();
}

/** The argv, cwd and env of a check, or why it can't run. */
type Command = { argv: string[]; cwd: string; env: NodeJS.ProcessEnv } | { missing: string };

/** True when `file` is a regular file, not a symlink that could point outside the worktree. */
function regularFile(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * bend and lean resolve as the unit pins them (`resolveTools` on `PATH`, then `~/.bend/bin` and
 * `~/.elan/bin`); bend runs with both folders first on its `PATH`, since `--verdict` runs Lean.
 * gdp-wired resolves as start's pre-flight probed it (`gdpWiredTool`): the mission repo's own
 * devDependency, else the first on `PATH`; never the worktree's.
 */
function command(plan: ProofPlan, worktree: string, repoRoot: string, env: NodeJS.ProcessEnv): Command {
  // Only absolute folders: a relative one (`.`) would resolve inside the worktree, where a builder writes.
  const searchPath = (env.PATH ?? "")
    .split(path.delimiter)
    .filter((d) => path.isAbsolute(d))
    .join(path.delimiter);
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
    if (!regularFile(file)) return { missing: `${plan.files[0]} is not a regular file (a symlink?)` };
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
  const tool = gdpWiredTool(repoRoot, searchPath);
  if (!tool) return { missing: `gdp-wired not found in ${path.dirname(repoGdpWired(repoRoot))} or on PATH` };
  const files = plan.files.map((f) => path.join(worktree, f));
  return { argv: [tool, "check", ...files, "--no-propose"], cwd: worktree, env };
}

/** Why a finished check failed, or null when it passed: a zero exit, and for bend `ALL PROOFS CHECK` too. */
function failure(plan: ProofPlan, r: GroupRun): string | null {
  if (r.stopped) return r.stopped;
  if (r.signal) return `killed by ${r.signal}`;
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
    const r: GroupRun =
      "missing" in cmd
        ? { exitCode: null, signal: null, output: "", stopped: cmd.missing }
        : await runInGroup(cmd, limits);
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
