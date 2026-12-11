import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { parseHerdrReport } from "../../herdr/settlement.js";
import type { HerdrReportPayload } from "../../herdr/types.js";

/** The largest report.json Captain reads. */
export const MAX_REPORT_BYTES = 1024 * 1024;

export const NOT_THIS_WORKER = "report.json is not this worker's: its token is missing or wrong";

/**
 * One read of a worker's report.json. `none`: no report yet. `refused`: not a regular file, or too big.
 * `foreign`: no token, or a token that isn't this worker's. `ok`: this worker's report, token removed.
 */
export type ReportRead =
  | { kind: "none" }
  | { kind: "refused"; reason: string }
  | { kind: "foreign" }
  | { kind: "ok"; report: HerdrReportPayload; saysCompleted: boolean };

/** A worker's secret (256 random bits, hex) and the SHA-256 Captain stores instead of it. */
export function newWorkerToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("hex");
  return { token, hash: hashToken(token) };
}

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

function tokenMatches(token: unknown, hash: string | null): boolean {
  if (typeof token !== "string" || hash === null) return false;
  const a = Buffer.from(hashToken(token), "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function readCapped(reportPath: string): string | { refused: string } | null {
  let fd: number;
  try {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    fd = fs.openSync(reportPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") return { refused: "report.json is a symlink, not a regular file" };
    return { refused: `report.json could not be opened (${code ?? "unknown error"})` };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { refused: "report.json is not a regular file" };
    const tooBig = { refused: `report.json is over ${MAX_REPORT_BYTES} bytes` };
    if (stat.size > MAX_REPORT_BYTES) return tooBig;
    const buf = Buffer.allocUnsafe(MAX_REPORT_BYTES + 1);
    let n = 0;
    while (n < buf.length) {
      const got = fs.readSync(fd, buf, n, buf.length - n, n);
      if (got === 0) break;
      n += got;
    }
    return n > MAX_REPORT_BYTES ? tooBig : buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Reads report.json once: a regular file of at most `MAX_REPORT_BYTES`, never through a symlink, and
 * counted only when its `token` hashes to `tokenHash`. The token never leaves this function.
 */
export function readWorkerReport(reportPath: string, tokenHash: string | null): ReportRead {
  const raw = readCapped(reportPath);
  if (raw === null || (typeof raw === "string" && raw.trim() === "")) return { kind: "none" };
  if (typeof raw !== "string") return { kind: "refused", reason: raw.refused };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: "foreign" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "foreign" };
  const { token, ...rest } = parsed as Record<string, unknown>;
  if (!tokenMatches(token, tokenHash)) return { kind: "foreign" };
  const report = parseHerdrReport(JSON.stringify(rest));
  if (!report) return { kind: "foreign" };
  return { kind: "ok", report, saysCompleted: rest.status === "completed" };
}

/** The most screen text Captain keeps from a worker's terminal. */
export const MAX_SCREEN_CHARS = 1200;

/** ANSI escapes: CSI (`ESC [ ... final`), OSC (`ESC ] ... BEL|ST`), and two-byte `ESC x`. */
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI = new RegExp(
  `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)?|${ESC}[@-Z\\\\-_]`,
  "g",
);

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Text a worker wrote (its screen or its report.json) as Captain may store, trace or prompt with it.
 * A worker's screen can show its own prompt, so: ANSI escapes are stripped; the worker's exact token,
 * when the host knows it, is redacted even when line breaks (raw or JSON-escaped) or wrap padding split it; any
 * `"token": "..."` or `'token': '...'` value is redacted; and so is any run of 32 or more hex digits.
 */
export function redactSecrets(text: string, token?: string): string {
  let out = text.replace(ANSI, "");
  if (token) {
    // Wraps may also be JSON-escaped (`\n`, `\f` or `\u000a` as text): report.json's output defaults to its JSON.
    const split = new RegExp([...token].map(escapeRegExp).join("(?:\\s|\\\\[nrtf]|\\\\u000[adAD])*"), "g");
    out = out.replace(split, "[redacted]");
  }
  return out
    .replace(/"token"\s*:\s*"[^"\n]*"?/g, '"token":"[redacted]"')
    .replace(/'token'\s*:\s*'[^'\n]*'?/g, "'token':'[redacted]'")
    .replace(/[0-9a-fA-F]{32,}/g, "[redacted]");
}

/** Screen text, redacted (`redactSecrets`) first; then only the last `MAX_SCREEN_CHARS` stay. */
export function cleanScreen(text: string, token?: string): string {
  return redactSecrets(text, token).trim().slice(-MAX_SCREEN_CHARS);
}

/** The report a host settles on: this worker's, none, or a failed one that says why it doesn't count. */
export function settlingReport(read: ReportRead): HerdrReportPayload | null {
  if (read.kind === "none") return null;
  if (read.kind === "ok") return read.report;
  const summary = read.kind === "foreign" ? NOT_THIS_WORKER : read.reason;
  return { status: "failed", summary, output: summary };
}
