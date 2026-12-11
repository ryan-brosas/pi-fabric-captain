import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { type GroupLimits, runInGroup } from "./process-group.js";
import type { CommandReceipt } from "./types.js";

/** The verify commands a slice runs (`WORKFLOW.md`'s checks or the repo's own), and how each runs. */

export function parseWorkflowChecks(workflowMdPath: string): string[] {
  if (!fs.existsSync(workflowMdPath)) return [];
  const lines = fs.readFileSync(workflowMdPath, "utf8").split(/\r?\n/);
  const cmds: string[] = [];
  let inChecks = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^##\s+checks\b/i.test(line)) {
      inChecks = true;
      continue;
    }
    if (inChecks && line.startsWith("## ")) {
      break;
    }
    if (!inChecks || !line || line.startsWith("#")) continue;
    const stripped = line
      .replace(/^[-*]\s+/, "")
      .replace(/^`(.+)`$/, "$1")
      .trim();
    if (stripped) cmds.push(stripped);
  }
  return cmds;
}

export function detectRepoTestCommands(cwd: string, workflowMdPath?: string): string[] {
  if (workflowMdPath) {
    const custom = parseWorkflowChecks(workflowMdPath);
    if (custom.length > 0) return custom;
  }

  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts ?? {};
      const runner = fs.existsSync(path.join(cwd, "bun.lock")) ? "bun run" : "npm run";
      const cmds: string[] = [];
      if (scripts.typecheck) cmds.push(`${runner} typecheck`);
      if (scripts.test && !scripts.test.includes("no test specified")) cmds.push(`${runner} test`);
      if (cmds.length > 0) return cmds;
    } catch {
      // Ignore malformed package.json
    }
  }
  if (fs.existsSync(path.join(cwd, "Cargo.toml"))) return ["cargo test"];
  if (fs.existsSync(path.join(cwd, "go.mod"))) return ["go test ./..."];
  if (fs.existsSync(path.join(cwd, "pyproject.toml"))) return ["pytest"];
  return [];
}

export function runShellReceipt(cwd: string, cmd: string, logPath: string): CommandReceipt {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const started = Date.now();
  const res = spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const durationMs = Date.now() - started;
  const exitCode = res.status ?? 1;
  const body = [
    `COMMAND: ${cmd}`,
    `CWD: ${cwd}`,
    `DURATION_MS: ${durationMs}`,
    `EXIT_CODE: ${exitCode}`,
    "--- STDOUT ---",
    res.stdout ?? "",
    "--- STDERR ---",
    res.stderr ?? "",
  ].join("\n");
  fs.writeFileSync(logPath, body, "utf8");
  return { cmd, exitCode, logPath, durationMs };
}

/** Each verify command's bound (spec: a hung verify must not hang the service). Default 20 minutes. */
export const VERIFY_TIMEOUT_MS = 1_200_000;
export const VERIFY_LIMITS: GroupLimits = {
  timeoutMs: VERIFY_TIMEOUT_MS,
  killGraceMs: 5_000,
  maxOutputBytes: 16 * 1024 * 1024,
};

/**
 * Runs one verify command in its own process group (`runInGroup`), bounded by `limits`: past the timeout
 * or the output cap the group is killed and the command fails with `reason`.
 */
export async function runVerifyCommand(
  cwd: string,
  cmd: string,
  logPath: string,
  limits: GroupLimits,
): Promise<CommandReceipt> {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const started = Date.now();
  const r = await runInGroup({ argv: ["sh", "-c", cmd], cwd, env: process.env }, limits);
  const durationMs = Date.now() - started;
  const exitCode = r.stopped ? 1 : (r.exitCode ?? 1);
  // `exitCode` is 1 for a signal too; `reason` says which, so a receipt never reads a bare "exited 1".
  const reason = r.stopped ?? (r.signal ? `killed by ${r.signal}` : null);
  const head = [`COMMAND: ${cmd}`, `CWD: ${cwd}`, `DURATION_MS: ${durationMs}`, `EXIT_CODE: ${exitCode}`];
  const body = [...head, `STOPPED: ${reason ?? "no"}`, "--- OUTPUT ---", r.output].join("\n");
  fs.writeFileSync(logPath, body, "utf8");
  return { cmd, exitCode, reason, logPath, durationMs };
}
