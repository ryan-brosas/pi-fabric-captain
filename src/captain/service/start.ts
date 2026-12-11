import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CaptainStore } from "../store.js";
import type { MissionRecord, SliceRecord } from "../types.js";
import { type CommandRunner, firstLine } from "./exec.js";
import { realish } from "./paths.js";
import { checkDrivePaths, checkGit, checkPlan, checkPlatform, checkUnitCode } from "./preflight.js";
import { planRelease, type Release, writeRelease } from "./release.js";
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
import { renderUnit, unitName, verifyUnit } from "./unit.js";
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
  let tools = pinTools(root, REQUIRED_TOOLS, deps);
  if (tools.refusals.length > 0) return { refusals: [...refusals, ...tools.refusals] };
  const git = tools.pins.find((p) => p.name === "git")?.path as string;
  if (repoHasProofBend(root, deps.run, git)) {
    tools = pinTools(root, PROOF_TOOLS, deps, tools.pins);
    if (tools.refusals.length > 0) return { refusals: [...refusals, ...tools.refusals] };
  }
  const release = planRelease(deps.packageRoot, deps.paths.releasesRoot, deps.run, git);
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
 * recovery, install and start. A refused or declined start changes nothing.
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
    if (changed) {
      deps.out(`${current === null ? "New" : "Changed"} unit ${unitPath}:`);
      deps.out(text);
    }
    for (const m of moves) deps.out(`will move half-made slice ${m.sliceId} worktree aside (${m.detail})`);
    // Ask before anything changes: a new or changed unit, or a worktree to move, even under an unchanged unit.
    if (changed || moves.length > 0) {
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
    let recovered: Recovery[] = [];
    if (moves.length > 0) {
      const active = deps.run("systemctl", ["--user", "is-active", "--quiet", name]).status === 0;
      if (active && !changed) {
        deps.out(`${name} is running, so half-made worktrees were left alone; stop it and start again`);
      } else {
        let todo = moves;
        if (active) {
          // The unit restarts anyway, so stop the driver first, then move only what is still half-made.
          const stop = deps.run("systemctl", ["--user", "stop", name]);
          if (stop.status !== 0) return fail(`systemctl --user stop ${name} failed: ${firstLine(stop)}`);
          const again = planRecovery(mission, store.listSlices(slug), deps.run, git).moves;
          todo = again.filter((m) => moves.some((p) => p.sliceId === m.sliceId && p.dir === m.dir));
        }
        const done = applyRecovery(mission, todo, deps.run, deps.now(), git);
        recovered = done.recovered;
        for (const r of recovered)
          deps.out(`recovered slice ${r.sliceId} worktree (${r.detail}): moved to ${r.movedTo}`);
        if (done.refusals.length > 0) return refuse(done.refusals, recovered);
      }
    }
    if (changed) writeUnitFile(unitPath, text);
    for (const args of [["daemon-reload"], ["enable", name], [changed ? "restart" : "start", name]]) {
      const r = deps.run("systemctl", ["--user", ...args]);
      if (r.status !== 0) return fail(`systemctl --user ${args.join(" ")} failed: ${firstLine(r)}`);
    }
    deps.out(`started ${name} for mission ${slug} from release ${release.id}`);
    return { code: 0, refusals: [], recovered, unitPath };
  } catch (e) {
    return fail(`start ${slug} failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    store.close();
  }
}
