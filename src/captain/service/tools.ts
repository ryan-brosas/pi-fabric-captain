import fs from "node:fs";
import path from "node:path";
import { NOTIFY_TOOLS } from "../notify.js";
import { type CommandRunner, firstLine } from "./exec.js";
import type { Refusal, ToolPin, UnitEnv } from "./types.js";

/** Every tool the unit pins. */
export const REQUIRED_TOOLS = ["git", "node", "bun", "hc", "pi", "pi-fabric", "agy"] as const;

/** Pinned only when the repo has a `PROOF.bend`: `bend --verdict` needs Lean. */
export const PROOF_TOOLS = ["bend", "lean"] as const;

/**
 * The argv each tool is probed with. Bend 2.0.41 has no `--version` (it exits 1), so it gets `--help`; go takes
 * `version`, and the JDK tools and kotlinc `-version`.
 */
export const PROBE_ARGS: Readonly<Record<string, readonly string[]>> = {
  bend: ["--help"],
  go: ["version"],
  java: ["-version"],
  javac: ["-version"],
  kotlinc: ["-version"],
};

export const probeArgs = (name: string): readonly string[] => PROBE_ARGS[name] ?? ["--version"];

/** Where the proof tools install themselves, searched after `PATH`. */
export function toolHomeDirs(home: string): Record<string, string[]> {
  return { bend: [path.join(home, ".bend", "bin")], lean: [path.join(home, ".elan", "bin")] };
}

export function toolNames(needsBend: boolean): string[] {
  return needsBend ? [...REQUIRED_TOOLS, ...PROOF_TOOLS] : [...REQUIRED_TOOLS];
}

/** True when the repo tracks a `PROOF.bend` anywhere. Throws when git fails, so the check fails closed. */
export function repoHasProofBend(repoRoot: string, run: CommandRunner, git = "git"): boolean {
  const r = run(git, ["-C", repoRoot, "ls-files", "--", "PROOF.bend", "*/PROOF.bend"]);
  if (r.status !== 0) throw new Error(`git ls-files in ${repoRoot} failed: ${firstLine(r)}`);
  return r.stdout.trim() !== "";
}

/** True when `p` is an executable regular file (a symlink to one counts). */
export function executable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Pins each tool to the first executable on `searchPath` (absolute folders only), then in `extraDirs`. */
export function resolveTools(
  names: readonly string[],
  searchPath: string,
  extraDirs: Readonly<Record<string, readonly string[]>> = {},
): { pins: ToolPin[]; missing: string[] } {
  const dirs = searchPath.split(path.delimiter).filter((d) => path.isAbsolute(d));
  const pins: ToolPin[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const found = [...dirs, ...(extraDirs[name] ?? [])].map((d) => path.join(d, name)).find(executable);
    if (found) pins.push({ name, path: found });
    else missing.push(name);
  }
  return { pins, missing };
}

/** The mission repo's own gdp-wired, its devDependency's bin: the one in-repo path the unit may run. */
export const repoGdpWired = (repoRoot: string): string =>
  path.join(repoRoot, "node_modules", ".bin", "gdp-wired");

/**
 * The gdp-wired that verify runs and start's pre-flight probes: the mission repo's own
 * (`repoGdpWired`) when executable, else the first on `searchPath` (absolute folders only), else null.
 * Never a slice worktree's copy, where a builder could plant one that git ignores.
 */
export function gdpWiredTool(repoRoot: string, searchPath: string): string | null {
  const own = repoGdpWired(repoRoot);
  if (executable(own)) return own;
  return resolveTools(["gdp-wired"], searchPath).pins[0]?.path ?? null;
}

/**
 * The notify tools found on `searchPath` (`NOTIFY_TOOLS`), for the unit's PATH only: none is required,
 * and none is probed, since running one may send a notification. Missing ones fall back at notify time.
 */
export function notifyPins(searchPath: string): ToolPin[] {
  return resolveTools(NOTIFY_TOOLS, searchPath).pins;
}

/** The unit's fixed `PATH`: each pinned tool's folder in pin order, then `/usr/bin:/bin`. */
export function fixedPath(pins: readonly ToolPin[]): string {
  const dirs = [...pins.map((p) => path.dirname(p.path)), "/usr/bin", "/bin"];
  return [...new Set(dirs)].join(":");
}

/** `systemd-run` arguments that run one command in the unit's exact environment and wait for it. */
export function unitEnvArgs(env: UnitEnv, command: readonly string[]): string[] {
  return [
    "--user",
    "--wait",
    "--pipe",
    "--quiet",
    "--collect",
    "--service-type=exec",
    `--working-directory=${env.workingDirectory}`,
    "-p",
    `EnvironmentFile=-${env.envFile}`,
    "-E",
    `PATH=${env.pathEnv}`,
    "--",
    ...command,
  ];
}

/**
 * Runs each pin's probe argv (`probeArgs`) inside the unit's environment.
 * Returns a refusal per tool that fails, and each passing tool's output (git's feeds the version check).
 */
export function probeTools(
  pins: readonly ToolPin[],
  env: UnitEnv,
  run: CommandRunner,
): { refusals: Refusal[]; versions: Map<string, string> } {
  const refusals: Refusal[] = [];
  const versions = new Map<string, string>();
  for (const pin of pins) {
    const argv = [pin.path, ...probeArgs(pin.name)];
    const r = run("systemd-run", unitEnvArgs(env, argv), { timeoutMs: 60_000 });
    if (r.status === 0) versions.set(pin.name, r.stdout);
    else
      refusals.push({
        rule: "tool-fails",
        reason: `${pin.name} (${argv.join(" ")}) failed in the unit environment: ${firstLine(r)}`,
      });
  }
  return { refusals, versions };
}
