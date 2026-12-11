import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { DecisionCard, MissionRecord } from "./types.js";

/**
 * Where the notify command is configured: an environment variable, set in the env file the unit loads
 * (`~/.config/pi-fabric-captain/env`, which you maintain and Captain never writes) or in a foreground
 * shell. Its value is a JSON list of strings, the argv the card's id and title are appended to, or `off`.
 * Unset: the default below.
 */
export const NOTIFY_ENV = "PI_FABRIC_CAPTAIN_NOTIFY";

/** How long a notify command may run before it is killed and logged as timed out. */
export const NOTIFY_TIMEOUT_MS = 10_000;

/** The programs the default notification runs, which `start` pins into the unit's PATH when found. */
export const NOTIFY_TOOLS = [
  "omarchy-notification-send",
  "omarchy-launch-terminal-herdr",
  "notify-send",
  "herdr-app",
] as const;

export interface NotifyOutcome {
  ok: boolean;
  /** The argv run, or tried. Empty when nothing ran. */
  command: string[];
  reason?: string;
}

/** Runs the notify command for one card. It never answers a card. */
export type Notifier = (card: DecisionCard, mission: MissionRecord) => Promise<NotifyOutcome>;

/** Runs one argv without a shell, killed after `timeoutMs`. */
export type NotifyExec = (
  argv: readonly string[],
  timeoutMs: number,
) => Promise<{ code: number | null; timedOut: boolean; error?: string; stderr: string }>;

/** The first executable `name` on `pathEnv` (absolute folders only), or null. An absolute name is checked as is. */
export function findOnPath(name: string, pathEnv: string | undefined): string | null {
  const candidates = path.isAbsolute(name)
    ? [name]
    : (pathEnv ?? "")
        .split(path.delimiter)
        .filter((d) => path.isAbsolute(d))
        .map((d) => path.join(d, name));
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      if (fs.statSync(c).isFile()) return c;
    } catch {}
  }
  return null;
}

/** A terminal address safe to pass as one word: no spaces or shell-meaningful characters. */
const SAFE_ADDRESS = /^[A-Za-z0-9._:@/-]{1,200}$/;

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 3)}...`);

export function cardTitle(card: DecisionCard, mission: Pick<MissionRecord, "slug">): string {
  return clip(`Captain ${mission.slug}: ${card.title}`, 200);
}

function cardBody(card: DecisionCard, mission: Pick<MissionRecord, "slug" | "repoRoot">): string {
  const ids = card.options.map((o) => o.id).join("|");
  const how = `pi-fabric-captain cards answer ${mission.repoRoot} ${mission.slug} ${card.id} --option ${ids}`;
  return `${clip(card.summary, 1500)}\nCard ${card.id}: ${how}`;
}

/**
 * The default argv: `omarchy-notification-send -u critical --sticky <title> <body>` with **Open**
 * (`omarchy-launch-terminal-herdr`) and **Keep** (`herdr-app do terminal.keep` on the blocked worker's
 * terminal; `hc` has no command that brings a terminal into view, so Keep falls back to Open when there
 * is no terminal or no `herdr-app`). Without omarchy: `notify-send -u critical`. Untrusted text (title,
 * body) goes only in the headline and description positions; action words are Captain's own.
 */
export function defaultArgv(
  card: DecisionCard,
  mission: MissionRecord,
  pathEnv: string | undefined,
): string[] | string {
  const title = cardTitle(card, mission);
  const body = cardBody(card, mission);
  const omarchy = findOnPath("omarchy-notification-send", pathEnv);
  if (omarchy) {
    const open = findOnPath("omarchy-launch-terminal-herdr", pathEnv);
    const herdr = findOnPath("herdr-app", pathEnv);
    const terminal =
      card.terminalAddress && SAFE_ADDRESS.test(card.terminalAddress) ? card.terminalAddress : null;
    const keep =
      herdr && terminal
        ? [herdr, "do", "terminal.keep", JSON.stringify({ terminal, place: "right" })]
        : open
          ? [open]
          : null;
    const actions = [
      ...(open ? ["--action", "Open", open] : []),
      ...(keep ? ["--action", "Keep", ...keep] : []),
    ];
    return [omarchy, "-u", "critical", "--sticky", title, body, ...actions];
  }
  const notifySend = findOnPath("notify-send", pathEnv);
  if (notifySend) return [notifySend, "-u", "critical", "-a", "pi-fabric-captain", "--", title, body];
  return "no notify tool on PATH: omarchy-notification-send and notify-send are both missing";
}

/** The argv `PI_FABRIC_CAPTAIN_NOTIFY` asks for: null when unset, `off`, or a reason it is invalid. */
export function configuredArgv(value: string | undefined): string[] | null | "off" | { invalid: string } {
  if (value === undefined || value.trim() === "") return null;
  if (value.trim() === "off") return "off";
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((x) => typeof x === "string" && x !== ""))
      return parsed as string[];
  } catch {}
  return { invalid: `${NOTIFY_ENV} must be a JSON list of strings or off, got ${clip(value, 100)}` };
}

export const spawnNotify: NotifyExec = (argv, timeoutMs) =>
  new Promise((resolve) => {
    const [file, ...args] = argv as string[];
    let stderr = "";
    let done = false;
    const finish = (r: { code: number | null; timedOut: boolean; error?: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ...r, stderr: stderr.slice(0, 500) });
    };
    const child = spawn(file as string, args, { stdio: ["ignore", "ignore", "pipe"], shell: false });
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < 4096) stderr += d.toString("utf8");
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, timedOut: true });
    }, timeoutMs);
    child.on("error", (err) => finish({ code: null, timedOut: false, error: err.message }));
    // "exit", not "close": a grandchild that keeps stderr open must not hold the step.
    child.on("exit", (code) => finish({ code, timedOut: false }));
  });

export interface NotifierDeps {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  exec?: NotifyExec;
}

/** The notifier the service runs: `PI_FABRIC_CAPTAIN_NOTIFY`, or the default with its fallback. */
export function commandNotifier(deps: NotifierDeps = {}): Notifier {
  const env = deps.env ?? process.env;
  const exec = deps.exec ?? spawnNotify;
  const timeoutMs = deps.timeoutMs ?? NOTIFY_TIMEOUT_MS;
  return async (card, mission) => {
    const configured = configuredArgv(env[NOTIFY_ENV]);
    if (configured === "off") return { ok: true, command: [], reason: `${NOTIFY_ENV}=off` };
    if (configured !== null && !Array.isArray(configured))
      return { ok: false, command: [], reason: configured.invalid };
    let argv: string[];
    if (Array.isArray(configured)) {
      const [name, ...rest] = configured as [string, ...string[]];
      const file = findOnPath(name, env.PATH);
      if (!file) return { ok: false, command: configured, reason: `notify command ${name} is not on PATH` };
      argv = [file, ...rest, card.id, cardTitle(card, mission)];
    } else {
      const d = defaultArgv(card, mission, env.PATH);
      if (typeof d === "string") return { ok: false, command: [], reason: d };
      argv = d;
    }
    const r = await exec(argv, timeoutMs);
    if (r.timedOut) return { ok: false, command: argv, reason: `timed out after ${timeoutMs} ms` };
    if (r.error) return { ok: false, command: argv, reason: r.error };
    if (r.code !== 0)
      return { ok: false, command: argv, reason: `exit ${r.code}${r.stderr ? `: ${r.stderr.trim()}` : ""}` };
    return { ok: true, command: argv };
  };
}
