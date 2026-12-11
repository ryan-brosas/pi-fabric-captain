import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import type { HerdrReportPayload, HerdrTerminalInfo } from "./types.js";

const execFile = promisify(execFileCb);

export type SettlementDecision =
  | { kind: "continue" }
  | { kind: "question"; title: string; message: string }
  | { kind: "finish"; status: "completed" | "failed" | "stopped"; output: string; structured?: unknown }
  | { kind: "fail"; error: string; retryable?: boolean };

export function buildHerdrTaskPrompt(
  task: string,
  reportPath: string,
  options?: { readOnly?: boolean; sliceId?: string; review?: boolean; token?: string },
): string {
  const verdictField = options?.review ? '"verdict":"pass"|"fail",' : "";
  const tokenField = options?.token ? `"token":"${options.token}",` : "";
  const lines = [
    task.trim(),
    "",
    "---",
    "Captain completion receipt (required when you finish or get blocked):",
    `Write a compact JSON file to ${reportPath} with shape:`,
    `{${tokenField}"status":"completed"|"failed"|"blocked",${verdictField}"summary":"<one line>","output":"<details or artifact paths>","files":["..."],"checks":[{"cmd":"...","exitCode":0}]}`,
  ];
  if (options?.review) {
    lines.push(
      'Set "verdict" to "pass" only when the change is ready to merge as it is; otherwise "fail", with the findings in "summary" and "output". A receipt without a verdict counts as a fail.',
    );
  }
  if (options?.token) {
    lines.push('Copy "token" exactly as given. A receipt without this token does not count.');
  }
  if (options?.readOnly) {
    lines.push("Read-only enforcement is active: do not modify, create, or delete repository files.");
  }
  if (options?.sliceId) {
    lines.push(`Assigned slice: ${options.sliceId}`);
  }
  lines.push("Once the receipt file is written, end your turn cleanly.");
  return lines.join("\n");
}

/** The largest report.json read; a bigger one settles failed instead of being read. */
export const MAX_HERDR_REPORT_BYTES = 1024 * 1024;

export function readHerdrReport(reportPath: string): HerdrReportPayload | null {
  if (!fs.existsSync(reportPath)) return null;
  let raw: string;
  try {
    const stat = fs.statSync(reportPath);
    if (!stat.isFile() || stat.size > MAX_HERDR_REPORT_BYTES) {
      const summary = `report.json is not a regular file of at most ${MAX_HERDR_REPORT_BYTES} bytes`;
      return { status: "failed", summary, output: summary };
    }
    raw = fs.readFileSync(reportPath, "utf8").trim();
  } catch {
    return null;
  }
  return parseHerdrReport(raw);
}

/** Reads a report.json body. A body that isn't a JSON object reads as a completed report of that text. */
export function parseHerdrReport(text: string): HerdrReportPayload | null {
  const raw = text.trim();
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "completed", summary: raw.slice(0, 200), output: raw };
    }
    const statusRaw = String(parsed.status ?? "completed").toLowerCase();
    const status = statusRaw === "failed" || statusRaw === "blocked" ? statusRaw : "completed";
    return {
      status,
      summary: typeof parsed.summary === "string" ? parsed.summary : undefined,
      output: typeof parsed.output === "string" ? parsed.output : JSON.stringify(parsed, null, 2),
      files: Array.isArray(parsed.files) ? parsed.files.map(String) : undefined,
      checks: Array.isArray(parsed.checks)
        ? parsed.checks.map((c) => {
            const obj = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
            return {
              cmd: String(obj.cmd ?? ""),
              exitCode: typeof obj.exitCode === "number" ? obj.exitCode : 0,
            };
          })
        : undefined,
      blockedReason: typeof parsed.blockedReason === "string" ? parsed.blockedReason : undefined,
      verdict: parsed.verdict === "pass" || parsed.verdict === "fail" ? parsed.verdict : undefined,
    };
  } catch {
    return { status: "completed", summary: raw.slice(0, 200), output: raw };
  }
}

export interface SettlementInput {
  terminal: HerdrTerminalInfo | null;
  report: HerdrReportPayload | null;
  screenTail?: string;
  idleGraceElapsed?: boolean;
}

/**
 * Dual-condition settlement (herdr-orch pattern):
 * 1. If the terminal exited, settle immediately (using report.json when present).
 * 2. If OSC 7501 reports `blocked`, surface a question to the host instead of forcing input.
 * 3. If OSC 7501 reports `error`, fail with screen tail.
 * 4. If BOTH report.json exists AND OSC 7501 reports `idle` or `done`, settle cleanly.
 * 5. If `done` was observed and the quiet grace window passed without report.json, fall back to screen tail.
 */
export function evaluateSettlement(input: SettlementInput): SettlementDecision {
  const { terminal, report, screenTail = "", idleGraceElapsed = false } = input;

  if (!terminal) {
    if (report) {
      return {
        kind: "finish",
        status: report.status === "completed" ? "completed" : "failed",
        output: report.output ?? report.summary ?? "",
        structured: report,
      };
    }
    return { kind: "fail", error: "Herdr terminal disappeared before writing a receipt", retryable: true };
  }

  if (terminal.state !== "live") {
    if (report) {
      return {
        kind: "finish",
        status: report.status === "completed" && (terminal.exitCode ?? 0) === 0 ? "completed" : "failed",
        output: report.output ?? report.summary ?? screenTail,
        structured: report,
      };
    }
    if ((terminal.exitCode ?? 0) === 0) {
      return {
        kind: "finish",
        status: "completed",
        output: screenTail.trim() || "Herdr terminal exited cleanly with code 0.",
      };
    }
    return {
      kind: "finish",
      status: "failed",
      output: screenTail.trim() || `Herdr terminal exited with code ${terminal.exitCode ?? "unknown"}.`,
    };
  }

  if (terminal.status === "blocked") {
    return {
      kind: "question",
      title: `Herdr terminal ${terminal.name ?? terminal.address} is blocked`,
      message:
        report?.blockedReason ??
        (screenTail.trim().slice(-1200) ||
          "Terminal reported OSC 7501 blocked status and needs human input."),
    };
  }

  if (terminal.status === "error") {
    return {
      kind: "fail",
      error: screenTail.trim().slice(-1200) || `Herdr terminal ${terminal.address} reported OSC 7501 error.`,
      retryable: false,
    };
  }

  if (report && (terminal.status === "idle" || terminal.status === "done")) {
    if (report.status === "blocked") {
      return {
        kind: "question",
        title: `Herdr worker ${terminal.name ?? terminal.address} requested input`,
        message: report.blockedReason ?? report.summary ?? report.output ?? "Worker reported blocked.",
      };
    }
    return {
      kind: "finish",
      status: report.status === "completed" ? "completed" : "failed",
      output: report.output ?? report.summary ?? "",
      structured: report,
    };
  }

  if (terminal.status === "done" && idleGraceElapsed) {
    return {
      kind: "finish",
      status: "completed",
      output: screenTail.trim() || "Herdr terminal reported done.",
    };
  }

  return { kind: "continue" };
}

export async function captureGitPorcelain(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFile("git", ["-C", cwd, "status", "--porcelain"], {
      timeout: 5_000,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

export async function verifyReadOnlyUnchanged(
  cwd: string,
  baselinePorcelain: string | null,
): Promise<{ ok: true } | { ok: false; diff: string }> {
  if (baselinePorcelain === null) return { ok: true };
  const after = await captureGitPorcelain(cwd);
  if (after === null || after === baselinePorcelain) return { ok: true };
  return { ok: false, diff: after };
}
