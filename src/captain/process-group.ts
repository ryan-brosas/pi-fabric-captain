import { spawn } from "node:child_process";

/**
 * Sends `signal` to the process group `pid` leads. A no-op when the group is already gone.
 *
 * Known race (not fixed): a SIGKILL sent a grace after the leader exited can reach a new group that
 * reuses the id, if the kernel recycles it within the grace. Linux hands out pids in order, so that
 * needs the pid space to wrap within a few seconds.
 */
export function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

/**
 * The groups this process started (`runInGroup`, the judge host) that have not had their SIGKILL yet: a stop
 * signal or exit of this process kills them. A group stays here after its leader exits, until the SIGKILL its
 * grace ends with, so a member that ignores SIGTERM can't outlive a stop within that grace (re-check nit 2).
 */
const live = new Set<number>();
let exitHooked = false;

/** Tracks the group `pid` leads until its SIGKILL; the first one hooks `killLiveGroups` on this process's exit. */
export function trackGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  live.add(pid);
  if (!exitHooked) {
    exitHooked = true;
    process.on("exit", killLiveGroups);
  }
}

/** SIGKILLs the group `pid` leads and stops tracking it. */
export function killGroup(pid: number | undefined): void {
  signalGroup(pid, "SIGKILL");
  if (pid !== undefined) live.delete(pid);
}

/**
 * For a group whose leader has exited: SIGTERM now, SIGKILL after `graceMs` (an unref'd timer, so nothing
 * waits for it). It stays tracked until then.
 */
export function endGroup(pid: number | undefined, graceMs: number): void {
  signalGroup(pid, "SIGTERM");
  setTimeout(() => killGroup(pid), graceMs).unref();
}

/** SIGKILLs every tracked group, so none outlives this process. */
export function killLiveGroups(): void {
  for (const pid of live) signalGroup(pid, "SIGKILL");
  live.clear();
}

/** The signals a terminal or a service manager sends to stop this process. */
export const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Until the returned function is called: on SIGINT, SIGTERM or SIGHUP, kills every live group (`runInGroup`
 * starts each detached, so a terminal's signal never reaches it), runs `close`, removes these handlers and
 * raises the signal again, so the process exits with that signal's usual code (128 + its number).
 */
export function onStopSignal(close: () => void, proc: NodeJS.Process = process): () => void {
  const remove = () => {
    for (const s of STOP_SIGNALS) proc.removeListener(s, onSignal);
  };
  function onSignal(signal: NodeJS.Signals): void {
    remove();
    try {
      killLiveGroups();
      close();
    } finally {
      proc.kill(proc.pid, signal);
    }
  }
  for (const s of STOP_SIGNALS) proc.on(s, onSignal);
  return remove;
}

/** How long a command may run and print. */
export interface GroupLimits {
  timeoutMs: number;
  /** After the timeout or the output cap, how long the group has between SIGTERM and SIGKILL. */
  killGraceMs: number;
  /** Stdout and stderr together; more stops it. */
  maxOutputBytes: number;
}

export interface GroupCommand {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface GroupRun {
  exitCode: number | null;
  /** The signal that ended the command, when it exited by one (not one Captain sent at a stop). */
  signal: NodeJS.Signals | null;
  output: string;
  /** Why Captain stopped it or it never ran: a timeout, too much output, or a failed start. */
  stopped: string | null;
  /** Set when Captain stopped it at a limit: its result says nothing about what it checked. */
  cut?: "timeout" | "output";
}

/**
 * Runs one command in its own process group, stdout and stderr together, capped. At the timeout or past
 * the cap the group gets SIGTERM, then SIGKILL after the grace; the result waits for the grace. When the
 * command exits, whatever it left in its group gets the same, so nothing it forked outlives it (only a
 * `setsid` escape does).
 */
export function runInGroup(cmd: GroupCommand, o: GroupLimits): Promise<GroupRun> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let stopped: string | null = null;
    let cut: GroupRun["cut"];
    let done = false;
    const [file = "", ...args] = cmd.argv;
    const child = spawn(file, args, {
      cwd: cmd.cwd,
      env: cmd.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    trackGroup(child.pid);
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null = null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        signal,
        output: Buffer.concat(chunks).toString("utf8"),
        stopped,
        ...(cut ? { cut } : {}),
      });
    };
    const stop = (why: string, at: "timeout" | "output"): void => {
      if (stopped) return;
      stopped = why;
      cut = at;
      signalGroup(child.pid, "SIGTERM");
      // Ref'd: the caller awaits this result, and once the group has died nothing else may hold the loop.
      setTimeout(() => {
        killGroup(child.pid);
        finish(null);
      }, o.killGraceMs);
    };
    const timer = setTimeout(() => stop(`timed out after ${o.timeoutMs} ms`, "timeout"), o.timeoutMs);
    const take = (chunk: Buffer): void => {
      if (stopped) return;
      const room = o.maxOutputBytes - size;
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, Math.max(0, room)));
        size = o.maxOutputBytes;
        stop(`gave too much output (over ${o.maxOutputBytes} bytes)`, "output");
        return;
      }
      size += chunk.length;
      chunks.push(chunk);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (err: NodeJS.ErrnoException) => {
      stopped ??= `did not start (${err.code ?? err.message})`;
      if (child.pid !== undefined) live.delete(child.pid);
      finish(null);
    });
    child.on("close", (code, signal) => {
      if (stopped) return;
      endGroup(child.pid, o.killGraceMs);
      finish(code, signal);
    });
  });
}
