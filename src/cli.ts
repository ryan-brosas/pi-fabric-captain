#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { sliceOutcomes } from "./captain/scope.js";
import { type CommandRunner, runCommand } from "./captain/service/exec.js";
import { disableWhenDone, UNIT_NAME } from "./captain/service/lifecycle.js";
import { defaultServicePaths } from "./captain/service/paths.js";
import { checkEnvFile } from "./captain/service/preflight.js";
import { type StartDeps, startMission } from "./captain/service/start.js";
import { RUN_EXIT } from "./captain/service/types.js";
import { HcWorkerHost } from "./captain/step/hc-host.js";
import { type JudgeHost, PiFabricJudgeHost } from "./captain/step/judge.js";
import { runMission } from "./captain/step/runner.js";
import type { TokenSource } from "./captain/step/tokens.js";
import type { AppliedEffect, WorkerHost } from "./captain/step/types.js";
import { HcEventWake, type Wake } from "./captain/step/wake.js";
import { CaptainStore } from "./captain/store.js";
import { CliHerdrClient } from "./herdr/hc-client.js";

const USAGE =
  "usage: pi-fabric-captain run [--env-file <path>] <repo> <slug> [--interval <seconds>]\n       pi-fabric-captain start <repo> <slug> [--yes]\n       (run also takes --unit <name> and --interval <seconds> before <repo>; the unit passes them)";

export interface CliDeps {
  /** Default: `hc` through `CliHerdrClient`. */
  host?: WorkerHost;
  /** Default: `pi-fabric -p --mode json`, but only with the default host. */
  judge?: JudgeHost;
  out?: (line: string) => void;
  err?: (line: string) => void;
  wait?: (ms: number) => Promise<void>;
  /** Where worker tokens are read. Default: none. */
  tokenSources?: readonly TokenSource[];
  /** Overrides for `start`; tests point every path at a temp dir and stub systemd. When set, `start`
   * never asks on the terminal unless it passes its own `confirm`. */
  start?: Partial<StartDeps>;
  /** The env file `run` re-checks at boot when no `--env-file` is given. Default: `defaultServicePaths().envFile`. */
  envFile?: string;
  /**
   * Wakes the step when a worker finishes. Default: `HcEventWake` (`hc events` on the mission's label),
   * but only with the default host; a caller's own host brings its own, or none (the timer alone).
   */
  wake?: Wake;
  /** Runs `systemctl` for `run --unit`. Default: `runCommand`; tests stub it. */
  run?: CommandRunner;
}

/**
 * The judge `run` hands to `runMission`: `PiFabricJudgeHost` with the default worker host, starting the
 * pi-fabric daemon before each judge when it is down. A caller that
 * brings its own worker host brings its own judge, or none, so its failures escalate.
 */
export function judgeFor(deps: Pick<CliDeps, "host" | "judge">): JudgeHost | undefined {
  return deps.host ? deps.judge : (deps.judge ?? new PiFabricJudgeHost({ ensureDaemon: true }));
}

interface RunArgs {
  repo: string;
  slug: string;
  intervalMs: number;
  /** `--env-file <path>`: the file the unit loads, which start wrote into `ExecStart`. */
  envFile?: string;
  /** `--unit <name>`: the unit runs this; `run` disables it once the repo has no unfinished mission. */
  unit?: string;
}

const RUN_FLAGS = ["--env-file", "--unit", "--interval"];

/**
 * `run [--env-file <path>] [--unit <name>] [--interval <seconds>] <repo> <slug>`, flags in any order
 * before the repo; `--interval` may also follow the slug. Null on a usage error.
 */
function parseRun(args: readonly string[]): RunArgs | null {
  const flags = new Map<string, string>();
  let i = 0;
  for (; args[i]?.startsWith("--"); i += 2) {
    const [name, value] = [args[i] as string, args[i + 1]];
    if (!RUN_FLAGS.includes(name) || !value || flags.has(name)) return null;
    flags.set(name, value);
  }
  const [repo, slug, ...rest] = args.slice(i);
  if (rest.length === 2 && rest[0] === "--interval" && !flags.has("--interval"))
    flags.set("--interval", rest[1] as string);
  else if (rest.length > 0) return null;
  const seconds = Number(flags.get("--interval") ?? 5);
  const unit = flags.get("--unit");
  if (!repo || !slug || !(seconds > 0) || (unit !== undefined && !UNIT_NAME.test(unit))) return null;
  return { repo, slug, intervalMs: seconds * 1000, envFile: flags.get("--env-file"), unit };
}

/**
 * systemd re-reads the env file at every (re)start, so a PATH line added after `start` would replace the
 * pinned PATH. `run` re-checks it with start's own rule and says why; the caller exits `RUN_EXIT.blocked`,
 * which the unit does not restart. `--env-file` names exactly the file to check; without it (a foreground
 * run, or a unit an older start wrote) the default path is checked.
 */
function envFileRefused(args: RunArgs, deps: CliDeps, err: (l: string) => void): boolean {
  const refusals = checkEnvFile(args.envFile ?? deps.envFile ?? defaultServicePaths().envFile);
  for (const r of refusals) err(`run refused: ${r.rule}: ${r.reason}`);
  return refusals.length > 0;
}

/** Asks one yes/no question on the terminal. */
async function askTty(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

/** `start <repo> <slug> [--yes]`: pre-flight, then install and start the repo's unit. */
async function start(
  args: readonly string[],
  deps: CliDeps,
  out: (l: string) => void,
  err: (l: string) => void,
) {
  const [repo, slug, ...rest] = args;
  if (!repo || !slug || rest.some((a) => a !== "--yes")) {
    err(USAGE);
    return 2;
  }
  const interactive = process.stdin.isTTY && process.stdout.isTTY;
  const result = await startMission(repo, slug, {
    paths: defaultServicePaths(),
    run: runCommand,
    platform: process.platform,
    searchPath: process.env.PATH ?? "",
    packageRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    yes: rest.includes("--yes"),
    confirm: interactive && !deps.start ? askTty : undefined,
    out,
    err,
    now: Date.now,
    ...deps.start,
  });
  return result.code;
}

/** One short line for an applied effect: step, kind, slice, then what happened. */
export function formatEffect(step: number, { effect, result }: AppliedEffect): string {
  const parts = [`step ${step}`, effect.kind, "sliceId" in effect ? effect.sliceId : "-"];
  if (effect.kind === "startWorker" || effect.kind === "settle") parts.push(effect.role);
  if (effect.kind === "recordReview") parts.push(effect.lens, effect.passed ? "pass" : "fail");
  if (effect.kind === "settle")
    parts.push(effect.verdict ? `${effect.outcome}/${effect.verdict}` : effect.outcome);
  if ("workerId" in effect && effect.workerId) parts.push(effect.workerId.slice(0, 8));
  if (
    effect.kind === "block" ||
    effect.kind === "fail" ||
    effect.kind === "escalate" ||
    effect.kind === "pause"
  ) {
    parts.push(`(${effect.reason})`);
  }
  if (effect.kind === "fail" && result.ok && typeof result.next === "string") parts.push(`-> ${result.next}`);
  parts.push(result.ok ? "ok" : `refused: ${result.reason}`);
  return parts.join(" ");
}

/**
 * `run <repo> <slug>`: steps the mission in the foreground until it has nothing left to do.
 * Returns `RUN_EXIT`: 0 when every slice is done (merged, or split with
 * every part merged), 1 when any slice ends blocked or unmerged, 2 on a usage
 * or run error, 3 when the mission ends paused (4.3 caps) with slices unmerged. The unit restarts on 2 and
 * on signals, not on 1 or 3: a restart would only find the same blocked slice or paused mission.
 * A foreground run (outside the unit) is blocked too, with `RUN_EXIT.blocked`, by an env file that sets
 * PATH or can't be read, even though only the unit loads that file.
 */
export async function main(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const err = deps.err ?? ((line: string) => console.error(line));
  const cmd = argv[0];
  if (cmd === "start") return start(argv.slice(1), deps, out, err);
  const args = cmd === "run" ? parseRun(argv.slice(1)) : null;
  if (!args) {
    err(USAGE);
    return RUN_EXIT.error;
  }
  const { repo, slug, intervalMs } = args;
  if (envFileRefused(args, deps, err)) return RUN_EXIT.blocked;
  const root = path.resolve(repo);
  if (!fs.existsSync(path.join(root, ".pi", "captains", "captain.sqlite"))) {
    err(`No Captain store in ${root}`);
    return RUN_EXIT.error;
  }
  let store: CaptainStore | undefined;
  let wake: Wake | undefined;
  try {
    store = new CaptainStore(root);
    if (!store.getMission(slug)) {
      err(`No mission ${slug} in ${root}`);
      return RUN_EXIT.error;
    }
    const host = deps.host ?? new HcWorkerHost({ client: new CliHerdrClient() });
    wake = deps.wake ?? (deps.host ? undefined : new HcEventWake({ labels: { mission: slug } }));
    await runMission(store, slug, {
      host,
      judge: judgeFor(deps),
      intervalMs,
      wait: deps.wait,
      wake,
      tokenSources: deps.tokenSources,
      onStep: (r) => {
        for (const e of r.tokenErrors) out(`step ${r.step} tokens - ${e.source} refused: ${e.error}`);
        for (const a of r.applied) out(formatEffect(r.step, a));
      },
    });
    const slices = store.listSlices(slug);
    const counts = new Map<string, number>();
    for (const s of slices) counts.set(s.status, (counts.get(s.status) ?? 0) + 1);
    out(`mission ${slug}: ${[...counts].map(([status, n]) => `${n} ${status}`).join(", ") || "no slices"}`);
    const outcome = sliceOutcomes(slices);
    for (const s of slices.filter((x) => x.status === "split")) {
      const parts = slices.filter((x) => x.parentSliceId === s.id).map((x) => `${x.id} ${x.status}`);
      out(`split ${s.id} (${outcome.get(s.id)}): ${parts.join(", ") || "no parts"}`);
    }
    const unmerged = slices.filter((s) => s.status !== "split" && outcome.get(s.id) !== "done");
    for (const s of unmerged) out(`${s.status} ${s.id}: ${s.lastError ?? "no reason recorded"}`);
    let code: number = RUN_EXIT.merged;
    if (!slices.every((s) => outcome.get(s.id) === "done")) {
      code = store.getMission(slug)?.status === "paused" ? RUN_EXIT.paused : RUN_EXIT.blocked;
      if (code === RUN_EXIT.paused)
        out(`paused ${slug}: ${store.meter.lastPause(slug)?.reason ?? "no reason recorded"}`);
    }
    return args.unit === undefined ? code : afterUnitRun(store, args.unit, code, deps, out, err);
  } catch (e) {
    err(`run ${slug} failed: ${e instanceof Error ? e.message : String(e)}`);
    return RUN_EXIT.error;
  } finally {
    wake?.close();
    store?.close();
  }
}

/**
 * Under the unit: disables it when the repo has no unfinished mission (plan: the service disables
 * itself), else leaves it enabled and names what is left. A failed disable exits `RUN_EXIT.error`, so the
 * unit restarts and tries again, bounded by its start limit.
 */
function afterUnitRun(
  store: CaptainStore,
  unit: string,
  code: number,
  deps: CliDeps,
  out: (l: string) => void,
  err: (l: string) => void,
): number {
  const done = disableWhenDone(store, unit, deps.run ?? runCommand);
  if (done.kind === "kept") out(`${unit} stays enabled: unfinished missions ${done.unfinished.join(", ")}`);
  if (done.kind === "disabled") out(`no unfinished missions left; disabled ${unit}`);
  if (done.kind !== "failed") return code;
  err(done.reason);
  return RUN_EXIT.error;
}

/**
 * A crash outside `main`'s own catch (an uncaught exception or rejection) would exit 1, the blocked code,
 * and the unit would not restart. Route it to `RUN_EXIT.error` instead.
 */
export function installCrashExit(proc: NodeJS.Process = process): void {
  const crash = (e: unknown) => {
    console.error(`pi-fabric-captain crashed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    proc.exit(RUN_EXIT.error);
  };
  proc.on("uncaughtException", crash);
  proc.on("unhandledRejection", crash);
}

const entry = process.argv[1];
if (entry && fs.realpathSync(entry) === fileURLToPath(import.meta.url)) {
  installCrashExit();
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
