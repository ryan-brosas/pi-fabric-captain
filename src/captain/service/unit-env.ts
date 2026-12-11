import type { CommandRunner } from "./exec.js";
import { unitEnvArgs } from "./tools.js";
import type { UnitEnv } from "./types.js";

/** What the transient unit runs to print its environment: one `KEY=value` per NUL-ended entry. */
export const ENV_ARGV = ["/usr/bin/env", "-0"] as const;

/**
 * Q53 A, MF1 (Q55 A): the environment the unit runs in, read from systemd itself. The same transient unit the
 * tool probes use (`systemd-run --user` with the unit's `EnvironmentFile=` and `PATH`, `unitEnvArgs`) runs
 * `env -0`; the output is split on NUL, at the first `=` of each entry. Captain parses neither the env file nor
 * the user manager's environment, so the check sees exactly what systemd gives the unit, nothing from the
 * caller's shell. Throws when the unit can't run (no user manager): the reason is systemd-run's error line
 * only, never its output, which holds the values (API keys, tokens) and must never be printed.
 */
export function unitEnvironment(env: UnitEnv, run: CommandRunner): Record<string, string> {
  const r = run("systemd-run", unitEnvArgs(env, ENV_ARGV), { timeoutMs: 30_000 });
  if (r.status !== 0) {
    const line = r.stderr
      .split("\n")
      .find((l) => l.trim() !== "")
      ?.trim();
    const why = line ?? (r.status === null && r.signal ? `killed by ${r.signal}` : `exit ${r.status}`);
    throw new Error(
      `systemd-run --user ${ENV_ARGV.join(" ")} failed: ${why}; the proof check runs in the service's environment, which comes from the systemd user manager`,
    );
  }
  const out: Record<string, string> = {};
  for (const entry of r.stdout.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq > 0) out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}
