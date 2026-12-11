import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { JudgeAnswer } from "../kernel.js";
import type { SplitPart } from "../store-failures.js";
import { DAEMON_START_TIMEOUT_MS, ensureDaemon } from "./daemon.js";

/** What Captain asks a judge after a failure. */
export interface JudgeRequest {
  missionSlug: string;
  sliceId: string;
  /** Where the judge runs: the slice worktree, or the repo root. */
  cwd: string;
  prompt: string;
}

/** A judge's answer as code read it. `malformed`: missing, refused or invalid. */
export interface JudgeReply {
  answer: JudgeAnswer;
  reason: string;
  /** Only for `split`: at least two parts. */
  parts: SplitPart[];
  tokens: number;
  error: string | null;
}

/** Runs judges. `pi-fabric -p --mode json` in production, a fake in tests. A throw counts as a missing answer. */
export interface JudgeHost {
  ask(request: JudgeRequest): Promise<JudgeReply>;
}

export const JUDGE_FORMAT = [
  "End your final answer with one JSON object and nothing after it:",
  '{"next":"retry"|"split"|"escalate","reason":"<one line>","parts":[{"title":"...","description":"...","scopeGlobs":["..."]}]}',
  '"parts" is required only for "split": two to six smaller slices that together do the whole slice.',
].join("\n");

const MAX_PARTS = 6;
/** The JSON answer ends the text, so only the tail is searched, from at most this many `{`. */
const TAIL_CHARS = 64 * 1024;
const MAX_OPENS = 64;
const NEXT: readonly string[] = ["retry", "split", "escalate"];

const malformed = (reason: string, tokens = 0, error: string | null = reason): JudgeReply => ({
  answer: "malformed",
  reason,
  parts: [],
  tokens,
  error,
});

function candidates(text: string): string[] {
  // Only the tail: the answer ends the text. The fence regex has no `\s*` before its lazy body, which
  // would backtrack quadratically over whitespace after an unclosed fence.
  const tail = text.slice(-TAIL_CHARS);
  const out = [tail.trim()];
  let fences = 0;
  for (const m of tail.matchAll(/```(?:json)?([\s\S]*?)```/g)) {
    out.push((m[1] ?? "").trim());
    if (++fences >= MAX_OPENS) break;
  }
  const last = tail.lastIndexOf("}");
  let i = last < 0 ? -1 : tail.lastIndexOf("{", last);
  for (let n = 0; i >= 0 && n < MAX_OPENS; n++) {
    out.push(tail.slice(i, last + 1));
    i = i === 0 ? -1 : tail.lastIndexOf("{", i - 1);
  }
  return out;
}

function part(p: unknown): SplitPart | null {
  if (!p || typeof p !== "object") return null;
  const { title, description, scopeGlobs } = p as Record<string, unknown>;
  if (typeof title !== "string" || !title.trim() || title.length > 200) return null;
  if (description !== undefined && typeof description !== "string") return null;
  const globs = scopeGlobs ?? [];
  if (!Array.isArray(globs) || !globs.every((g) => typeof g === "string" && g.trim())) return null;
  return { title: title.trim(), description: description ?? "", scopeGlobs: globs as string[] };
}

/** Reads the judge's JSON answer from its final text. Anything but a valid answer is `malformed`. */
export function parseJudgeAnswer(text: string, tokens = 0): JudgeReply {
  for (const c of candidates(text).reverse()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(c);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || !("next" in parsed)) continue;
    const { next, reason, parts } = parsed as Record<string, unknown>;
    if (typeof next !== "string" || !NEXT.includes(next))
      return malformed(`Unknown judge answer: ${String(next)}`, tokens);
    const why = typeof reason === "string" ? reason : "";
    if (next !== "split") return { answer: next as JudgeAnswer, reason: why, parts: [], tokens, error: null };
    const list = Array.isArray(parts) ? parts.map(part) : [];
    if (list.length < 2 || list.length > MAX_PARTS || list.some((p) => p === null)) {
      return malformed(`A split needs 2-${MAX_PARTS} parts with a title`, tokens);
    }
    return { answer: "split", reason: why, parts: list as SplitPart[], tokens, error: null };
  }
  return malformed("The judge gave no JSON answer", tokens);
}

const count = (n: unknown): number => (typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0);

/**
 * Reads `pi-fabric -p --mode json` NDJSON. pi-fabric prints `session`, `view_init` and `view_delta`
 * lines and ends with one `submission_settled` event carrying the run's `status`, final `text` and
 * `usage`; it prints no `message_end`. The last `submission_settled` is the answer; a status other than
 * `done` is an error. Tokens are input + output + cacheRead + cacheWrite, as Fabric's ledger charges;
 * `totalTokens` is ignored.
 */
export function parsePiJsonOutput(stdout: string): {
  text: string | null;
  tokens: number;
  error: string | null;
} {
  let last: Record<string, unknown> | null = null;
  for (const line of stdout.split("\n")) {
    // Only settled lines are parsed: view lines can be large and say nothing about the answer.
    if (!line.includes('"submission_settled"')) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      event &&
      typeof event === "object" &&
      (event as Record<string, unknown>).kind === "submission_settled"
    )
      last = event as Record<string, unknown>;
  }
  if (!last) return { text: null, tokens: 0, error: "The judge gave no answer" };
  const usage = (last.usage ?? {}) as Record<string, unknown>;
  // Caps count what Fabric's ledger charges: always input + output + cacheRead + cacheWrite; totalTokens is ignored.
  const tokens = count(usage.input) + count(usage.output) + count(usage.cacheRead) + count(usage.cacheWrite);
  if (last.status !== "done") {
    const detail = [last.error, last.reason].find((s): s is string => typeof s === "string" && s !== "");
    const status = typeof last.status === "string" && last.status ? last.status : "no status";
    const why = `${status}${detail ? `: ${detail}` : ""}`;
    return { text: null, tokens, error: `The judge stopped (${why})` };
  }
  if (typeof last.text !== "string") return { text: null, tokens, error: "The judge gave no answer" };
  return { text: last.text, tokens, error: null };
}

export interface PiFabricJudgeHostOptions {
  /** Default `pi-fabric`. */
  command?: string;
  /** `provider/id`; default: pi-fabric's default model. */
  model?: string;
  /** Default 10 minutes. */
  timeoutMs?: number;
  /** After the timeout, how long the judge's process group has between SIGTERM and SIGKILL. Default 5 s. */
  killGraceMs?: number;
  /** Default 32 MiB of stdout; more stops the judge. */
  maxOutputBytes?: number;
  /** Default 20. */
  maxTurns?: number;
  /**
   * Run `<command> daemon start` before each judge, so the daemon that exited after 120 s idle is back
   * (`ensureDaemon`). The service's judge sets it (`judgeFor`); default off.
   */
  ensureDaemon?: boolean;
  /** How long that `daemon start` may take. Default `DAEMON_START_TIMEOUT_MS`. */
  daemonTimeoutMs?: number;
}

export const JUDGE_ASK = "Judge the failed slice described in the attached file.";

/** The `ephemeral-<32 hex>` conversation id from pi-fabric's first `-p --mode json` line, `{"type":"session","conversation":{"id":...}}`. */
export function sessionId(stdout: string): string | null {
  const end = stdout.indexOf("\n");
  const first = end < 0 ? stdout : stdout.slice(0, end);
  if (first.length > 64 * 1024 || !first.includes('"session"')) return null;
  try {
    const line = JSON.parse(first) as { type?: unknown; conversation?: { id?: unknown } };
    const id = line?.type === "session" ? line.conversation?.id : undefined;
    // Only the id the client makes for `--no-session`; `all`, `--all` or another conversation's id never reach `daemon abort`.
    return typeof id === "string" && /^ephemeral-[0-9a-f]{32}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * Runs each judge headless, read-only and without a saved session: `pi-fabric -p --mode json`. The
 * prompt goes in a file (`@file`), since one argv string over 128 KiB never starts. Each judge runs in
 * its own process group. `pi-fabric -p` is only a client: the run itself lives in the pi-fabric daemon
 * and goes on when the client dies. So at the timeout (or too much output) Captain first runs
 * `pi-fabric daemon abort <conversation id>`, with the id from the client's first `session` line; the
 * daemon stops the run, and the client prints the aborted `submission_settled` with its usage and exits.
 * Without that line (nothing submitted yet, or not pi-fabric) the group gets SIGTERM instead. Either way
 * the group gets SIGKILL after the grace, and the answer never waits longer than timeout plus grace.
 * When the judge exits, whatever it left in its group gets SIGTERM and, after the grace, SIGKILL.
 */
export class PiFabricJudgeHost implements JudgeHost {
  constructor(private readonly options: PiFabricJudgeHostOptions = {}) {}

  /** Whether each judge first makes sure the pi-fabric daemon runs. */
  get ensuresDaemon(): boolean {
    return this.options.ensureDaemon === true;
  }

  argv(req: Pick<JudgeRequest, "cwd">, promptFile: string): string[] {
    const model = this.options.model ? ["--model", this.options.model] : [];
    const turns = String(this.options.maxTurns ?? 20);
    return [
      "-p",
      "--mode",
      "json",
      "--no-session",
      "--read-only",
      "--max-turns",
      turns,
      "--cwd",
      req.cwd,
      ...model,
      `@${promptFile}`,
      JUDGE_ASK,
    ];
  }

  async ask(req: JudgeRequest): Promise<JudgeReply> {
    if (this.ensuresDaemon) {
      const command = this.options.command ?? "pi-fabric";
      const down = await ensureDaemon(
        command,
        req.cwd,
        this.options.daemonTimeoutMs ?? DAEMON_START_TIMEOUT_MS,
      );
      if (down !== null) return malformed(down);
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-judge-"));
    const file = path.join(dir, "prompt.md");
    try {
      fs.writeFileSync(file, req.prompt, { mode: 0o600 });
      return await this.run(this.argv(req, file), req.cwd);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private run(args: string[], cwd: string): Promise<JudgeReply> {
    const command = this.options.command ?? "pi-fabric";
    const timeout = this.options.timeoutMs ?? 600_000;
    const grace = this.options.killGraceMs ?? 5_000;
    const maxOutput = this.options.maxOutputBytes ?? 32 * 1024 * 1024;
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let stopped: string | null = null;
      let done = false;
      const finish = (why: string | null): void => {
        if (done) return;
        done = true;
        // A pending SIGKILL is left running: the group still gets it after the grace, without delaying the answer.
        clearTimeout(timer);
        const out = parsePiJsonOutput(Buffer.concat(chunks).toString("utf8"));
        if (why) resolve(malformed(`${command} ${why}`, out.tokens));
        else if (out.text === null) resolve(malformed(out.error ?? "The judge gave no answer", out.tokens));
        else resolve(parseJudgeAnswer(out.text, out.tokens));
      };
      const child = spawn(command, args, { cwd, detached: true, stdio: ["ignore", "pipe", "ignore"] });
      const signalGroup = (signal: NodeJS.Signals): void => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, signal);
        } catch {
          // The group is already gone.
        }
      };
      const stop = (why: string): void => {
        if (stopped) return;
        stopped = why;
        // Killing the client alone would leave the run spending in the daemon; abort it there.
        const id = sessionId(Buffer.concat(chunks.slice(0, 16)).toString("utf8"));
        if (id) abortRun(command, id, cwd, grace);
        else signalGroup("SIGTERM");
        setTimeout(() => {
          signalGroup("SIGKILL");
          finish(why);
        }, grace).unref();
      };
      const timer = setTimeout(() => stop(`timed out after ${timeout} ms`), timeout);
      child.stdout.on("data", (chunk: Buffer) => {
        // Output after a timeout still counts: the aborted run's settled line carries its tokens.
        size += chunk.length;
        if (size > maxOutput) stop(`gave too much output (over ${maxOutput} bytes)`);
        else chunks.push(chunk);
      });
      child.on("error", (err: NodeJS.ErrnoException) => finish(`did not start (${err.code ?? err.message})`));
      child.on("close", (code, signal) => {
        if (stopped) return finish(stopped);
        // The judge is gone, but children it left in its group (tool or MCP processes) may not be:
        // SIGTERM now, SIGKILL after the grace. The answer does not wait for either.
        signalGroup("SIGTERM");
        setTimeout(() => signalGroup("SIGKILL"), grace).unref();
        finish(code === 0 ? null : `exited ${code ?? signal ?? "?"}`);
      });
    });
  }
}

/**
 * Asks the pi-fabric daemon to abort a conversation's run (`pi-fabric daemon abort <id> --json`). Best
 * effort: it is killed after the grace, and a failure leaves only the group kill.
 */
function abortRun(command: string, id: string, cwd: string, grace: number): void {
  const abort = spawn(command, ["daemon", "abort", id, "--json"], { cwd, stdio: "ignore" });
  abort.on("error", () => {});
  setTimeout(() => abort.kill("SIGKILL"), grace).unref();
}
