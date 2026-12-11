import fs from "node:fs";
import path from "node:path";

/**
 * The process that wrote a `merges_in_flight` row, read from Linux /proc (ADR 0005). A pid names the same
 * process only on the same boot (`bootId`, /proc/sys/kernel/random/boot_id) and with the same start time
 * (`startTicks`, field 22 of /proc/<pid>/stat), so a reused pid never counts as the writer.
 */
export interface MergeWriter {
  pid: number;
  bootId: string;
  startTicks: number;
}

/** Whether a row's writer still runs: `unknown` when /proc can't be read, which recovery treats as alive. */
export type WriterState =
  | { state: "alive"; why: string }
  | { state: "gone"; why: string }
  | { state: "unknown"; why: string };

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function bootId(proc: string): string {
  const id = fs.readFileSync(path.join(proc, "sys/kernel/random/boot_id"), "utf8").trim();
  if (!id) throw new Error("empty boot_id");
  return id;
}

/** Field 22 (starttime) of a /proc/<pid>/stat line. `comm` (field 2) may hold spaces and ")", so count after its last ")". */
export function startTicks(stat: string): number {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // fields[0] is field 3 (state), so field 22 is fields[19].
  const ticks = Number(fields[19]);
  if (!Number.isSafeInteger(ticks) || ticks < 0) throw new Error(`no start time in "${stat.slice(0, 80)}"`);
  return ticks;
}

/** The identity of process `pid`. Throws when /proc can't be read. */
export function readWriter(pid: number, proc = "/proc"): MergeWriter {
  const stat = fs.readFileSync(path.join(proc, String(pid), "stat"), "utf8");
  return { pid, bootId: bootId(proc), startTicks: startTicks(stat) };
}

/**
 * Whether `w` still runs on this boot: same boot id, the pid exists, same start time. This process counts as
 * gone: `integrateSlice` is synchronous from `merges.begin` to the record or release (every git and
 * post-merge check call is spawnSync or execFileSync), so no other code in this process runs while its row
 * is live, and a row it wrote outlives that call only when the call threw. If the post-merge checks ever
 * become async (say, so the heartbeat can beat during long checks), this rule must change to "alive while
 * this process has a step of that mission in progress". Any /proc read that fails, other than a missing
 * pid, is `unknown`.
 */
export function writerState(w: MergeWriter, proc = "/proc", self = process.pid): WriterState {
  let boot: string;
  try {
    boot = bootId(proc);
  } catch (err) {
    return { state: "unknown", why: `can't read this boot's id: ${message(err)}` };
  }
  if (w.bootId !== boot) return { state: "gone", why: `its writer, pid ${w.pid}, ran on an earlier boot` };
  let stat: string;
  try {
    stat = fs.readFileSync(path.join(proc, String(w.pid), "stat"), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH")
      return { state: "gone", why: `its writer, pid ${w.pid}, exited` };
    return { state: "unknown", why: `can't read /proc/${w.pid}/stat: ${message(err)}` };
  }
  let ticks: number;
  try {
    ticks = startTicks(stat);
  } catch (err) {
    return { state: "unknown", why: `can't read pid ${w.pid}'s start time: ${message(err)}` };
  }
  if (ticks !== w.startTicks) return { state: "gone", why: `pid ${w.pid} now belongs to another process` };
  if (w.pid === self) return { state: "gone", why: "this process wrote it in a step that threw" };
  return { state: "alive", why: `its writer, pid ${w.pid}, is still running` };
}
