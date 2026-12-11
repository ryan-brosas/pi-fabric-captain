import fs from "node:fs";
import path from "node:path";
import { type CommandRunner, firstLine } from "./exec.js";
import type { Refusal, ToolPin, UnitEnv } from "./types.js";

/** Every tool the unit pins. `bend` joins only when the repo has a `PROOF.bend`. */
export const REQUIRED_TOOLS = ["git", "node", "bun", "hc", "pi", "pi-fabric", "agy"] as const;

export function toolNames(needsBend: boolean): string[] {
  return needsBend ? [...REQUIRED_TOOLS, "bend"] : [...REQUIRED_TOOLS];
}

/** True when the repo tracks a `PROOF.bend` anywhere. */
export function repoHasProofBend(repoRoot: string, run: CommandRunner): boolean {
  const r = run("git", ["-C", repoRoot, "ls-files", "--", "PROOF.bend", "*/PROOF.bend"]);
  return r.status === 0 && r.stdout.trim() !== "";
}

function executable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Pins each tool to the first executable on `searchPath` (absolute folders only). */
export function resolveTools(
  names: readonly string[],
  searchPath: string,
): { pins: ToolPin[]; missing: string[] } {
  const dirs = searchPath.split(path.delimiter).filter((d) => path.isAbsolute(d));
  const pins: ToolPin[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const found = dirs.map((d) => path.join(d, name)).find(executable);
    if (found) pins.push({ name, path: found });
    else missing.push(name);
  }
  return { pins, missing };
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
 * Runs `<tool> --version` for every pin inside the unit's environment.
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
    const r = run("systemd-run", unitEnvArgs(env, [pin.path, "--version"]), { timeoutMs: 60_000 });
    if (r.status === 0) versions.set(pin.name, r.stdout);
    else
      refusals.push({
        rule: "tool-fails",
        reason: `${pin.name} (${pin.path} --version) failed in the unit environment: ${firstLine(r)}`,
      });
  }
  return { refusals, versions };
}
