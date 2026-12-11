import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CaptainStore } from "../store.js";
import type { MissionRecord, SliceRecord } from "../types.js";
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
} from "./preflight.js";
import { BuildRefusal, planRelease, type Release, writeRelease } from "./release.js";
import {
  fixedPath,
  PROOF_TOOLS,
  probeTools,
  REQUIRED_TOOLS,
  repoHasProofBend,
  resolveTools,
  toolHomeDirs,
} from "./tools.js";
import type { Refusal, ServicePaths, ToolPin, UnitEnv } from "./types.js";
import { renderUnit, unitName, unitSlug, verifyUnit } from "./unit.js";
import { applyRecovery, type PlannedMove, planRecovery, type Recovery } from "./worktree-recovery.js";

/** What `systemctl is-active` prints, with exit 3, for a unit that is still changing state (auto-restart prints "activating"). */
const BUSY_STATES: readonly string[] = ["activating", "deactivating", "reloading", "refreshing"];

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
  /** Asks on a terminal; absent when the shell is non-interactive. */
  confirm?: (question: string) => Promise<boolean>;
  out: (line: string) => void;
  err: (line: string) => void;
  now: () => number;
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

/** Every read-only rule. Writes nothing; runs nothing from inside the repo. */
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
  let release: Release;
  try {
    release = planRelease(deps.packageRoot, deps.paths.releasesRoot, deps.run, git);
  } catch (e) {
    // A stale or missing build stamp, or a symlink in dist/, is the user's to fix: refuse, don't fail.
    if (!(e instanceof BuildRefusal)) throw e;
    return { refusals: [...refusals, { rule: "bad-build" as const, reason: e.message }] };
  }
  const env: UnitEnv = {
    workingDirectory: release.dir,
    envFile: deps.paths.envFile,
    pathEnv: fixedPath(tools.pins),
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
  const ready: Ready = { pins: tools.pins, release, env, moves: plan.moves };
  return { refusals, ready };
}

/** Replaces the unit file itself, never what a symlink at its path points to. */
function writeUnitFile(unitPath: string, text: string): void {
  fs.mkdirSync(path.dirname(unitPath), { recursive: true });
  const tmp = `${unitPath}.tmp-${process.pid}`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
  fs.renameSync(tmp, unitPath);
}

function warnEnvFile(envFile: string, err: (line: string) => void): void {
  if (!fs.existsSync(envFile)) return;
  const mode = fs.statSync(envFile).mode & 0o777;
  if ((mode & 0o077) !== 0)
    err(`warning: ${envFile} is mode ${mode.toString(8)}, readable beyond you; run chmod 600 on it`);
}

/**
 * `start <repo> <slug>`: pre-flight, unit generation, confirmation, then release snapshot, worktree
 * recovery, install and start. A refused or declined start changes nothing. Once start has stopped an
 * active unit, any later failure starts the old unit again and says whether it runs (exit 2).
 */
export async function startMission(repo: string, slug: string, deps: StartDeps): Promise<StartResult> {
  const given = path.resolve(repo);
  const fail = (line: string): StartResult => {
    deps.err(line);
    return { code: 2, refusals: [], recovered: [] };
  };
  const refuse = (refusals: Refusal[], recovered: Recovery[] = []): StartResult => {
    deps.err(`start ${slug} refused:`);
    for (const r of refusals) deps.err(`  ${r.rule}: ${r.reason}`);
    return { code: 1, refusals, recovered };
  };
  const systemctl = (...args: string[]) => deps.run("systemctl", ["--user", ...args]);
  /** Set once start stops an active unit, or is about to restart it on a new unit file; a later failure must bring the old unit back. */
  let undo: {
    name: string;
    unitPath: string;
    current: string | null;
    wrote: boolean;
    /** start ran stop or restart on the unit. */
    stopped: boolean;
    /** A daemon-reload succeeded after the new unit file was written. */
    loaded: boolean;
  } | null = null;
  /** What systemd says the unit is now: 0 is active, 3 is not running unless it is still changing state, anything else is unknown. */
  const askState = (name: string): { state: "running" | "stopped" | "unknown"; note: string } => {
    const r = systemctl("is-active", name);
    if (r.status === 0) return { state: "running", note: "" };
    const said = r.stdout.trim();
    // A unit waiting out RestartSec exits 3 too, but prints "activating": systemd will start it again.
    if (r.status === 3 && BUSY_STATES.includes(said))
      return { state: "unknown", note: ` (systemd says ${said}, so it may run again)` };
    if (r.status === 3) return { state: "stopped", note: "" };
    return { state: "unknown", note: ` (systemctl --user is-active ${name} failed: ${firstLine(r)})` };
  };
  let recovered: Recovery[] = [];
  const rollback = (line: string, refusals: Refusal[] = []): StartResult => {
    const u = undo as NonNullable<typeof undo>;
    deps.err(line);
    for (const r of refusals) deps.err(`  ${r.rule}: ${r.reason}`);
    let why: string | null = null;
    let leftNew = false;
    let reloadFailed = false;
    if (u.wrote) {
      try {
        if (u.current === null) fs.rmSync(u.unitPath, { force: true });
        else writeUnitFile(u.unitPath, u.current);
        const reload = systemctl("daemon-reload");
        if (reload.status !== 0) {
          why = `systemctl --user daemon-reload failed: ${firstLine(reload)}`;
          reloadFailed = true;
        }
      } catch (e) {
        why = `could not put the old unit file back: ${e instanceof Error ? e.message : String(e)}`;
        leftNew = true;
      }
    }
    if (why === null) {
      systemctl("reset-failed", u.name);
      const again = systemctl("start", u.name);
      if (again.status !== 0) why = `systemctl --user start ${u.name} failed: ${firstLine(again)}`;
    }
    if (why === null) {
      deps.err(`${u.name} is ${u.stopped ? "running again" : "still running"} on its old unit`);
      return { code: 2, refusals, recovered, unitState: "running" };
    }
    const { state, note } = askState(u.name);
    const what = state === "unknown" ? "in an unknown state" : state;
    const how = u.stopped
      ? "start stopped it, then failed, and could not start it again"
      : "start failed and could not finish putting the old unit back";
    deps.err(`${u.name} is ${what}${note}: ${how} (${why})`);
    if (leftNew)
      deps.err(
        `the new unit file is still at ${u.unitPath}${
          u.loaded
            ? " and systemd has loaded it, so the next start or restart runs the new unit"
            : "; systemd loads it at the next daemon-reload"
        }`,
      );
    if (reloadFailed && u.loaded)
      deps.err(
        `the old unit file is back at ${u.unitPath}, but systemd still has the new unit loaded until a daemon-reload, so a restart before then runs the new unit`,
      );
    return { code: 2, refusals, recovered, unitState: state };
  };
  if (!fs.existsSync(path.join(given, ".pi", "captains", "captain.sqlite")))
    return fail(`No Captain store in ${given}`);
  const root = fs.realpathSync(given);
  const store = new CaptainStore(root);
  try {
    const mission = store.getMission(slug);
    if (!mission) return fail(`No mission ${slug} in ${root}`);
    const { refusals, ready } = preflight(root, mission, store.listSlices(slug), deps);
    if (refusals.length > 0 || !ready) return refuse(refusals);
    const { release, env, moves } = ready;

    const node = ready.pins.find((p) => p.name === "node")?.path as string;
    const git = ready.pins.find((p) => p.name === "git")?.path as string;
    const name = unitName(root, deps.run);
    const text = renderUnit({ repoRoot: root, slug, node, releaseDir: release.dir, env });
    const invalid = verifyUnit(name, text, deps.run);
    if (invalid) return refuse([{ rule: "unit-invalid", reason: invalid }]);
    warnEnvFile(deps.paths.envFile, deps.err);

    const unitPath = path.join(deps.paths.unitDir, name);
    const current = fs.existsSync(unitPath) ? fs.readFileSync(unitPath, "utf8") : null;
    const changed = current !== text;
    // ADR 0001: one unit drives a repo. Never swap the mission under a unit that is running or starting.
    const driving = current === null ? null : unitSlug(current);
    if (driving !== null && driving !== slug) {
      const r = systemctl("is-active", name);
      const said = r.stdout.trim();
      if (r.status !== 3 || BUSY_STATES.includes(said)) {
        const how = r.status === 0 ? said || "active" : said || `is-active: ${firstLine(r)}`;
        return refuse([
          {
            rule: "other-mission-running",
            reason: `mission ${driving} is driving ${root} through ${name} (${how}); one unit drives a repo, so stop it first with \`systemctl --user stop ${name}\`, then start ${slug}`,
          },
        ]);
      }
    }
    const isActive = () => systemctl("is-active", "--quiet", name).status === 0;
    // An active, unchanged unit is not stopped, so its half-made worktrees stay: nothing to ask about.
    const leaveMoves = moves.length > 0 && !changed && isActive();
    if (changed) {
      deps.out(`${current === null ? "New" : "Changed"} unit ${unitPath}:`);
      deps.out(text);
    }
    if (leaveMoves)
      deps.out(`${name} is running, so half-made worktrees were left alone; stop it and start again`);
    else
      for (const m of moves) deps.out(`will move half-made slice ${m.sliceId} worktree aside (${m.detail})`);
    // Ask before anything changes: a new or changed unit, or a worktree to move, even under an unchanged unit.
    if (changed || (moves.length > 0 && !leaveMoves)) {
      const question = changed
        ? `Install and start ${name}?`
        : `Move those worktrees aside and start ${name}?`;
      const ok = deps.yes || (deps.confirm ? await deps.confirm(`${question} [y/N] `) : false);
      if (!ok) {
        const what = changed ? "install this unit" : "move half-made worktrees";
        const reason = deps.confirm
          ? "you did not confirm; nothing was changed"
          : `a non-interactive start needs --yes to ${what}`;
        return refuse([{ rule: "not-confirmed", reason }]);
      }
    }

    writeRelease(release);
    if (moves.length > 0 && !leaveMoves) {
      let todo = moves;
      if (changed && isActive()) {
        // The unit restarts anyway, so stop the driver first, then move only what is still half-made.
        const stop = systemctl("stop", name);
        if (stop.status !== 0) return fail(`systemctl --user stop ${name} failed: ${firstLine(stop)}`);
        undo = { name, unitPath, current, wrote: false, stopped: true, loaded: false };
        const again = planRecovery(mission, store.listSlices(slug), deps.run, git).moves;
        todo = again.filter((m) => moves.some((p) => p.sliceId === m.sliceId && p.dir === m.dir));
      }
      const done = applyRecovery(mission, todo, deps.run, deps.now(), git);
      recovered = done.recovered;
      for (const r of recovered)
        deps.out(`recovered slice ${r.sliceId} worktree (${r.detail}): moved to ${r.movedTo}`);
      if (done.refusals.length > 0) {
        if (undo) return rollback(`start ${slug} failed after stopping ${name}:`, done.refusals);
        return refuse(done.refusals, recovered);
      }
    }
    // The common upgrade: restart stops the old driver, so its old unit file must come back on any failure.
    if (changed && current !== null && moves.length === 0 && isActive())
      undo = { name, unitPath, current, wrote: false, stopped: false, loaded: false };
    if (changed) {
      writeUnitFile(unitPath, text);
      if (undo) undo.wrote = true;
    }
    // reset-failed first: a user who runs start asked for a start, and a tripped start limit refuses one.
    const steps = [
      ["daemon-reload"],
      ["enable", name],
      ["reset-failed", name],
      [changed ? "restart" : "start", name],
    ];
    for (const args of steps) {
      if (undo && args[0] === "restart") undo.stopped = true;
      const r = systemctl(...args);
      if (undo && args[0] === "daemon-reload" && r.status === 0) undo.loaded = true;
      if (r.status === 0 || args[0] === "reset-failed") continue;
      const line = `systemctl --user ${args.join(" ")} failed: ${firstLine(r)}`;
      return undo ? rollback(line) : fail(line);
    }
    deps.out(`started ${name} for mission ${slug} from release ${release.id}`);
    return { code: 0, refusals: [], recovered, unitPath };
  } catch (e) {
    const line = `start ${slug} failed: ${e instanceof Error ? e.message : String(e)}`;
    return undo ? rollback(line) : fail(line);
  } finally {
    store.close();
  }
}
