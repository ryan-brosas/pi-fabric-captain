import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clip, gdpFaults, type ProofFault, readGdpReport } from "./gdp-report.js";
import { type GroupRun, runInGroup } from "./process-group.js";
import { gdpWiredTool, repoGdpWired, resolveTools, toolHomeDirs } from "./service/tools.js";
import type { ProofLens, ProofReceipt, ProofTool } from "./types.js";

export type { ProofFault } from "./gdp-report.js";

/** What `bend <PROOF.bend> --verdict` prints when every proof checks. */
export const PROOF_PASS = "ALL PROOFS CHECK";

/** One `git grep -E` pattern for a law line, and the pathspecs it applies to. */
export interface LawRule {
  files: readonly string[];
  line: string;
}

/**
 * Every non-ASCII code point JS `\s` matches, which gdp-wired's `FORMS` read as a space: ECMAScript
 * WhiteSpace (U+FEFF and each Unicode Zs) and LineTerminator (U+2028, U+2029). The ASCII ones are `[[:space:]]`.
 */
export const JS_UNICODE_SPACES: readonly number[] = [
  ...[0x00a0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a],
  ...[0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff],
];
/**
 * One JS `\s` for `git grep -E`: `[[:space:]]` misses the Unicode spaces (all of them under `LC_ALL=C`), so
 * each is a literal alternative; a bracket would read them by byte in a C locale.
 */
const SP = `([[:space:]]|${JS_UNICODE_SPACES.map((c) => String.fromCodePoint(c)).join("|")})`;
/**
 * The law tag after a comment opener as `FORMS[0]` reads it, `law\s+[^:]` (a bare `gdp: law`, `gdp: law-like` or
 * `gdp: lawful` is no law), or `law:` with no name, which gdp-wired drops: counted, so the check names it (N1).
 */
const TAG = `${SP}*gdp:${SP}*law(${SP}+[^:]|${SP}*:)`;
/**
 * The `GdpLaw`, `gdp.law` or `gdp_law` annotation with its quoted law (as `FORMS` read it), and a Rust
 * `#[doc = "gdp: law ..."]`.
 */
const MARKS = [
  `@(GdpLaw|gdp\\.law|gdp_law)${SP}*\\(?${SP}*(value${SP}*=${SP}*)?["']`,
  `#\\[doc${SP}*=${SP}*"${TAG}`,
];

/**
 * A law line in a file gdp-wired 0.66.0 reads with its TS/JS reader (`scopedTS`, `cli.js`), which reads a
 * law only on its own line: after leading whitespace, a comment opener its standalone check takes (`//`,
 * `/*`, `*`) then the tag, or a mark. A mark inside a string or mid-line in prose is no law there.
 */
export const OWN_LINE_LAW = `^${SP}*((//+|/\\*|\\*)${TAG}|${MARKS.join("|")})`;

/**
 * A law line in every other file gdp-wired 0.66.0 reads: its `laws.js` `FORMS`, which `lawsIn` applies
 * anywhere on a line, so a law trailing a `def` or `fun` line, or an annotation after `public`, counts.
 */
export const ANY_LINE_LAW = `(#|//|--|%|/\\*|^${SP}*\\*)${TAG}|${MARKS.join("|")}`;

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
 * Extensions gdp-wired 0.66.0 reads while it checks a law but never takes as a target (`LAW_FILES`):
 * - TS/JS: `relativeImports` (`cli.js`) reads an import by its exact path, or with `.jsx` or `.cjs` dropped.
 * - C/C++: the reader and the harness compile the target with clang, so every `#include`d header comes with it.
 * - Go: the reader's `build.ImportDir` and the harness's `go build` take a package's cgo files.
 * - Ruby: `rb/reader.rb` reads the `*.gemspec` beside the code.
 */
export const LAW_READ_EXTS: readonly string[] = [
  ...["cts", "cjs", "jsx"],
  ...["hh", "hxx", "h++", "hp", "H", "inl", "inc", "ipp", "tpp", "tcc", "txx", "ixx", "def"],
  ...["C", "c++", "cp", "CPP"],
  ...["s", "S", "sx", "m", "mm", "f", "F", "for", "f90", "swig", "swigcxx", "syso"],
  "gemspec",
];

/**
 * Files gdp-wired 0.66.0, or the build it runs, reads by name while it checks a law: `configFor`'s option
 * holders, the markers `targetsOf` and its readers find a root by, and the manifests `go`, `cargo`, Bundler
 * and clang (`compile_commands.json`) read.
 */
export const LAW_READ_NAMES: readonly string[] = [
  ...["gdp.toml", "pyproject.toml", "package.json", "setup.cfg", "foundry.toml", "compile_commands.json"],
  ...["Cargo.toml", "Cargo.lock", "go.mod", "go.sum", "go.work", "go.work.sum", "Gemfile", "Gemfile.lock"],
];

const READ_EXTS = new Set([...LAW_FILES.map((f) => f.slice(1)), ...LAW_READ_EXTS.map((e) => `.${e}`)]);
const READ_NAMES = new Set(LAW_READ_NAMES);
/**
 * True when gdp-wired can read `file` while it checks a law: a target (`LAW_FILES`), a file a target pulls in
 * (`LAW_READ_EXTS`), or one it reads by name (`LAW_READ_NAMES`). A change to one checks every law (Q46 A).
 */
export const lawSource = (file: string): boolean =>
  READ_EXTS.has(path.extname(file)) || READ_NAMES.has(path.basename(file));

/**
 * The `git grep` argvs (after `git`) for law lines, one per `LAW_RULES` entry, at `rev` or, when null, in
 * the work tree's tracked files. Callers run each and merge (the file sets are disjoint). `planProofs`,
 * `lawEdits` and the pre-flight's `gdpWiredNeed` use it. `-a` greps a file `.gitattributes` marks binary
 * too. `--threads=4`: each thread compiles the `SP` alternations again, which with one per CPU (32 here)
 * took 55 ms on a tiny tree, against 6 ms with 4.
 */
export function lawGrep(rev: string | null, flags: readonly string[] = []): string[][] {
  return LAW_RULES.map((r) => [
    "grep",
    "-a",
    "--threads=4",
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
  /** Paths relative to the worktree: one `PROOF.bend`, or every file with a law line at HEAD (`LAW_RULES`). */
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
/** gdp-wired's `--json` report holds every law's search and assumptions, so its cap is larger. */
export const GDP_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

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
 * `.bend` file, and, when it touches (adds, edits, deletes or renames) a file gdp-wired reads (`lawSource`),
 * one `gdp-wired check` on every file that holds a law line (`lawLines`) at HEAD: a law can break through a
 * file it depends on (Go checks the package, Rust the crate, TS the relative imports) (Q46 A).
 * `changedFiles` must list a rename's old and new paths (`git diff --no-renames`).
 * Throws when git fails, so a verify can't skip the check.
 */
export function planProofs(
  worktree: string,
  changedFiles: readonly string[],
  bendTouched: boolean,
): ProofPlan[] {
  const proofs = bendTouched ? trackedProofs(worktree) : [];
  const laws = changedFiles.some(lawSource) ? [...lawLines(worktree, "HEAD").keys()].sort() : [];
  return plansFor(proofs, laws);
}

/** One `bend --verdict` per `PROOF.bend`, then one `gdp-wired check` on every law file, when there is one. */
export function plansFor(proofs: readonly string[], laws: readonly string[]): ProofPlan[] {
  const plans: ProofPlan[] = proofs.map((file) => ({ tool: "bend", lens: "bend-prover", files: [file] }));
  if (laws.length > 0) plans.push({ tool: "gdp-wired", lens: "law-guard", files: [...laws] });
  return plans;
}

/**
 * Each tracked file's trimmed law lines (`lawGrep`) at commit `rev`; files without one are absent.
 * One `git grep` per law rule over the whole tree. Throws when git fails, so a verify can't skip the check.
 */
export function lawLines(worktree: string, rev: string): Map<string, string[]> {
  return new Map([...lawLineAt(worktree, rev)].map(([f, ls]) => [f, ls.map((l) => l.text)]));
}

/** One law line: its 1-based number and trimmed text. */
export interface LawLine {
  line: number;
  text: string;
}

/** `lawLines`, with each line's number (`git grep -n`), which gdp-wired's `where` names. */
export function lawLineAt(worktree: string, rev: string): Map<string, LawLine[]> {
  const out = new Map<string, LawLine[]>();
  for (const argv of lawGrep(rev, ["-z", "-n"])) {
    const r = spawnSync("git", argv, { cwd: worktree, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0 && r.status !== 1)
      throw new Error(`git grep for law lines at ${rev} failed: ${(r.stderr ?? "").trim()}`);
    addLawLines(out, r.stdout ?? "", rev);
  }
  return out;
}

/** Adds each `git grep -z -n` match (`<rev>:<path>\0<n>\0<line>\n`) to `out`, by path. */
function addLawLines(out: Map<string, LawLine[]>, text: string, rev: string): void {
  // A path may hold a newline, and a line a NUL (`-a` greps every file as text): it runs to the next newline.
  for (let at = 0; at < text.length; ) {
    const nameEnd = text.indexOf("\0", at);
    const numEnd = nameEnd < 0 ? -1 : text.indexOf("\0", nameEnd + 1);
    if (numEnd < 0) break;
    const lineEnd = text.indexOf("\n", numEnd);
    const file = text.slice(at + rev.length + 1, nameEnd);
    const line = Number(text.slice(nameEnd + 1, numEnd));
    const body = text.slice(numEnd + 1, lineEnd < 0 ? text.length : lineEnd).trim();
    const lines = out.get(file);
    if (lines) lines.push({ line, text: body });
    else out.set(file, [{ line, text: body }]);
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
  return { argv: [tool, "check", ...files, "--no-propose", "--json"], cwd: worktree, env };
}

/** At most five faults, then how many more: a card names what failed, not every file checked. */
const listFaults = (faults: readonly ProofFault[]): string =>
  [
    ...faults.slice(0, 5).map((f) => f.text),
    ...(faults.length > 5 ? [`and ${faults.length - 5} more`] : []),
  ].join("; ");

/** Why a check failed (null when it passed), and what it found wrong. */
interface Verdict {
  reason: string | null;
  faults: ProofFault[];
}

/**
 * A check passes on a zero exit, for bend with `ALL PROOFS CHECK` printed, and for gdp-wired with its
 * `--json` report read and every planned law file's laws (`want`) read and proven by it: gdp-wired exits
 * 0 on a file it read no law from (a `working-tree-encoding` its reader can't parse, a law outside what
 * its target reads) (4.6 MF6). Exit 2 is gdp-wired not able to check, with why.
 */
function verdict(
  plan: ProofPlan,
  r: GroupRun,
  worktree: string,
  want: (f: string) => readonly number[],
): Verdict {
  // A fault with no report behind it is keyed by the files its plan checked, so a base run on another
  // PROOF.bend, or on another set of law files, never excuses it (4.6 MF10).
  const key = (reason: string) => `${plan.tool}:${JSON.stringify(plan.files)}:${reason}`;
  const plain = (reason: string, flag?: "inconclusive" | "unkeyed"): Verdict => ({
    reason,
    faults: [{ key: key(reason), text: reason, ...(flag ? { [flag]: true } : {}) }],
  });
  // Stopped at a limit or killed by a signal, a check says nothing about the laws (N3).
  if (r.stopped) return plain(r.stopped, r.cut !== undefined ? "inconclusive" : undefined);
  if (r.signal) return plain(`killed by ${r.signal}`, "inconclusive");
  if (plan.tool === "bend") {
    // bend stops at a file's first failing proof and names it, so a slice that breaks an earlier proof than
    // base's fails with another reason, which base can't excuse (N14).
    if (r.exitCode !== 0) {
      const exited = `exited ${r.exitCode ?? "by a signal"}`;
      const at = bendWhere(r.output, path.join(worktree, plan.files[0] ?? "PROOF.bend"));
      return at ? plain(`${exited} at ${at}`) : plain(exited, "unkeyed");
    }
    return r.output.includes(PROOF_PASS)
      ? { reason: null, faults: [] }
      : plain(`did not print ${PROOF_PASS}`);
  }
  const report = readGdpReport(r.output);
  const faults = report ? gdpFaults(report, worktree, plan.files, want) : [];
  const said = faults.length > 0 ? listFaults(faults) : null;
  if (r.exitCode === 2) {
    const last = r.output.trim().split("\n").at(-1) ?? "";
    const why = said ?? (report ? "no reason given" : clipLine(last));
    return {
      reason: `gdp-wired could not run (exited 2): ${why}`,
      faults: said ? faults : plain(why).faults,
    };
  }
  if (r.exitCode !== 0) {
    const base = `exited ${r.exitCode ?? "by a signal"}`;
    return said ? { reason: `${base}: ${said}`, faults } : plain(base);
  }
  if (!report) return plain("exited 0 but printed no gdp-wired --json report");
  return said ? { reason: `exited 0 but ${said}`, faults } : { reason: null, faults: [] };
}

const clipLine = (s: string): string => clip(s) || "no output";

/**
 * Where bend 2.0.41 says a failed `--verdict` failed: the definition its `Location:` line names (a proof, or a
 * definition such as `b` with a type error, N17), else its `--> <path>:<line>:<col>` place, the path made
 * relative to `proof`'s folder, since the worktree differs at base (a parse error or a missing import leaves
 * `Location:` empty, N16). Null when it printed neither: such a failure is never excused.
 */
export function bendWhere(output: string, proof: string): string | null {
  const name = /^Location: ([\w.:-]{1,80})$/m.exec(output)?.[1];
  if (name) return name;
  const place = /^--> (.+):(\d+):(\d+)[ \t]*$/m.exec(output);
  if (!place) return null;
  const dir = path.dirname(proof);
  const from = (d: string) => path.relative(d, place[1] ?? "");
  let rel = from(dir);
  if (rel.startsWith("..")) {
    try {
      rel = from(fs.realpathSync(dir));
    } catch {
      // Keep the plain relative path.
    }
  }
  return `${rel}:${place[2]}:${place[3]}`;
}

export interface ProofContext {
  worktree: string;
  /** The mission repo's main checkout, where its own gdp-wired is installed. */
  repoRoot: string;
  /** Each check's log is `<logPrefix>-<n>.log`. */
  logPrefix: string;
  options?: ProofOptions;
  /** The law lines a gdp-wired check is matched against; default `lawLineAt(worktree, "HEAD")`. */
  lawLines?: Map<string, LawLine[]>;
}

/** A check's receipt, and what it found wrong (empty when it passed). */
export interface ProofRun {
  receipt: ProofReceipt;
  faults: ProofFault[];
}

/** Runs each planned check in turn and returns what each did. A check that can't run fails. */
export async function runProofs(plans: readonly ProofPlan[], ctx: ProofContext): Promise<ProofReceipt[]> {
  return (await checkProofs(plans, ctx)).map((r) => r.receipt);
}

/**
 * `runProofs`, with each check's faults. A gdp-wired check wants each law file's law lines at HEAD
 * (`lawLineAt`), at least one, read by gdp-wired, each by its line number.
 */
export async function checkProofs(plans: readonly ProofPlan[], ctx: ProofContext): Promise<ProofRun[]> {
  const o = ctx.options ?? {};
  const gdp = plans.some((p) => p.tool === "gdp-wired");
  const at = gdp ? (ctx.lawLines ?? lawLineAt(ctx.worktree, "HEAD")) : new Map();
  const want = (f: string): number[] => (at.get(f) ?? []).map((l: LawLine) => l.line);
  const runs: ProofRun[] = [];
  for (const [i, plan] of plans.entries()) {
    const limits = {
      timeoutMs: o.timeoutMs ?? PROOF_TIMEOUT_MS,
      killGraceMs: o.killGraceMs ?? PROOF_KILL_GRACE_MS,
      maxOutputBytes:
        o.maxOutputBytes ?? (plan.tool === "gdp-wired" ? GDP_MAX_OUTPUT_BYTES : PROOF_MAX_OUTPUT_BYTES),
    };
    const logPath = `${ctx.logPrefix}-${i + 1}.log`;
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const started = Date.now();
    const cmd = command(plan, ctx.worktree, ctx.repoRoot, o.env ?? process.env);
    const r: GroupRun =
      "missing" in cmd
        ? { exitCode: null, signal: null, output: "", stopped: cmd.missing }
        : await runInGroup(cmd, limits);
    const { reason, faults } = verdict(plan, r, ctx.worktree, want);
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
    const receipt: ProofReceipt = {
      tool,
      lens,
      files,
      argv,
      passed: reason === null,
      exitCode: r.exitCode,
      reason,
      logPath,
      durationMs,
    };
    runs.push({ receipt, faults: reason === null ? [] : faults });
  }
  return runs;
}
