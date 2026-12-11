import { execFile } from "node:child_process";
import type { JudgeAnswer } from "../kernel.js";
import type { SplitPart } from "../store-failures.js";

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
  // Only the tail: the answer ends the text, and the fence regex stays linear in a bounded string.
  const tail = text.slice(-TAIL_CHARS);
  const out = [tail.trim()];
  let fences = 0;
  for (const m of tail.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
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

/** Reads `pi-fabric --mode json` NDJSON: the last assistant message's text, and tokens across all of them. */
export function parsePiJsonOutput(stdout: string): {
  text: string | null;
  tokens: number;
  error: string | null;
} {
  let last: Record<string, unknown> | null = null;
  let tokens = 0;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const message = event.message as Record<string, unknown> | undefined;
    if (event.type !== "message_end" || message?.role !== "assistant") continue;
    last = message;
    const used = (message.usage as { totalTokens?: unknown } | undefined)?.totalTokens;
    if (typeof used === "number" && Number.isInteger(used) && used > 0) tokens += used;
  }
  if (!last) return { text: null, tokens, error: "The judge gave no answer" };
  if (last.stopReason === "error" || last.stopReason === "aborted") {
    const why = typeof last.errorMessage === "string" ? last.errorMessage : String(last.stopReason);
    return { text: null, tokens, error: `The judge stopped: ${why}` };
  }
  const content = Array.isArray(last.content) ? last.content : [];
  const text = content
    .filter((c): c is { type: "text"; text: string } => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("");
  return { text, tokens, error: null };
}

export interface PiFabricJudgeHostOptions {
  /** Default `pi-fabric`. */
  command?: string;
  /** `provider/id`; default: pi-fabric's default model. */
  model?: string;
  /** Default 10 minutes. */
  timeoutMs?: number;
  /** Default 20. */
  maxTurns?: number;
}

/** Runs each judge headless, read-only and without a saved session: `pi-fabric -p --mode json`. */
export class PiFabricJudgeHost implements JudgeHost {
  constructor(private readonly options: PiFabricJudgeHostOptions = {}) {}

  argv(req: JudgeRequest): string[] {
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
      req.prompt,
    ];
  }

  ask(req: JudgeRequest): Promise<JudgeReply> {
    const command = this.options.command ?? "pi-fabric";
    const timeout = this.options.timeoutMs ?? 600_000;
    return new Promise((resolve) => {
      execFile(
        command,
        this.argv(req),
        { cwd: req.cwd, timeout, maxBuffer: 32 * 1024 * 1024 },
        (err, stdout) => {
          const out = parsePiJsonOutput(String(stdout ?? ""));
          if (err) {
            const why = err.killed ? `timed out after ${timeout} ms` : `exited ${String(err.code ?? "?")}`;
            resolve(malformed(`${command} ${why}`, out.tokens));
            return;
          }
          if (out.text === null) {
            resolve(malformed(out.error ?? "The judge gave no answer", out.tokens));
            return;
          }
          resolve(parseJudgeAnswer(out.text, out.tokens));
        },
      );
    });
  }
}
