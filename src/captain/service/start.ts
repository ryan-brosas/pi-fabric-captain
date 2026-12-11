import fs from "node:fs";
import path from "node:path";
import { CaptainStore } from "../store.js";
import { type CommandRunner, firstLine } from "./exec.js";
import { checkDrivePaths, checkGit, checkPlan, checkPlatform, checkUnitCode } from "./preflight.js";
import { snapshotRelease } from "./release.js";
import { fixedPath, probeTools, repoHasProofBend, resolveTools, toolNames } from "./tools.js";
import type { Refusal, ServicePaths, UnitEnv } from "./types.js";
import { renderUnit, unitName, verifyUnit } from "./unit.js";
import { type Recovery, recoverSliceWorktrees } from "./worktree-recovery.js";

export interface StartDeps {
  paths: ServicePaths;
  run: CommandRunner;
  platform: NodeJS.Platform;
  /** The `PATH` tools are pinned from: the caller's. */
  searchPath: string;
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

/**
 * `start <repo> <slug>`: pre-flight, release snapshot, unit generation, confirmation, install, start.
 * Nothing is installed unless every pre-flight rule passes.
 */
export async function startMission(repo: string, slug: string, deps: StartDeps): Promise<StartResult> {
  const root = path.resolve(repo);
  const fail = (line: string): StartResult => {
    deps.err(line);
    return { code: 2, refusals: [], recovered: [] };
  };
  const refuse = (refusals: Refusal[], recovered: Recovery[] = []): StartResult => {
    deps.err(`start ${slug} refused:`);
    for (const r of refusals) deps.err(`  ${r.rule}: ${r.reason}`);
    return { code: 1, refusals, recovered };
  };
  if (!fs.existsSync(path.join(root, ".pi", "captains", "captain.sqlite")))
    return fail(`No Captain store in ${root}`);
  const store = new CaptainStore(root);
  try {
    const mission = store.getMission(slug);
    if (!mission) return fail(`No mission ${slug} in ${root}`);
    const slices = store.listSlices(slug);
    const refusals = [
      ...checkPlatform(deps.platform),
      ...checkPlan(mission, slices),
      ...checkDrivePaths(mission, slices),
    ];
    if (deps.platform !== "linux") return refuse(refusals);

    const { pins, missing } = resolveTools(toolNames(repoHasProofBend(root, deps.run)), deps.searchPath);
    for (const name of missing) refusals.push({ rule: "tool-missing", reason: `${name} is not on PATH` });
    const release = snapshotRelease(deps.packageRoot, deps.paths.releasesRoot, deps.run);
    refusals.push(
      ...checkUnitCode(root, [
        { label: "release", path: release.dir },
        ...pins.map((p) => ({ label: p.name, path: p.path })),
      ]),
    );
    const env: UnitEnv = {
      workingDirectory: release.dir,
      envFile: deps.paths.envFile,
      pathEnv: fixedPath(pins),
    };
    const probe = probeTools(pins, env, deps.run);
    refusals.push(...probe.refusals);
    const gitVersion = probe.versions.get("git");
    if (gitVersion !== undefined) refusals.push(...checkGit(gitVersion));
    if (refusals.length > 0) return refuse(refusals);

    const { recovered, refusals: broken } = recoverSliceWorktrees(mission, slices, deps.run, deps.now());
    for (const r of recovered)
      deps.out(`recovered slice ${r.sliceId} worktree (${r.detail}): moved to ${r.movedTo}`);
    if (broken.length > 0) return refuse(broken, recovered);

    const node = pins.find((p) => p.name === "node")?.path as string;
    const name = unitName(root, deps.run);
    const text = renderUnit({ repoRoot: root, slug, node, releaseDir: release.dir, env });
    const invalid = verifyUnit(name, text, deps.run);
    if (invalid) return refuse([{ rule: "unit-invalid", reason: invalid }], recovered);

    const unitPath = path.join(deps.paths.unitDir, name);
    const current = fs.existsSync(unitPath) ? fs.readFileSync(unitPath, "utf8") : null;
    const changed = current !== text;
    if (changed) {
      deps.out(`${current === null ? "New" : "Changed"} unit ${unitPath}:`);
      deps.out(text);
      const ok = deps.yes || (deps.confirm ? await deps.confirm(`Install and start ${name}? [y/N] `) : false);
      if (!ok) {
        const reason = deps.confirm
          ? "you did not confirm the unit; nothing was installed"
          : "a non-interactive start needs --yes to install this unit";
        return refuse([{ rule: "not-confirmed", reason }], recovered);
      }
      fs.mkdirSync(deps.paths.unitDir, { recursive: true });
      fs.writeFileSync(unitPath, text, "utf8");
    }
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
