import { execFile } from "node:child_process";

/** How long `pi-fabric daemon start` may take before the judge is given up on. */
export const DAEMON_START_TIMEOUT_MS = 30_000;

/**
 * Makes sure the pi-fabric daemon runs before a judge: `<command> daemon start --json`, pi-fabric's
 * public "ensure" (it connects to a running daemon, or starts one, and prints `{"running": true, ...}`).
 * The daemon exits after 120 s idle, and a judge (`pi-fabric -p`) runs inside it.
 * Returns null when it runs, else one line saying why not; the caller turns that into a `malformed`
 * judge answer, which escalates.
 *
 * Why before each judge, not a keep-alive: judges are rare (one per failure), a running judge keeps the
 * daemon busy so it can't idle out mid-run, and a keep-alive would hold a shared daemon up all day for
 * a repo that may never judge, with a ping timer under 120 s. This costs one short CLI call per judge.
 */
export function ensureDaemon(
  command: string,
  cwd: string,
  timeoutMs = DAEMON_START_TIMEOUT_MS,
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      command,
      ["daemon", "start", "--json"],
      { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024, killSignal: "SIGKILL" },
      (err, stdout, stderr) => {
        if (err) {
          const why = `${stderr}`.trim().split("\n")[0] || err.message.split("\n")[0];
          return resolve(`pi-fabric daemon did not start (${command} daemon start): ${why}`.slice(0, 300));
        }
        try {
          if ((JSON.parse(stdout) as { running?: unknown }).running === true) return resolve(null);
        } catch {
          // Not JSON: fall through.
        }
        resolve(`pi-fabric daemon did not start (${command} daemon start): it did not say it runs`);
      },
    );
  });
}
