import { execFile as execFileCb, spawn } from "node:child_process";
import { promisify } from "node:util";
import type {
  HerdrClient,
  HerdrEvent,
  HerdrRunOptions,
  HerdrRunResult,
  HerdrStatus,
  HerdrSubscribeOptions,
  HerdrTerminalInfo,
} from "./types.js";

const execFile = promisify(execFileCb);

export interface CliHerdrClientOptions {
  hcBin?: string;
  herdrAppBin?: string;
  env?: NodeJS.ProcessEnv;
  defaultTimeoutMs?: number;
}

const VALID_STATUSES = new Set<string>(["working", "idle", "done", "blocked", "error"]);

/**
 * hc reports a status as a Status object, `{"state":"done",...}` (`hc get --json`, hc 0.1.23), and older
 * shapes as a bare string; both read as the same word.
 */
function normalizeStatus(raw: unknown): HerdrStatus {
  const value = typeof raw === "string" ? raw : asRecord(raw).state;
  if (typeof value !== "string") return null;
  const lowered = value.toLowerCase();
  return VALID_STATUSES.has(lowered) ? (lowered as HerdrStatus) : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseJsonSafe(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function parseTerminalInfo(raw: unknown): HerdrTerminalInfo {
  const obj = asRecord(raw);
  const firstMsg = asRecord(obj.first_message);
  const foreground = asRecord(obj.foreground);
  const rawLabels = asRecord(obj.labels);
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawLabels)) {
    if (typeof v === "string") labels[k] = v;
  }
  const address =
    typeof obj.address === "string"
      ? obj.address
      : typeof obj.id === "string"
        ? obj.id
        : typeof obj.terminal === "string"
          ? obj.terminal
          : "";
  const id = typeof obj.id === "string" ? obj.id : address;
  const name = typeof obj.name === "string" ? obj.name : undefined;
  const state = typeof obj.state === "string" ? obj.state : obj.alive === false ? "exited" : "live";
  const status = normalizeStatus(obj.status ?? asRecord(obj.agent).status);
  const cwd =
    typeof foreground.cwd === "string" ? foreground.cwd : typeof obj.cwd === "string" ? obj.cwd : undefined;
  const exitCode =
    typeof obj.exit_code === "number" ? obj.exit_code : typeof obj.code === "number" ? obj.code : null;
  const firstMessageSent = typeof firstMsg.sent === "boolean" ? firstMsg.sent : undefined;
  const argv =
    Array.isArray(obj.argv) && obj.argv.every((a) => typeof a === "string")
      ? (obj.argv as string[])
      : undefined;
  const firstMessageReason = typeof firstMsg.reason === "string" ? firstMsg.reason : undefined;
  const template = typeof obj.template === "string" ? obj.template : obj.template === null ? null : undefined;

  return {
    address,
    id,
    name,
    state,
    status,
    labels,
    cwd,
    firstMessageSent,
    firstMessageReason,
    exitCode,
    ...(argv ? { argv } : {}),
    ...(template !== undefined ? { template } : {}),
  };
}

export class CliHerdrClient implements HerdrClient {
  private readonly hcBin: string;
  private readonly herdrAppBin: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly defaultTimeoutMs: number;

  constructor(options: CliHerdrClientOptions = {}) {
    this.hcBin = options.hcBin ?? "hc";
    this.herdrAppBin = options.herdrAppBin ?? "herdr-app";
    this.env = { ...process.env, ...options.env };
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
  }

  private async execHc(args: string[], timeoutMs = this.defaultTimeoutMs): Promise<string> {
    try {
      const { stdout } = await execFile(this.hcBin, args, {
        env: this.env,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      });
      return stdout;
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string; code?: number | string };
      const detail = (e.stderr || e.stdout || e.message || String(err)).trim();
      throw new Error(`hc ${args[0] ?? ""} failed (code ${e.code ?? "?"}): ${detail}`);
    }
  }

  async run(options: HerdrRunOptions): Promise<HerdrRunResult> {
    const args = ["run", "--json"];
    if (options.background !== false) args.push("--bg");
    if (options.keep) args.push("--keep");
    if (options.outliveParent) args.push("--outlive-parent");
    if (options.noParent) args.push("--no-parent");
    if (options.noNotify) args.push("--no-notify");
    if (options.name) args.push("--name", options.name);
    if (options.cwd) args.push("--cwd", options.cwd);
    if (options.machine) args.push("--on", options.machine);
    if (options.timeoutSec !== undefined) args.push("--timeout", String(options.timeoutSec));
    if (options.labels) {
      for (const [k, v] of Object.entries(options.labels)) {
        args.push("--label", `${k}=${v}`);
      }
    }
    args.push(...options.argv);

    const stdout = await this.execHc(
      args,
      Math.max(this.defaultTimeoutMs, (options.timeoutSec ?? 30) * 1000 + 10_000),
    );
    const parsed = asRecord(parseJsonSafe(stdout));
    const terminalRaw = parsed.terminal ? parsed.terminal : parsed;
    const info = parseTerminalInfo(terminalRaw);
    const firstMsg = asRecord(parsed.first_message ?? asRecord(terminalRaw).first_message);
    const address =
      info.address ||
      (typeof parsed.address === "string" ? parsed.address : "") ||
      (options.machine && options.name ? `${options.machine}/${options.name}` : (options.name ?? ""));

    return {
      address,
      id: info.id || address,
      name: info.name ?? options.name,
      firstMessageSent: typeof firstMsg.sent === "boolean" ? firstMsg.sent : info.firstMessageSent,
      firstMessageReason: typeof firstMsg.reason === "string" ? firstMsg.reason : info.firstMessageReason,
      raw: parsed,
    };
  }

  async get(target: string): Promise<HerdrTerminalInfo | null> {
    try {
      const stdout = await this.execHc(["get", "--json", target]);
      const parsed = parseJsonSafe(stdout);
      if (!parsed) return null;
      const obj = asRecord(parsed);
      return parseTerminalInfo(obj.terminal ?? obj);
    } catch (err) {
      const msg = String(err);
      if (msg.includes("not_found") || msg.includes("code 3")) return null;
      throw err;
    }
  }

  async ls(options?: { all?: boolean; labels?: Record<string, string> }): Promise<HerdrTerminalInfo[]> {
    const args = ["ls", "--json"];
    if (options?.all) args.push("--all");
    if (options?.labels) {
      for (const [k, v] of Object.entries(options.labels)) {
        args.push("--label", `${k}=${v}`);
      }
    }
    const stdout = await this.execHc(args);
    const parsed = parseJsonSafe(stdout);
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(asRecord(parsed).terminals)
        ? (asRecord(parsed).terminals as unknown[])
        : [];
    return items.map(parseTerminalInfo);
  }

  async read(target: string, lines = 120): Promise<string> {
    return await this.execHc(["read", target, "--lines", String(lines)]);
  }

  async send(target: string, text: string, options?: { ifStatus?: "idle" | "working" }): Promise<void> {
    const args = ["send"];
    if (options?.ifStatus) args.push("--if", options.ifStatus);
    args.push(target, text);
    await this.execHc(args);
  }

  async interrupt(target: string): Promise<void> {
    await this.execHc(["interrupt", target]);
  }

  async keys(target: string, keys: string[]): Promise<void> {
    await this.execHc(["keys", target, ...keys]);
  }

  async kill(target: string): Promise<void> {
    try {
      await this.execHc(["kill", target]);
    } catch (err) {
      const msg = String(err);
      if (
        msg.includes("not_found") ||
        msg.includes("finished") ||
        msg.includes("code 3") ||
        msg.includes("code 11")
      ) {
        return;
      }
      throw err;
    }
  }

  async rm(target: string): Promise<void> {
    try {
      await this.execHc(["rm", target]);
    } catch (err) {
      const msg = String(err);
      if (msg.includes("not_found") || msg.includes("code 3")) return;
      throw err;
    }
  }

  async label(target: string, labels: Record<string, string>): Promise<void> {
    const pairs = Object.entries(labels).map(([k, v]) => `${k}=${v}`);
    if (pairs.length === 0) return;
    await this.execHc(["label", target, ...pairs]);
  }

  async templates(): Promise<Array<{ name: string; command: string; description: string }>> {
    const stdout = await this.execHc(["templates", "--json"]);
    const parsed = asRecord(parseJsonSafe(stdout));
    const list = Array.isArray(parsed.templates) ? parsed.templates : [];
    return list
      .map((item) => {
        const obj = asRecord(item);
        return {
          name: String(obj.name ?? ""),
          command: String(obj.command ?? ""),
          description: String(obj.description ?? ""),
        };
      })
      .filter((t) => t.name.length > 0);
  }

  async machines(): Promise<Array<{ name: string; status: string }>> {
    const stdout = await this.execHc(["machine", "ls", "--json"]);
    const parsed = parseJsonSafe(stdout);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(asRecord(parsed).machines)
        ? (asRecord(parsed).machines as unknown[])
        : [];
    return list
      .map((item) => {
        const obj = asRecord(item);
        return {
          name: String(obj.name ?? ""),
          status: String(obj.status ?? obj.state ?? "unknown"),
        };
      })
      .filter((m) => m.name.length > 0);
  }

  subscribeEvents(options: HerdrSubscribeOptions): () => void {
    const args = ["events", "--json"];
    if (options.terminal) args.push("--terminal", options.terminal);
    if (options.labels) {
      for (const [k, v] of Object.entries(options.labels)) {
        args.push("--label", `${k}=${v}`);
      }
    }
    const child = spawn(this.hcBin, args, {
      env: this.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let buffer = "";
    const handleLine = (line: string) => {
      const parsed = parseJsonSafe(line);
      if (!parsed || typeof parsed !== "object") return;
      // hc 0.1.23 lines: {"jsonrpc":"2.0","method":"event","params":{"type","terminal","seq","data"}}.
      const outer = asRecord(parsed);
      const params = asRecord(outer.params);
      const obj = outer.method === "event" ? { ...asRecord(params.data), ...params } : outer;
      const terminalObj = asRecord(obj.terminal);
      const event: HerdrEvent = {
        type: String(obj.type ?? obj.event ?? obj.kind ?? "update"),
        address:
          typeof obj.address === "string"
            ? obj.address
            : typeof terminalObj.address === "string"
              ? terminalObj.address
              : typeof obj.terminal === "string"
                ? obj.terminal
                : undefined,
        status: normalizeStatus(obj.status ?? terminalObj.status),
        state:
          typeof obj.state === "string"
            ? obj.state
            : typeof terminalObj.state === "string"
              ? terminalObj.state
              : undefined,
        raw: outer,
      };
      options.onEvent(event);
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) handleLine(line);
        idx = buffer.indexOf("\n");
      }
      // A line that never ends is dropped, so the buffer stays bounded.
      if (buffer.length > 1024 * 1024) buffer = "";
    });

    child.on("error", (err) => {
      options.onError?.(err);
    });

    const stop = () => {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    };

    if (options.signal) {
      if (options.signal.aborted) {
        stop();
      } else {
        options.signal.addEventListener("abort", stop, { once: true });
      }
    }

    return stop;
  }

  async appCommand(command: string, payload?: Record<string, unknown>): Promise<string> {
    const args = ["do", command];
    if (payload && Object.keys(payload).length > 0) {
      args.push(JSON.stringify(payload));
    }
    const { stdout } = await execFile(this.herdrAppBin, args, {
      env: this.env,
      timeout: 10_000,
    });
    return stdout.trim();
  }
}
