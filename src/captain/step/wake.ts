import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";

/**
 * The `repo` label value every worker of a repo carries: 16 hex digits of sha256 over the repo's real
 * path, so a symlinked path labels the same and no path characters reach `hc`.
 */
export function repoLabel(repoRoot: string): string {
  return createHash("sha256").update(fs.realpathSync(repoRoot)).digest("hex").slice(0, 16);
}

/** Why a wait between steps ended. */
export type WakeReason = "woken" | "timer";

/** Ends the wait between steps early when a worker may have finished; the timer is the backup. */
export interface Wake {
  /** Resolves on the first wake since the last call returned, or after `ms`. */
  next(ms: number): Promise<WakeReason>;
  close(): void;
}

/**
 * `hc events` fact types that can settle a worker: it ended (`finished`), its program died (`lost`),
 * `hc --keep` brought it back (`restarted`), it was removed, or its turn ended (`turn` goes up each time
 * the status leaves `working`).
 */
const WAKE_TYPES = new Set(["finished", "lost", "restarted", "removed", "turn"]);

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * Whether one `hc events --json` line should wake the step. Lines look like
 * `{"jsonrpc":"2.0","method":"event","params":{"type":"finished","terminal":"t1","data":{...}}}` (hc
 * 0.1.23); the first line is a snapshot (`{"seq":0,"terminals":[...]}`) and never wakes, so a
 * resubscribe does not wake. A `status` fact wakes unless the new status is `working`.
 */
export function wakesStep(line: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return false;
  }
  const obj = record(parsed);
  if (obj.method !== "event") return false;
  const params = record(obj.params);
  const type = params.type;
  if (typeof type !== "string") return false;
  if (WAKE_TYPES.has(type)) return true;
  if (type !== "status") return false;
  const data = record(params.data);
  const status = data.status ?? data.state;
  const word = typeof status === "string" ? status : record(status).state;
  return word !== "working";
}

export interface HcEventWakeOptions {
  /** Only terminals with all these labels: `{ mission: <slug> }` for one mission, `{ repo: repoLabel(root) }` under the unit. */
  labels: Record<string, string>;
  /** Default `hc`. */
  hcBin?: string;
  /** After a wake, wait at least this long since `next` was called, so a burst of facts is one step. Default 1 s. */
  minGapMs?: number;
}

/** Longest partial line kept; a line that never ends is dropped. */
const MAX_LINE = 1024 * 1024;

/**
 * Wakes the step on worker facts from one long-lived `hc events --json --label k=v` child (hc's public
 * CLI). A fact that arrives while a step runs is kept, so the next `next` returns at once. A child that
 * dies is started again on the next `next`; until then the timer alone runs the step.
 */
export class HcEventWake implements Wake {
  private child: ChildProcess | null = null;
  private pending = false;
  private waiter: (() => void) | null = null;
  private closed = false;
  private readonly hcBin: string;
  private readonly minGapMs: number;

  constructor(private readonly options: HcEventWakeOptions) {
    this.hcBin = options.hcBin ?? "hc";
    this.minGapMs = options.minGapMs ?? 1_000;
    this.subscribe();
  }

  private subscribe(): void {
    if (this.closed || this.child) return;
    const labels = Object.entries(this.options.labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]);
    const child = spawn(this.hcBin, ["events", "--json", ...labels], { stdio: ["ignore", "pipe", "ignore"] });
    this.child = child;
    let buffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (wakesStep(line)) this.fire();
      }
      if (buffer.length > MAX_LINE) buffer = "";
    });
    const gone = () => {
      if (this.child === child) this.child = null;
    };
    child.on("error", gone);
    child.on("close", gone);
  }

  private fire(): void {
    this.pending = true;
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  async next(ms: number): Promise<WakeReason> {
    this.subscribe();
    const started = Date.now();
    const reason = await new Promise<WakeReason>((resolve) => {
      if (this.pending) return resolve("woken");
      const timer = setTimeout(() => {
        this.waiter = null;
        resolve("timer");
      }, ms);
      this.waiter = () => {
        clearTimeout(timer);
        resolve("woken");
      };
    });
    const left = reason === "woken" ? Math.min(ms, this.minGapMs) - (Date.now() - started) : 0;
    if (left > 0) await new Promise((r) => setTimeout(r, left));
    this.pending = false;
    return reason;
  }

  close(): void {
    this.closed = true;
    this.child?.kill("SIGTERM");
    this.child = null;
  }
}
