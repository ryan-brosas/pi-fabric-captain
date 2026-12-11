import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unreadCause } from "../gdp-report.js";
import { onStopSignal, STOP_SIGNALS } from "../process-group.js";
import {
  checkProofs,
  lawLineAt,
  lawLines,
  lawSource,
  PROOF_TIMEOUT_MS,
  type ProofFault,
  type ProofOptions,
  type ProofRun,
  plansFor,
} from "../proof-check.js";
import type { MissionRecord } from "../types.js";
import { type CommandRunner, firstLine } from "./exec.js";
import { checkUnitCode } from "./preflight.js";
import { gdpWiredTool, PROOF_TOOLS, resolveTools, toolHomeDirs } from "./tools.js";
import type { Refusal, ToolPin } from "./types.js";
import { unitEnvironment } from "./unit-env.js";

/** What start's proof pre-flight checks (Q49 B, 4.6b), read once from the base start uses. */
export interface ProofScope {
  /** `captain/<slug>/integration` when it exists, else the mission's base branch: where slices start from. */
  ref: string;
  /** The mission's base branch. */
  baseBranch: string;
  /** The integration worktree, where `ref` is checked out, when `ref` is the integration branch; else null. */
  integrationDir: string | null;
  /** That branch's commit. */
  base: string;
  /** Every `PROOF.bend` tracked at `base`. */
  proofs: string[];
  /** Every file with a law line at `base` (`lawLines`, the rule verify plans by), sorted. */
  laws: string[];
}

/**
 * The programs gdp-wired 0.66.0 runs to read and check a law file, by extension (its `dist/core/extract-*.js`:
 * `python3`, `ruby`, `elixir`, `java`/`javac` unless `JAVA_HOME` is set, `kotlinc`, `go`, `cargo`, `swift`,
 * `clang`/`clang++`, `solc`). TS/JS laws need only node, which the unit pins anyway.
 */
export const LAW_TOOLCHAINS: Readonly<Record<string, readonly string[]>> = {
  ".py": ["python3"],
  ".rb": ["ruby"],
  ".ex": ["elixir"],
  ".exs": ["elixir"],
  ".java": ["java", "javac"],
  ".kt": ["java", "javac", "kotlinc"],
  ".go": ["go"],
  ".rs": ["cargo", "rustc"],
  ".swift": ["swift"],
  ".c": ["clang"],
  ".h": ["clang"],
  ...Object.fromEntries([".cpp", ".cc", ".cxx", ".hpp"].map((e) => [e, ["clang++"]])),
  ".sol": ["solc", "python3"],
};

/** Law files gdp-wired 0.66.0's reader fails to parse when they start with a UTF-8 BOM (N10, tried by hand). */
const BOM_FAILS = new Set([".py", ".go"]);

/** The sync half of the proof pre-flight: the scope, and the pins it adds to the unit's. */
export interface ProofPreflight {
  scope: ProofScope | null;
  pins: ToolPin[];
  refusals: Refusal[];
}

/** The base start checks, or null when the repo has no `PROOF.bend` and no law file there. Throws when git fails. */
export function proofScope(
  root: string,
  mission: MissionRecord,
  run: CommandRunner,
  git: string,
): ProofScope | null {
  const sha = (ref: string) => run(git, ["-C", root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  let ref = mission.integrationBranch;
  let r = sha(`refs/heads/${ref}`);
  if (r.status !== 0) {
    ref = mission.baseBranch;
    r = sha(ref);
    if (r.status !== 0) throw new Error(`git can't find ${ref} in ${root}: ${firstLine(r)}`);
  }
  const base = r.stdout.trim();
  const tree = run(git, ["-C", root, "ls-tree", "-r", "-z", "--name-only", base]);
  if (tree.status !== 0) throw new Error(`git ls-tree ${base} in ${root} failed: ${firstLine(tree)}`);
  const proofs = tree.stdout.split("\0").filter((f) => path.basename(f) === "PROOF.bend");
  const laws = [...lawLines(root, base).keys()].sort();
  if (proofs.length === 0 && laws.length === 0) return null;
  const integrationDir = ref === mission.integrationBranch ? mission.integrationDir : null;
  return { ref, baseBranch: mission.baseBranch, integrationDir, base, proofs, laws };
}

/** Where start pins tools from: the caller's `PATH` and home. */
export interface PinFrom {
  searchPath: string;
  /** Where `~/.bend/bin` and `~/.elan/bin` are looked for; null: only `searchPath` counts (resume, Q51). */
  home?: string | null;
  /** How `searchPath` is named in a `tool-missing` reason. Default `PATH`. */
  label?: string;
}

/**
 * Pins every tool the checks at `scope` need that `pins` lacks, as the unit will run them: bend and lean for a
 * `PROOF.bend`, gdp-wired for a law file, and each toolchain gdp-wired runs for the law files' languages
 * (`LAW_TOOLCHAINS`). They join the unit's `PATH`, so the probes and the check below run them as verify will.
 */
export function pinProofTools(
  root: string,
  scope: ProofScope | null,
  from: PinFrom,
  pins: readonly ToolPin[],
): ProofPreflight {
  if (!scope) return { scope, pins: [...pins], refusals: [] };
  const have = new Set(pins.map((p) => p.name));
  const why = new Map<string, string>();
  const need = (name: string, reason: string) => {
    if (!have.has(name) && !why.has(name)) why.set(name, reason);
  };
  for (const t of scope.proofs.length > 0 ? PROOF_TOOLS : [])
    need(t, `bend --verdict on ${scope.proofs[0]} needs it`);
  const out: ToolPin[] = [];
  const refusals: Refusal[] = [];
  if (scope.laws.length > 0 && !have.has("gdp-wired")) {
    const found = gdpWiredTool(root, from.searchPath);
    if (found) out.push({ name: "gdp-wired", path: found });
    else need("gdp-wired", `the repo has laws at ${scope.ref} (${scope.laws[0]})`);
  }
  for (const f of scope.laws) {
    for (const t of LAW_TOOLCHAINS[path.extname(f)] ?? []) need(t, `gdp-wired check runs it for ${f}`);
  }
  const homeDirs = from.home === null ? {} : toolHomeDirs(from.home ?? os.homedir());
  const r = resolveTools([...why.keys()], from.searchPath, homeDirs);
  for (const name of r.missing)
    refusals.push({
      rule: "tool-missing",
      reason: `${name} is not on ${from.label ?? "PATH"}, but ${why.get(name)}`,
    });
  out.push(...r.pins);
  // The repo's own gdp-wired is the one in-repo program the unit may run (verify finds it by path).
  const own = path.join(root, "node_modules", ".bin", "gdp-wired");
  refusals.push(
    ...checkUnitCode(
      root,
      out.filter((p) => p.path !== own).map((p) => ({ label: p.name, path: p.path })),
    ),
  );
  return { scope, pins: [...pins, ...out], refusals };
}

/** What the check at start needs beyond the scope. */
export interface ProofCheckDeps {
  run: CommandRunner;
  git: string;
  /** The unit's fixed `PATH`: the checks resolve and run every tool with it, as verify in the unit does. */
  pathEnv: string;
  /** The env file the unit loads (`EnvironmentFile=`): systemd reads it for the checks' environment (Q53 A). */
  envFile: string;
  out: (line: string) => void;
  /** Limits per check; default 4.6's (`PROOF_TIMEOUT_MS`, the kill grace, the output caps). */
  options?: Omit<ProofOptions, "env">;
}

/** At most ten faults per check, then how many more. */
const MAX_LISTED = 10;

/** The folder name's start: `captain-proof-preflight-<pid>-`, so a later start knows whose it was. */
const TMP_PREFIX = "captain-proof-preflight-";

/**
 * The environment the pre-flight's checks run in (Q53 A, MF1): the unit's, read from a transient unit with the
 * unit's env file and `PATH` (`unitEnvironment`), so a variable set only in the caller's shell (`GOFLAGS`,
 * `JAVA_HOME`, `BENDTT`, ...) never reaches the check, and one systemd reads from the env file does. Throws
 * when the user manager can't run it. The working folder is `/`: it changes no variable.
 */
export function preflightEnv(deps: Pick<ProofCheckDeps, "run" | "envFile" | "pathEnv">): NodeJS.ProcessEnv {
  return unitEnvironment({ workingDirectory: "/", envFile: deps.envFile, pathEnv: deps.pathEnv }, deps.run);
}

/**
 * systemd gave the unit a `PATH` other than the pinned one (a line `checkEnvFile`'s scan missed): the check
 * would run other tools than verify's. Names the variable and the file, never a value.
 */
function pathRefusal(env: NodeJS.ProcessEnv, deps: ProofCheckDeps): Refusal[] {
  if (env.PATH === deps.pathEnv) return [];
  return [
    {
      rule: "env-sets-path",
      reason: `the unit's environment has a PATH other than the one start pins (systemd read ${deps.envFile}); remove the PATH line from it`,
    },
  ];
}

/** This process's pre-flight temp folders whose start has not returned (a long-lived host may run several). */
const running = new Set<string>();

/**
 * Nit 4: removes the temp folders of earlier starts whose process is gone (a refused start keeps its logs
 * there for the user to read), and this process's own from starts that have returned (re-check nit 3: Pi
 * hosting `/captain start` lives on). Only plain folders owned by `uid` (this user), named with a pid.
 */
export function sweepOldPreflights(
  tmpRoot: string = os.tmpdir(),
  uid: number | undefined = process.getuid?.(),
): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(tmpRoot);
  } catch {
    return [];
  }
  return names.filter((name) => {
    const pid = Number(/^captain-proof-preflight-(\d+)-/.exec(name)?.[1]);
    const dir = path.join(tmpRoot, name);
    if (!(pid > 0) || (pid === process.pid ? running.has(dir) : alive(pid))) return false;
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || st.uid !== uid) return false;
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The checkout's git died by a stop signal: a terminal's Ctrl-C to start's group, or a `kill` of git alone. */
class StoppedBySignal extends Error {
  constructor(
    readonly signal: NodeJS.Signals,
    what: string,
  ) {
    super(`git ${what} was killed by ${signal}, which this process did not get; start stopped`);
  }
}

/**
 * Nit 2, 3: the files of `sha` in `dir`, written by the repo's own git with its own config and filters (as
 * verify's `git worktree add` checks out), through a temp index: nothing is written in the repo (no index,
 * ref or object) and no hook runs. MF-A: `dir` is the work tree, so attributes come from it (empty at first)
 * and then the temp index, which is `sha`'s: never from the repo's own working folder.
 */
function checkOut(root: string, sha: string, tmp: string, dir: string, deps: ProofCheckDeps): void {
  const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
  const git = ["-c", "core.hooksPath=/dev/null", "-C", root, `--work-tree=${dir}`];
  fs.mkdirSync(dir);
  for (const args of [
    [...git, "read-tree", sha],
    [...git, "checkout-index", "--all"],
  ]) {
    const r = deps.run(deps.git, args, { timeoutMs: 600_000, env });
    const stop = STOP_SIGNALS.find((s) => s === r.signal);
    if (stop) throw new StoppedBySignal(stop, args.slice(5).join(" "));
    if (r.status !== 0) throw new Error(`git ${args.slice(5).join(" ")} failed: ${firstLine(r)}`);
  }
}

/**
 * Q49 B: the same checks verify runs, once, on every law file and `PROOF.bend` at `scope.base`, in a checkout
 * of it in a temp folder (`checkOut`: nothing is written in the repo), with the unit's `PATH`.
 * Each problem becomes one refusal that says what to do: a law gdp-wired 0.66.0 can't read where it sits
 * (`law-unread`), a Python or Go law file with a BOM (`law-bom`), and each fault of a failing check
 * (`proof-fails`). The checkout is removed; a failing check's logs stay in the temp folder the refusal names,
 * until a later start finds its process gone. On SIGINT, SIGTERM or SIGHUP the running check's group is
 * killed and the whole temp folder removed before the process ends by that signal (MF1).
 */
export async function checkProofsAtStart(
  root: string,
  scope: ProofScope | null,
  deps: ProofCheckDeps,
): Promise<Refusal[]> {
  if (!scope) return [];
  // Before the temp folder: a user manager start can't reach leaves nothing behind.
  const env = preflightEnv(deps);
  const wrongPath = pathRefusal(env, deps);
  if (wrongPath.length > 0) return wrongPath;
  sweepOldPreflights();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `${TMP_PREFIX}${process.pid}-`));
  running.add(tmp);
  const dir = path.join(tmp, "repo");
  let keep = false;
  const unhook = onStopSignal(() => fs.rmSync(tmp, { recursive: true, force: true }));
  try {
    const plans = plansFor(scope.proofs, scope.laws.some(lawSource) ? scope.laws : []);
    const sha = scope.base.slice(0, 12);
    const minutes = Math.ceil((deps.options?.timeoutMs ?? PROOF_TIMEOUT_MS) / 60_000);
    deps.out(
      `checking proofs at ${scope.ref} (${sha}): ${plans.length} check(s), each stopped after ${minutes} min`,
    );
    checkOut(root, scope.base, tmp, dir, deps);
    const found = staticProblems(scope.laws, dir);
    const refusals = found.map((p) => p.refusal);
    const flagged = new Set(found.map((p) => `${p.file}#read`));
    const started = Date.now();
    const runs = await checkProofs(plans, {
      worktree: dir,
      repoRoot: root,
      logPrefix: path.join(tmp, "logs", "proof"),
      options: { ...deps.options, env },
      lawLines: plans.some((p) => p.tool === "gdp-wired") ? lawLineAt(root, scope.base) : undefined,
    });
    const failed = runs.flatMap((r) => checkProblems(r, flagged, `${scope.ref} (${sha})`, fixOn(scope)));
    keep = failed.length > 0;
    const took = ((Date.now() - started) / 1000).toFixed(1);
    if (failed.length === 0) deps.out(`proofs at ${scope.ref} checked in ${took} s`);
    return [...refusals, ...failed];
  } catch (e) {
    // Re-check 2 (a): a terminal's Ctrl-C reached this process too, and its handler (still hooked) ends start by
    // that signal (130) once the loop delivers it. A signal to git alone (`pkill git` beside Pi hosting
    // `/captain start`) never fires it, so start fails with the line (exit 2) and the host lives on. N3: while
    // git ran (`spawnSync`) the loop was blocked, so a signal this process got too is already queued; the next
    // turn's poll phase delivers it, and `setImmediate` runs in the check phase after that poll.
    if (e instanceof StoppedBySignal) await new Promise((r) => setImmediate(r));
    throw e;
  } finally {
    unhook();
    running.delete(tmp);
    fs.rmSync(keep ? dir : tmp, { recursive: true, force: true });
    if (keep) fs.rmSync(path.join(tmp, "index"), { force: true });
  }
}

/** Laws gdp-wired 0.66.0 never reads where they sit (4.6 N9's causes), and law files it can't parse for a BOM. */
function staticProblems(laws: readonly string[], dir: string): { file: string; refusal: Refusal }[] {
  const out: { file: string; refusal: Refusal }[] = [];
  for (const file of laws) {
    const cause = unreadCause(file, dir);
    if (cause) out.push({ file, refusal: { rule: "law-unread", reason: `${file}: ${cause}` } });
    else if (BOM_FAILS.has(path.extname(file)) && startsWithBom(path.join(dir, file)))
      out.push({
        file,
        refusal: {
          rule: "law-bom",
          reason: `${file}: starts with a UTF-8 byte order mark, which gdp-wired's reader can't parse; save it without the BOM`,
        },
      });
  }
  return out;
}

function startsWithBom(file: string): boolean {
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    const fd = fs.openSync(file, "r");
    try {
      const b = Buffer.alloc(3);
      return fs.readSync(fd, b, 0, 3, 0) === 3 && b.equals(Buffer.from([0xef, 0xbb, 0xbf]));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * N2 (Q56 A): where to fix a failing check. The integration branch is checked out in the mission's integration
 * worktree (a checkout elsewhere fails), and a fix on the base reaches it only when merged in.
 */
function fixOn(scope: ProofScope): string {
  if (scope.integrationDir === null) return `fix it on ${scope.ref}`;
  return `fix it on ${scope.ref} (checked out at ${scope.integrationDir}; commit the fix there, or merge it from ${scope.baseBranch})`;
}

/** One refusal per fault of a failed check (a `<file>#read` already named by `staticProblems` is left out). */
function checkProblems(r: ProofRun, flagged: ReadonlySet<string>, at: string, fix: string): Refusal[] {
  if (r.receipt.passed) return [];
  const { tool, files, logPath } = r.receipt;
  const what = tool === "bend" ? `bend --verdict on ${files[0]}` : "gdp-wired check";
  const todo = `${fix}, then start again (log: ${logPath})`;
  const left: ProofFault[] = r.faults.filter((f) => !flagged.has(f.key));
  if (left.length === 0 && r.faults.length > 0) return [];
  const texts = left.length > 0 ? left.map((f) => f.text) : [r.receipt.reason ?? "failed"];
  const out = texts
    .slice(0, MAX_LISTED)
    .map((t): Refusal => ({ rule: "proof-fails", reason: `${what} at ${at}: ${t}; ${todo}` }));
  if (texts.length > MAX_LISTED)
    out.push({
      rule: "proof-fails",
      reason: `${what} at ${at}: and ${texts.length - MAX_LISTED} more; ${todo}`,
    });
  return out;
}
