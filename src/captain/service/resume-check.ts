import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CaptainStore } from "../store.js";
import { type CommandRunner, runCommand } from "./exec.js";
import { serviceDrive } from "./lifecycle.js";
import { defaultServicePaths } from "./paths.js";
import { checkEnvFile } from "./preflight.js";
import { pinProofTools, proofScope } from "./proof-preflight.js";
import { probeTools, resolveTools } from "./tools.js";
import type { Refusal, ServicePaths } from "./types.js";
import { unitName } from "./unit.js";

/** Q51 A: the refusals of resume's tool check for `slug`; empty when it may resume. */
export type ResumeCheck = (store: CaptainStore, slug: string) => Refusal[];

export interface ResumeCheckDeps {
  run?: CommandRunner;
  paths?: ServicePaths;
}

/** The `PATH` an installed unit pins (`Environment="PATH=..."`, as `renderUnit` writes it), or null. */
export function unitPathEnv(text: string): string | null {
  const word = /^Environment="((?:[^"\\]|\\.)*)"$/m.exec(text)?.[1];
  if (word === undefined) return null;
  const value = word.replace(/%%/g, "%").replace(/\\(.)/g, "$1");
  return value.startsWith("PATH=") ? value.slice(5) : null;
}

/** The installed unit file the check reads, when resume of `slug` is checked at all: else null. */
function checkedUnit(
  store: CaptainStore,
  slug: string,
  run: CommandRunner,
  paths: ServicePaths,
): string | null {
  if (store.getMission(slug)?.status !== "paused" || serviceDrive(store, slug) !== "drives") return null;
  const file = path.join(paths.unitDir, unitName(fs.realpathSync(store.repoRoot), run));
  // No unit: the wake says so, and the start it asks for runs the whole pre-flight.
  return fs.existsSync(file) ? file : null;
}

/** N4: true when `resumeToolCheck` will check `slug` (and may probe), so a caller can say so first. */
export function resumeChecks(store: CaptainStore, slug: string, deps: ResumeCheckDeps = {}): boolean {
  return checkedUnit(store, slug, deps.run ?? runCommand, deps.paths ?? defaultServicePaths()) !== null;
}

/**
 * Q51 A: before resume changes anything, the quick tool check of start's pre-flight, without the proof check.
 * Only for a paused mission the installed unit drives: the scope at the mission's integration head (else its
 * base), every tool those laws and `PROOF.bend` files need, found on the unit's pinned `PATH` alone, then
 * probed in the unit's environment (`systemd-run`, as start probes). Resume does not rewrite the unit, so a
 * tool the unit's `PATH` lacks (removed since start, or newly needed by a law language added since) is
 * refused with "run start again", which pins it with a confirm. A repo with no `PROOF.bend` and no law skips it.
 */
export function resumeToolCheck(deps: ResumeCheckDeps = {}): ResumeCheck {
  const run = deps.run ?? runCommand;
  return (store, slug) => {
    const mission = store.getMission(slug);
    const paths = deps.paths ?? defaultServicePaths();
    const file = checkedUnit(store, slug, run, paths);
    if (!mission || file === null) return [];
    const root = fs.realpathSync(store.repoRoot);
    const again = `run start ${slug} again`;
    const pathEnv = unitPathEnv(fs.readFileSync(file, "utf8"));
    if (pathEnv === null)
      return [{ rule: "unit-invalid", reason: `${file} pins no PATH; ${again} to rewrite it` }];
    const git = resolveTools(["git"], pathEnv).pins[0]?.path ?? "git";
    const scope = proofScope(root, mission, run, git);
    if (!scope) return [];
    const refusals = checkEnvFile(paths.envFile);
    const label = `the unit's PATH (${pathEnv})`;
    const proof = pinProofTools(root, scope, { searchPath: pathEnv, home: null, label }, []);
    refusals.push(
      ...proof.refusals.map((r) =>
        r.rule === "tool-missing" ? { ...r, reason: `${r.reason}; ${again} to pin it` } : r,
      ),
    );
    if (refusals.length > 0) return refusals;
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "captain-probe-"));
    try {
      const env = { workingDirectory: cwd, envFile: paths.envFile, pathEnv };
      return probeTools(proof.pins, env, run).refusals;
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  };
}
