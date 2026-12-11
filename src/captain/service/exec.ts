import { spawnSync } from "node:child_process";

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** The signal that ended the program, when the runner did not stop it itself (its timeout or output cap). */
  signal?: NodeJS.Signals | null;
}

/** Runs one program without a shell. Tests swap it to stub `systemd-run` and `systemctl`. */
export type CommandRunner = (
  file: string,
  args: readonly string[],
  /** `env` is added to this process's environment. */
  opts?: { timeoutMs?: number; env?: Record<string, string> },
) => CommandResult;

export const runCommand: CommandRunner = (file, args, opts = {}) => {
  const r = spawnSync(file, [...args], {
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 60_000,
    ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stderr = r.stderr ?? "";
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.error ? `${stderr}${r.error.message}` : stderr,
    signal: r.error ? null : r.signal,
  };
};

/** The first non-empty line of a command's error output, for a one-line reason. */
export function firstLine(r: CommandResult): string {
  const line = `${r.stderr}\n${r.stdout}`.split("\n").find((l) => l.trim() !== "");
  if (line !== undefined) return line.trim();
  // Re-check 2: a program killed by a signal has no exit status; name the signal, not `exit null`.
  return r.status === null && r.signal ? `killed by ${r.signal}` : `exit ${r.status}`;
}
