#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { CARDS_USAGE, cardsCommand } from "./captain/cards-cli.js";
import { refuseMissionFolder } from "./captain/control-guard.js";
import { commandNotifier, type Notifier } from "./captain/notify.js";
import {
  type DriverLock,
  drivenBy,
  takeDriverLock,
  waitForDriverLock,
} from "./captain/service/driver-lock.js";
import { type CommandRunner, runCommand } from "./captain/service/exec.js";
import {
  closeOnSignal,
  driveRepo,
  missionExit,
  serviceDrive,
  sweepAtBoot,
  UNIT_NAME,
} from "./captain/service/lifecycle.js";
import { defaultServicePaths } from "./captain/service/paths.js";
import { checkEnvFile } from "./captain/service/preflight.js";
import { type StartDeps, startMission } from "./captain/service/start.js";
import { RUN_EXIT } from "./captain/service/types.js";
import { type Wake as ServiceWake, systemdWake } from "./captain/service/wake.js";
import { defaultSlotsPath, SlotPool } from "./captain/slots.js";
import { type MissionRunOptions, runMission } from "./captain/step/drive.js";
import { HcWorkerHost } from "./captain/step/hc-host.js";
import { type JudgeHost, PiFabricJudgeHost } from "./captain/step/judge.js";
import type { TokenSource } from "./captain/step/tokens.js";
import type { AppliedEffect, WorkerHost } from "./captain/step/types.js";
import { HcEventWake, repoLabel, type Wake } from "./captain/step/wake.js";
import { CaptainStore } from "./captain/store.js";
import { CliHerdrClient } from "./herdr/hc-client.js";

const USAGE = `usage: pi-fabric-captain run [--env-file <path>] <repo> <slug> [--interval <seconds>]\n       pi-fabric-captain run --unit <name> [--env-file <path>] [--interval <seconds>] <repo>\n       pi-fabric-captain start <repo> <slug> [--yes]\n${CARDS_USAGE}`;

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
  /** Runs once per new Accept Card. Default: `commandNotifier()`, but only with the default host. */
  notify?: Notifier;
  /** Starts the repo's service after `cards answer`. Default: `systemctl --user start` with `start`'s overrides. */
  serviceWake?: ServiceWake;
  /** Runs `systemctl` for `run --unit`. Default: `runCommand`; tests stub it. */
  run?: CommandRunner;
  /** The machine slot pool. Default: the one at `defaultSlotsPath()`, but only with the default host. */
  slots?: SlotPool;
  /** The cwd `start`, `run` and `cards answer` refuse when it sits in a Captain mission folder. Default: `process.cwd()`. */
  cwd?: string;
}

/**
 * The CLI's caller guard, the one Pi's controls use: `start` and `run` (with or without `--unit`) refuse a
 * cwd at or under a `.herdr-spawn-fence`, a Captain worker's own shell, before they touch the store or
 * systemd. The unit runs from its release folder, outside the repo, so it passes. A worker that `cd`s out
 * of its worktree passes too: it runs as the same user (4.5b's documented limit).
 */
function fenced(deps: CliDeps, err: (l: string) => void): boolean {
  try {
    refuseMissionFolder(deps.cwd ?? process.cwd());
    return false;
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return true;
  }
}

/** Like `judgeFor`: a caller that brings its own worker host brings its own notifier, or none (tests never notify). */
export function notifierFor(deps: Pick<CliDeps, "host" | "notify">): Notifier | undefined {
  return deps.host ? deps.notify : (deps.notify ?? commandNotifier());
}

/**
 * The judge `run` hands to `runMission`: `PiFabricJudgeHost` with the default worker host. A caller that
 * brings its own worker host brings its own judge, or none, so its failures escalate.
 */
export function judgeFor(deps: Pick<CliDeps, "host" | "judge">): JudgeHost | undefined {
  return deps.host ? deps.judge : (deps.judge ?? new PiFabricJudgeHost());
}

interface RunArgs {
  repo: string;
  /** The one mission a foreground run drives; absent under `--unit`, which drives every mission of the repo. */
  slug?: string;
  intervalMs: number;
  /** `--env-file <path>`: the file the unit loads, which start wrote into `ExecStart`. */
  envFile?: string;
  /** `--unit <name>`: the unit runs this with no slug; `run` drives the repo and disables the unit once nothing is unfinished. */
  unit?: string;
}

const RUN_FLAGS = ["--env-file", "--unit", "--interval"];

/**
 * `run [--env-file <path>] [--interval <seconds>] <repo> <slug>` (`--interval` may also follow the slug),
 * or `run --unit <name> [--env-file <path>] [--interval <seconds>] <repo>` with no slug. Flags go in any
 * order before the repo. Null on a usage error.
 */
function parseRun(args: readonly string[]): RunArgs | null {
  const flags = new Map<string, string>();
  let i = 0;
  for (; args[i]?.startsWith("--"); i += 2) {
    const [name, value] = [args[i] as string, args[i + 1]];
    if (!RUN_FLAGS.includes(name) || !value || flags.has(name)) return null;
    flags.set(name, value);
  }
  const unit = flags.get("--unit");
  const [repo, ...words] = args.slice(i);
  const slug = unit === undefined ? words.shift() : undefined;
  if (words.length === 2 && words[0] === "--interval" && !flags.has("--interval"))
    flags.set("--interval", words[1] as string);
  else if (words.length > 0) return null;
  const seconds = Number(flags.get("--interval") ?? 5);
  if (!repo || !(seconds > 0) || (unit === undefined ? !slug : !UNIT_NAME.test(unit))) return null;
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

/**
 * Takes the repo's driver lock before the first step (ADR 0001: one driver per repo). A foreground run
 * finds it held: prints `another Captain is driving this repo (pid N)` and gets null, before the store is
 * opened. The unit waits for it instead, printing one line per holder, so it takes over when a foreground
 * run ends and never exits into its start limit.
 */
async function lockRepo(
  root: string,
  args: RunArgs,
  deps: CliDeps,
  out: (l: string) => void,
  err: (l: string) => void,
): Promise<DriverLock | null> {
  const role = { unit: args.unit !== undefined, slug: args.slug ?? null };
  if (!role.unit) {
    const r = takeDriverLock(root, role);
    if (r.ok) return r.lock;
    err(drivenBy(r.holder));
    return null;
  }
  let waited = false;
  const lock = await waitForDriverLock(root, role, {
    intervalMs: args.intervalMs,
    wait: deps.wait,
    onWait: (h) => {
      waited = true;
      out(`waiting for the Captain driving this repo (pid ${h?.pid ?? "unknown"})`);
    },
  });
  try {
    if (waited) out("the other Captain ended; driving this repo now");
  } catch (e) {
    // Re-check 2 MF1: main only releases a lock this returned, so let go of it before throwing.
    lock.release();
    throw e;
  }
  return lock;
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
  if (fenced(deps, err)) return 1;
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
  const parts = [`step ${step}`, effect.kind, ("sliceId" in effect ? effect.sliceId : undefined) ?? "-"];
  if (effect.kind === "applyAnswer") parts.push(effect.cardId, effect.option);
  if (effect.kind === "notify") parts.push(effect.cardId);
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
 * `run <repo> <slug>`: steps that one mission in the foreground until it has nothing left to do.
 * `run --unit <name> <repo>` (the unit): drives every mission of the repo, then disables the unit once
 * none is unfinished (`driveRepo`). Returns `RUN_EXIT`: 0 when every slice is done (merged, or split
 * with every part merged), 1 when any slice ends blocked or unmerged, or the mission has no slices, 2 on
 * a usage or run error, 3 when the mission ends paused (4.3 caps) with slices unmerged; under the unit,
 * 1 if any mission is blocked, else 3 if any is paused, else 0. The unit restarts on 2 and on signals,
 * not on 1 or 3: a restart would only find the same blocked slice or paused mission.
 * A foreground run (outside the unit) is blocked too, with `RUN_EXIT.blocked`, by an env file that sets
 * PATH or can't be read, even though only the unit loads that file, and by another driver of the repo
 * (`lockRepo`), without opening the store. The unit waits for that driver instead.
 */
export async function main(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const err = deps.err ?? ((line: string) => console.error(line));
  const cmd = argv[0];
  if (cmd === "start") return start(argv.slice(1), deps, out, err);
  if (cmd === "cards") {
    const wake = deps.serviceWake ?? systemdWake({ run: deps.start?.run, paths: deps.start?.paths });
    return cardsCommand(argv.slice(1), { out, err, wake, cwd: deps.cwd });
  }
  const args = cmd === "run" ? parseRun(argv.slice(1)) : null;
  if (!args) {
    err(USAGE);
    return RUN_EXIT.error;
  }
  if (fenced(deps, err) || envFileRefused(args, deps, err)) return RUN_EXIT.blocked;
  const root = path.resolve(args.repo);
  if (!fs.existsSync(path.join(root, ".pi", "captains", "captain.sqlite"))) {
    err(`No Captain store in ${root}`);
    return RUN_EXIT.error;
  }
  let store: CaptainStore | undefined;
  let wake: Wake | undefined;
  let ownPool: SlotPool | undefined;
  let lock: DriverLock | null = null;
  const what = args.slug ?? root;
  const unhook = closeOnSignal(() => {
    wake?.close();
    store?.close();
    ownPool?.close();
    lock?.release();
  });
  try {
    lock = await lockRepo(root, args, deps, out, err);
    if (!lock) return RUN_EXIT.blocked;
    store = new CaptainStore(root);
    // N4: this process holds the driver lock, so no verify of another driver is using a proof-base checkout.
    sweepAtBoot(store, root, out, err);
    const labels: Record<string, string> =
      args.slug === undefined ? { repo: repoLabel(root) } : { mission: args.slug };
    wake = deps.wake ?? (deps.host ? undefined : new HcEventWake({ labels }));
    // Like the judge: a caller that brings its own host brings its own pool, or none.
    if (!deps.host && !deps.slots) ownPool = new SlotPool({ path: defaultSlotsPath() });
    const options = runOptions(args, deps, out, err, wake, deps.slots ?? ownPool);
    if (args.unit !== undefined)
      return await driveRepo(store, { ...options, unit: args.unit, run: deps.run ?? runCommand, out, err });
    const slug = args.slug as string;
    if (!store.getMission(slug)) {
      err(`No mission ${slug} in ${root}`);
      return RUN_EXIT.error;
    }
    store.meter.markManual(slug, { pid: process.pid, at: Date.now() });
    await runMission(store, slug, options);
    stillYours(store, root, slug, out);
    return missionExit(store, slug, out);
  } catch (e) {
    err(`run ${what} failed: ${e instanceof Error ? e.message : String(e)}`);
    // N4: a run ended by an error leaves its mission yours too; a store that can't be read says nothing more.
    if (store && args.unit === undefined && args.slug !== undefined) {
      try {
        stillYours(store, root, args.slug, out);
      } catch {}
    }
    return RUN_EXIT.error;
  } finally {
    unhook();
    wake?.close();
    store?.close();
    ownPool?.close();
    lock?.release();
  }
}

/**
 * Q50: a mission you run by hand that the service doesn't drive yet stays yours (`mission.manual`, which
 * `run` writes before its first step) until `start`. One the service drives (started, or a 4.5a one with
 * worker records) gets no mark, and the service takes it back when this run ends. When the run ends with the
 * mission still yours and unfinished, this says so on stdout, just before where the mission stands, or after
 * the error that ended the run.
 */
function stillYours(store: CaptainStore, root: string, slug: string, out: (l: string) => void): void {
  if (serviceDrive(store, slug) === "manual")
    out(
      `${slug} is run by hand, so it stays yours: the service drives it only after pi-fabric-captain start ${root} ${slug}`,
    );
}

/** The step loop's options for `run`; under the unit each effect line names its mission. */
function runOptions(
  args: RunArgs,
  deps: CliDeps,
  out: (l: string) => void,
  err: (l: string) => void,
  wake: Wake | undefined,
  slots: SlotPool | undefined,
): MissionRunOptions {
  return {
    host: deps.host ?? new HcWorkerHost({ client: new CliHerdrClient() }),
    judge: judgeFor(deps),
    intervalMs: args.intervalMs,
    wait: deps.wait,
    wake,
    tokenSources: deps.tokenSources,
    notify: notifierFor(deps),
    slots,
    onStep: (r, slug) => {
      const tag = args.unit === undefined ? "" : `${slug} `;
      for (const e of r.tokenErrors) out(`${tag}step ${r.step} tokens - ${e.source} refused: ${e.error}`);
      for (const id of r.leasesLost)
        out(`${tag}step ${r.step} slots - lease lost for worker ${id}: stopping it`);
      for (const m of r.merges) {
        const at = `${tag}step ${r.step}`;
        if (m.outcome === "left")
          err(`${at} MERGE LEFT - slice ${m.sliceId}'s unrecorded merge stays: ${m.reason}`);
        else if (m.outcome === "skipped")
          err(`${at} merge - kept slice ${m.sliceId}'s merge in flight, not undone: ${m.reason}`);
        else if (m.outcome === "undone") out(`${at} merge - undid slice ${m.sliceId}'s unrecorded merge`);
      }
      for (const a of r.applied) out(`${tag}${formatEffect(r.step, a)}`);
    },
  };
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

/**
 * Exits with `run`'s code. If node runs out of work while `run` is still pending (an await nothing can
 * settle), it would exit 0, `RUN_EXIT.merged`, and the unit would not restart: `beforeExit` makes that
 * `RUN_EXIT.error` instead.
 */
export function exitWhenSettled(run: Promise<number>, proc: NodeJS.Process = process): void {
  let settled = false;
  proc.on("beforeExit", () => {
    if (settled) return;
    console.error("pi-fabric-captain: run ended with work still pending; exiting as an error");
    proc.exitCode = RUN_EXIT.error;
  });
  void run.then((code) => {
    settled = true;
    proc.exitCode = code;
  });
}

const entry = process.argv[1];
if (entry && fs.realpathSync(entry) === fileURLToPath(import.meta.url)) {
  installCrashExit();
  exitWhenSettled(main(process.argv.slice(2)));
}
