import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sweepProofBases } from "../proof-base.js";
import { CaptainStore } from "../store.js";
import type { MissionRecord, SliceRecord } from "../types.js";
import { type DriverHolder, type DriverLock, driverHolder, lagging, takeDriverLock } from "./driver-lock.js";
import { type CommandRunner, firstLine } from "./exec.js";
import { realish } from "./paths.js";
import {
  checkDrivePaths,
  checkEnvFile,
  checkGit,
  checkNode,
  checkPlan,
  checkPlatform,
  checkUnitCode,
  gdpWiredNeed,
} from "./preflight.js";
import {
  checkProofsAtStart,
  type ProofCheckDeps,
  type ProofScope,
  pinProofTools,
  proofScope,
} from "./proof-preflight.js";
import { BuildRefusal, planRelease, type Release, writeRelease } from "./release.js";
import { mayRun, type RollbackScope, rollback, writeUnitFile } from "./start-rollback.js";
import {
  fixedPath,
  gdpWiredTool,
  notifyPins,
  PROOF_TOOLS,
  probeTools,
  REQUIRED_TOOLS,
  repoGdpWired,
  repoHasProofBend,
  resolveTools,
  toolHomeDirs,
} from "./tools.js";
import type { Refusal, ServicePaths, ToolPin, UnitEnv } from "./types.js";
import { renderUnit, unitName, unitSlug, verifyUnit } from "./unit.js";
import { applyRecovery, type PlannedMove, planRecovery, type Recovery } from "./worktree-recovery.js";

export interface StartDeps {
  paths: ServicePaths;
  run: CommandRunner;
  platform: NodeJS.Platform;
  /** The `PATH` tools are pinned from: the caller's. */
  searchPath: string;
  /** Where `~/.bend/bin` and `~/.elan/bin` are looked for. Default: `os.homedir()`. */
  home?: string;
  /** The pi-fabric-captain checkout or install whose `dist/` becomes the release. */
  packageRoot: string;
  /** `--yes`: install a new or changed unit without asking. */
  yes: boolean;
  /** How `yes` is spelled in a not-confirmed refusal. Default: `--yes` (the CLI). */
  yesName?: string;
  /** Asks on a terminal; absent when the shell is non-interactive. */
  confirm?: (question: string) => Promise<boolean>;
  out: (line: string) => void;
  err: (line: string) => void;
  now: () => number;
  /** How long `driverHolder` waits for a lagging `driver.json`. Default 500 ms; Pi passes `PI_SETTLE_MS`. */
  driverSettleMs?: number;
  /** Limits of the proof pre-flight's checks (4.6b). Default 4.6's. */
  proofOptions?: ProofCheckDeps["options"];
}

/** 0 started, 1 refused or not confirmed, 2 usage or run error. */
export interface StartResult {
  code: 0 | 1 | 2;
  refusals: Refusal[];
  recovered: Recovery[];
  unitPath?: string;
  /**
   * Set when start had to roll back an active unit: `running` once the old unit started again, else
   * what `systemctl --user is-active` said at the end (`unknown` when that could not run).
   */
  unitState?: "running" | "stopped" | "unknown";
}

interface Ready {
  pins: ToolPin[];
  release: Release;
  env: UnitEnv;
  moves: PlannedMove[];
  /** What start's proof pre-flight checks; null when the repo has no `PROOF.bend` and no law (4.6b). */
  proof: ProofScope | null;
}

/** The mission rules: still open, made in this very repo, plan and drive paths sound, on Linux. */
function checkMission(
  root: string,
  mission: MissionRecord,
  slices: SliceRecord[],
  platform: NodeJS.Platform,
) {
  const out: Refusal[] = [];
  if (mission.status === "completed" || mission.status === "aborted")
    out.push({ rule: "mission-finished", reason: `mission ${mission.slug} is ${mission.status}` });
  if (realish(mission.repoRoot) !== root)
    out.push({
      rule: "repo-mismatch",
      reason: `mission ${mission.slug} was made in ${mission.repoRoot}, not ${root}; start it from there`,
    });
  return [
    ...out,
    ...checkPlatform(platform),
    ...checkPlan(mission, slices),
    ...checkDrivePaths(mission, slices),
  ];
}

/** Pins tools; refuses missing ones and any code inside the repo before anything runs. */
function pinTools(root: string, names: readonly string[], deps: StartDeps, extra: ToolPin[] = []) {
  const { pins, missing } = resolveTools(names, deps.searchPath, toolHomeDirs(deps.home ?? os.homedir()));
  const refusals: Refusal[] = [
    ...missing.map((name) => ({ rule: "tool-missing" as const, reason: `${name} is not on PATH` })),
    ...checkUnitCode(root, [
      { label: "releases folder", path: deps.paths.releasesRoot },
      ...[...extra, ...pins].map((p) => ({ label: p.name, path: p.path })),
    ]),
  ];
  return { pins: [...extra, ...pins], refusals };
}

/** Every read-only rule. Writes nothing; from inside the repo runs only the repo's own gdp-wired `--version` probe. */
function preflight(root: string, mission: MissionRecord, slices: SliceRecord[], deps: StartDeps) {
  const refusals = checkMission(root, mission, slices, deps.platform);
  if (deps.platform !== "linux") return { refusals };
  refusals.push(...checkEnvFile(deps.paths.envFile));
  let tools = pinTools(root, REQUIRED_TOOLS, deps);
  if (tools.refusals.length > 0) return { refusals: [...refusals, ...tools.refusals] };
  const git = tools.pins.find((p) => p.name === "git")?.path as string;
  if (repoHasProofBend(root, deps.run, git)) {
    tools = pinTools(root, PROOF_TOOLS, deps, tools.pins);
    if (tools.refusals.length > 0) return { refusals: [...refusals, ...tools.refusals] };
  }
  const gdpNeed = gdpWiredNeed(root, deps.run, git);
  // gdp-wired resolves as verify resolves it; the repo's own copy is the one in-repo path the unit may run,
  // and stays off the unit's PATH (verify finds it by path).
  const own = repoGdpWired(root);
  if (gdpNeed) {
    const found = gdpWiredTool(root, deps.searchPath);
    if (!found) {
      const reason = `gdp-wired is not in ${path.dirname(own)} or on PATH, but ${gdpNeed}, so verify runs gdp-wired check`;
      return { refusals: [...refusals, { rule: "tool-missing" as const, reason }] };
    }
    const pin = { name: "gdp-wired", path: found };
    const inRepo = found === own ? [] : checkUnitCode(root, [{ label: pin.name, path: found }]);
    if (inRepo.length > 0) return { refusals: [...refusals, ...inRepo] };
    tools = { pins: [...tools.pins, pin], refusals: [] };
  }
  // Q49 B: every tool the proof checks at the base need joins the unit's pins (4.6b).
  const proof = pinProofTools(root, proofScope(root, mission, deps.run, git), deps, tools.pins);
  if (proof.refusals.length > 0) return { refusals: [...refusals, ...proof.refusals] };
  tools = { pins: proof.pins, refusals: [] };
  let release: Release;
  try {
    release = planRelease(deps.packageRoot, deps.paths.releasesRoot, deps.run, git);
  } catch (e) {
    // A stale or missing build stamp, or a symlink in dist/, is the user's to fix: refuse, don't fail.
    if (!(e instanceof BuildRefusal)) throw e;
    return { refusals: [...refusals, { rule: "bad-build" as const, reason: e.message }] };
  }
  // Notify tools join the PATH (after the pinned tools) so a card's notification resolves in the unit; a
  // copy inside the repo is left out rather than refused, since the notifier falls back without it.
  const notify = notifyPins(deps.searchPath).filter(
    (p) => checkUnitCode(root, [{ label: p.name, path: p.path }]).length === 0,
  );
  const env: UnitEnv = {
    workingDirectory: release.dir,
    envFile: deps.paths.envFile,
    pathEnv: fixedPath([...tools.pins.filter((p) => p.path !== own), ...notify]),
  };
  // The release folder may not exist yet, so probes run from an empty temp folder outside the repo.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "captain-probe-"));
  try {
    const probe = probeTools(tools.pins, { ...env, workingDirectory: cwd }, deps.run);
    refusals.push(...probe.refusals);
    const gitVersion = probe.versions.get("git");
    if (gitVersion !== undefined) refusals.push(...checkGit(gitVersion));
    const nodeVersion = probe.versions.get("node");
    if (nodeVersion !== undefined)
      refusals.push(...checkNode(nodeVersion, path.join(deps.packageRoot, "package.json")));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  const plan = planRecovery(mission, slices, deps.run, git);
  refusals.push(...plan.refusals);
  const ready: Ready = { pins: tools.pins, release, env, moves: plan.moves, proof: proof.scope };
  return { refusals, ready };
}

/** Q49 B (4.6b): the proof checks once at the base, with the unit's PATH, before anything is written. */
function checkProofsAtBase(root: string, ready: Ready, deps: StartDeps): Promise<Refusal[]> {
  const git = ready.pins.find((p) => p.name === "git")?.path as string;
  return checkProofsAtStart(root, ready.proof, {
    run: deps.run,
    git,
    pathEnv: ready.env.pathEnv,
    envFile: deps.paths.envFile,
    out: deps.out,
    options: deps.proofOptions,
  });
}

function warnEnvFile(envFile: string, err: (line: string) => void): void {
  if (!fs.existsSync(envFile)) return;
  const mode = fs.statSync(envFile).mode & 0o777;
  if ((mode & 0o077) !== 0)
    err(`warning: ${envFile} is mode ${mode.toString(8)}, readable beyond you; run chmod 600 on it`);
}

/** One start's state, passed through its phases; `undo` and `recovered` grow as it goes. */
interface StartRun extends RollbackScope {
  slug: string;
  deps: StartDeps;
  /** `mission.started` was written for `slug` by this start; a later failure does not take it back. */
  marked: boolean;
  /** The unit start installs or starts, once planned. */
  unit?: string;
  /** The repo's real path, where its driver lock lives. */
  root: string;
  /** Who held the repo's driver lock just before the worktree moves and systemctl; null when nobody did. */
  driver: DriverHolder | null;
  /** The driver lock start holds itself while it moves half-made worktrees (re-check N3); released before systemctl. */
  lock: DriverLock | null;
}

/** The rendered unit and what is installed at its path now. */
interface UnitPlan {
  ready: Ready;
  git: string;
  name: string;
  text: string;
  unitPath: string;
  current: string | null;
  changed: boolean;
}

function fail(run: StartRun, line: string): StartResult {
  run.deps.err(line);
  return { code: 2, refusals: [], recovered: [] };
}

function refuse(run: StartRun, refusals: Refusal[], recovered: Recovery[] = []): StartResult {
  run.deps.err(`start ${run.slug} refused:`);
  for (const r of refusals) run.deps.err(`  ${r.rule}: ${r.reason}`);
  return { code: 1, refusals, recovered };
}

/** The unit may run: active, or exit 3 while still changing state (auto-restart). */
const isActive = (run: StartRun, name: string) => mayRun(run.systemctl("is-active", name));

/** Renders and verifies the unit, then reads what is installed at its path. */
function planUnit(run: StartRun, root: string, ready: Ready): UnitPlan | StartResult {
  const { deps } = run;
  const node = ready.pins.find((p) => p.name === "node")?.path as string;
  const git = ready.pins.find((p) => p.name === "git")?.path as string;
  const name = unitName(root, deps.run);
  const text = renderUnit({
    repoRoot: root,
    node,
    releaseDir: ready.release.dir,
    env: ready.env,
    unit: name,
  });
  const invalid = verifyUnit(name, text, deps.run);
  if (invalid) return refuse(run, [{ rule: "unit-invalid", reason: invalid }]);
  warnEnvFile(deps.paths.envFile, deps.err);

  const unitPath = path.join(deps.paths.unitDir, name);
  const current = fs.existsSync(unitPath) ? fs.readFileSync(unitPath, "utf8") : null;
  return { ready, git, name, text, unitPath, current, changed: current !== text };
}

/** How the unit may run, for the "left alone" line, or null when it is stopped. */
function runsHow(run: StartRun, name: string): string | null {
  const r = run.systemctl("is-active", name);
  if (!mayRun(r)) return null;
  return r.status === 0 ? "is running" : `may run (systemd says ${r.stdout.trim()})`;
}

/** Shows the new or changed unit and the worktrees start will move; `left` says how a unit left running runs. */
function announce(run: StartRun, u: UnitPlan, left: string | null): void {
  if (u.changed) {
    run.deps.out(`${u.current === null ? "New" : "Changed"} unit ${u.unitPath}:`);
    run.deps.out(u.text);
  }
  if (left !== null)
    run.deps.out(`${u.name} ${left}, so half-made worktrees were left alone; stop it and start again`);
  else
    for (const m of u.ready.moves)
      run.deps.out(`will move half-made slice ${m.sliceId} worktree aside (${m.detail})`);
}

/** Ask before anything changes: a new or changed unit, or a worktree to move, even under an unchanged unit. */
async function confirmChanges(run: StartRun, u: UnitPlan, leaveMoves: boolean): Promise<StartResult | null> {
  const { deps } = run;
  if (!u.changed && (u.ready.moves.length === 0 || leaveMoves)) return null;
  const question = u.changed
    ? `Install and start ${u.name}?`
    : `Move those worktrees aside and start ${u.name}?`;
  const ok = deps.yes || (deps.confirm ? await deps.confirm(`${question} [y/N] `) : false);
  if (ok) return null;
  const what = u.changed ? "install this unit" : "move half-made worktrees";
  const reason = deps.confirm
    ? "you did not confirm; nothing was changed"
    : `a non-interactive start needs ${deps.yesName ?? "--yes"} to ${what}`;
  return refuse(run, [{ rule: "not-confirmed", reason }]);
}

/** Moves half-made worktrees aside; under a changed, active unit it stops the driver first and re-plans. */
function moveHalfMade(
  run: StartRun,
  mission: MissionRecord,
  store: CaptainStore,
  u: UnitPlan,
  leaveMoves: boolean,
): StartResult | null {
  const { moves } = u.ready;
  if (moves.length === 0 || leaveMoves) {
    holderNow(run);
    return null;
  }
  let todo = moves;
  // An active unit holding the lock is stopped below when its unit changed; any other driver owns them.
  if (!takeForMoves(run) && !(run.driver?.unit && u.changed && isActive(run, u.name)))
    return leftToDriver(run, run.driver);
  if (u.changed && isActive(run, u.name)) {
    // The unit restarts anyway, so stop the driver first, then move only what is still half-made.
    const stop = run.systemctl("stop", u.name);
    if (stop.status !== 0) return fail(run, `systemctl --user stop ${u.name} failed: ${firstLine(stop)}`);
    run.undo = {
      name: u.name,
      unitPath: u.unitPath,
      current: u.current,
      wrote: false,
      stopped: true,
      loaded: false,
    };
    // A manual run may have taken the lock the moment the unit let go of it.
    if (!run.lock && !takeForMoves(run)) return leftToDriver(run, run.driver);
    const again = planRecovery(mission, store.listSlices(run.slug), run.deps.run, u.git).moves;
    todo = again.filter((m) => moves.some((p) => p.sliceId === m.sliceId && p.dir === m.dir));
  }
  const done = applyRecovery(mission, todo, run.deps.run, run.deps.now(), u.git);
  run.recovered = done.recovered;
  for (const r of run.recovered)
    run.deps.out(`recovered slice ${r.sliceId} worktree (${r.detail}): moved to ${r.movedTo}`);
  if (done.refusals.length === 0) return null;
  if (run.undo) return rollback(run, `start ${run.slug} failed after stopping ${u.name}:`, done.refusals);
  return refuse(run, done.refusals, run.recovered);
}

/** Who holds the driver lock now (review N4: checked again after the prompt, right before moves). */
function holderNow(run: StartRun): DriverHolder | null {
  run.driver = driverHolder(run.root, { settleMs: run.deps.driverSettleMs });
  return run.driver;
}

/**
 * Review N3: start takes the driver lock itself for the worktree moves, so no driver can start between its
 * holder check and the last move (a manual run then is refused with start's pid). Refused, `run.driver` says
 * who holds it. `startIn` releases it before systemctl.
 */
function takeForMoves(run: StartRun): boolean {
  const r = takeDriverLock(run.root, { unit: false, slug: run.slug }, { settleMs: run.deps.driverSettleMs });
  run.lock = r.ok ? r.lock : null;
  run.driver = r.ok ? null : r.holder;
  return r.ok;
}

/**
 * N4: in the same locked section as the moves, removes the `<drive>/proof-base/` checkouts a crashed or killed
 * driver left. Start takes the lock for it when the moves did not; while another process holds it, that
 * driver owns them, so start leaves them alone.
 */
function sweepStaleProofBase(run: StartRun, mission: MissionRecord, git: string): void {
  if (!run.lock && !takeForMoves(run)) return;
  const r = sweepProofBases(run.root, [mission.driveDir], git);
  for (const dir of r.removed)
    run.deps.out(`removed ${dir}, a proof check's checkout a stopped Captain left`);
  for (const line of r.failed) run.deps.err(`warning: ${line}`);
}

/** The driver holding the lock owns the slice worktrees: start moves none of them, and says so. */
function leftToDriver(run: StartRun, d: DriverHolder | null): null {
  // A lagging driver.json may be the unit or a manual run (re-check N4).
  const who = !d || lagging(d) ? "" : d.unit ? "the service, " : "a manual run, ";
  run.deps.out(
    `another Captain (${who}pid ${d?.pid ?? "unknown"}) is driving this repo, so half-made worktrees were left alone; the driver that holds the lock owns them`,
  );
  return null;
}

/** Runs the systemctl steps in order; returns the first real failure's line, else null. */
function runSteps(run: StartRun, name: string, changed: boolean): string | null {
  // reset-failed first: a user who runs start asked for a start, and a tripped start limit refuses one.
  const steps = [
    ["daemon-reload"],
    ["enable", name],
    ["reset-failed", name],
    [changed ? "restart" : "start", name],
  ];
  for (const args of steps) {
    if (run.undo && args[0] === "restart") run.undo.stopped = true;
    const r = run.systemctl(...args);
    if (run.undo && args[0] === "daemon-reload" && r.status === 0) run.undo.loaded = true;
    if (r.status === 0 || args[0] === "reset-failed") continue;
    return `systemctl --user ${args.join(" ")} failed: ${firstLine(r)}`;
  }
  return null;
}

/** Writes the unit file and starts or restarts the unit; a failure once `undo` is set rolls back. */
function activate(run: StartRun, u: UnitPlan): StartResult {
  const { name, changed } = u;
  // The common upgrade: restart stops the old driver, so its old unit file must come back on any failure.
  if (changed && u.current !== null && u.ready.moves.length === 0 && isActive(run, name))
    run.undo = {
      name,
      unitPath: u.unitPath,
      current: u.current,
      wrote: false,
      stopped: false,
      loaded: false,
    };
  if (changed) {
    writeUnitFile(u.unitPath, u.text);
    if (run.undo) run.undo.wrote = true;
  }
  const failed = runSteps(run, name, changed);
  if (failed !== null) return run.undo ? rollback(run, failed) : fail(run, failed);
  // An active, unchanged unit keeps running: its next pass picks the mission up (start is a systemd no-op).
  run.deps.out(
    `started ${name} for mission ${run.slug} from release ${u.ready.release.id}; it drives every started mission of the repo`,
  );
  // Q48: beside a manual run the unit just started waits for the driver lock, then drives.
  const d = run.driver;
  if (d && !d.unit) {
    const who = lagging(d) ? "another Captain" : "the manual run";
    run.deps.out(`the service will start driving ${run.slug} when ${who} (pid ${d.pid}) ends.`);
  }
  return { code: 0, refusals: [], recovered: run.recovered, unitPath: u.unitPath };
}

/**
 * A 4.5a unit named its one mission in `ExecStart` and wrote no `mission.started`. The rewrite drops that slug,
 * and a mission its unit started has no worker until its first pass starts one, so mark it started here, or the
 * new unit would never drive it (re-check MF1). One you ran by hand since stays yours until its own start (Q50, N3).
 */
function keepOldSlug(run: StartRun, store: CaptainStore, u: UnitPlan, info: StartInfo): void {
  const old = u.current === null ? null : unitSlug(u.current);
  if (old === null || old === run.slug || !store.getMission(old)) return;
  if (store.meter.startedMissions().has(old)) return;
  if (store.meter.manualMissions().has(old)) {
    run.deps.out(
      `${u.name} was driving mission ${old}, but you ran it by hand, so it stays yours: run start ${old} to have the service drive it`,
    );
    return;
  }
  store.meter.markStarted(old, info);
  run.deps.out(`${u.name} was driving mission ${old}; the new unit drives it on`);
}

type StartInfo = Parameters<CaptainStore["meter"]["markStarted"]>[1];

/** The phases after the store is open, in order; each returns a result to stop the start. */
async function startIn(run: StartRun, root: string, store: CaptainStore): Promise<StartResult> {
  const { slug, deps } = run;
  const mission = store.getMission(slug);
  if (!mission) return fail(run, `No mission ${slug} in ${root}`);
  const { refusals, ready } = preflight(root, mission, store.listSlices(slug), deps);
  if (refusals.length > 0 || !ready) return refuse(run, refusals);
  const proofs = await checkProofsAtBase(root, ready, deps);
  if (proofs.length > 0) return refuse(run, proofs);
  const u = planUnit(run, root, ready);
  if ("code" in u) return u;
  // An active, unchanged unit is not stopped, so its half-made worktrees stay: nothing to ask about.
  const left = ready.moves.length > 0 && !u.changed ? runsHow(run, u.name) : null;
  const leaveMoves = left !== null;
  announce(run, u, left);
  const declined = await confirmChanges(run, u, leaveMoves);
  if (declined) return declined;
  writeRelease(ready.release);
  // After the prompt, right before any move or systemctl (review N4): a manual run may have started meanwhile.
  // With moves to make, start holds the driver lock through them and lets go before systemctl (re-check N3).
  let stuck: StartResult | null;
  try {
    stuck = moveHalfMade(run, mission, store, u, leaveMoves);
    if (!stuck) sweepStaleProofBase(run, mission, u.git);
  } finally {
    run.lock?.release();
    run.lock = null;
  }
  if (stuck) return stuck;
  // Before systemctl: an active unit's next pass, or the unit this start launches, must already see it.
  const info = { release: ready.release.id, unit: u.name, at: deps.now() };
  keepOldSlug(run, store, u, info);
  store.meter.markStarted(slug, info);
  run.marked = true;
  run.unit = u.name;
  return activate(run, u);
}

/**
 * `start <repo> <slug>`: pre-flight, unit generation, confirmation, then release snapshot, worktree
 * recovery, install and start. A refused or declined start changes nothing. Once start has stopped an
 * active unit, any later failure starts the old unit again and says whether it runs (exit 2).
 */
export async function startMission(repo: string, slug: string, deps: StartDeps): Promise<StartResult> {
  const given = path.resolve(repo);
  const run: StartRun = {
    slug,
    deps,
    err: (line) => deps.err(line),
    systemctl: (...args) => deps.run("systemctl", ["--user", ...args]),
    undo: null,
    recovered: [],
    marked: false,
    root: "",
    driver: null,
    lock: null,
  };
  if (!fs.existsSync(path.join(given, ".pi", "captains", "captain.sqlite")))
    return fail(run, `No Captain store in ${given}`);
  const root = fs.realpathSync(given);
  run.root = root;
  const store = new CaptainStore(root);
  let result: StartResult;
  try {
    result = await startIn(run, root, store);
  } catch (e) {
    const line = `start ${slug} failed: ${e instanceof Error ? e.message : String(e)}`;
    result = run.undo ? rollback(run, line) : fail(run, line);
  } finally {
    store.close();
  }
  if (result.code !== 0 && run.marked) stillMarked(run);
  return result;
}

/**
 * The mark is written before systemctl, so a unit this start launches can't miss it, and a failure after it
 * keeps it (re-check N1): say so, and how to stop the unit driving the mission.
 */
function stillMarked(run: StartRun): void {
  run.deps.err(
    `mission ${run.slug} is still marked started: ${run.unit ?? "the repo's unit"} drives it the next time it runs (now, if it is running). To stop that, pause it: captain.pause or /captain pause ${run.slug} in Pi.`,
  );
}
