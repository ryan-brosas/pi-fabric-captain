import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FabricActionDescriptor, FabricInvocationContext } from "pi-fabric/protocol";
import { refuseFencedCwd } from "../herdr/spawn-fence.js";
import { driverHolder } from "./service/driver-lock.js";
import { type PiConfirm, startFromPi } from "./service/pi-start.js";
import type { StartDeps } from "./service/start.js";
import { CaptainStore } from "./store.js";
import type { CapsChange } from "./store-meter.js";

/**
 * Pi's mission controls (ADR 0001: Pi plans, watches, pauses and resumes; the service drives):
 * `start` installs and starts the repo's unit, `pause` and `resume` set the mission's status, which
 * the service reads every step, and `set_caps` changes the spend caps a cap card asks to raise.
 */
export const CONTROL_DESCRIPTORS: FabricActionDescriptor[] = [
  {
    name: "start",
    description:
      "Start a mission: run pre-flight, then install and start the repo's Captain service unit. The first start shows the unit and asks to confirm in the UI; with no UI it needs yes: true.",
    risk: "execute",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slug"],
      properties: {
        slug: { type: "string", minLength: 1 },
        repoRoot: { type: "string" },
        yes: { type: "boolean" },
      },
    },
  },
  {
    name: "pause",
    description:
      "Pause an active mission: the Captain service starts no new worker; running workers finish. Records who paused it and why.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slug"],
      properties: {
        slug: { type: "string", minLength: 1 },
        reason: { type: "string" },
        repoRoot: { type: "string" },
      },
    },
  },
  {
    name: "resume",
    description:
      "Resume a paused mission. A cap still reached pauses it again at the next step. If the service stopped while paused, start it again with captain.start.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slug"],
      properties: {
        slug: { type: "string", minLength: 1 },
        reason: { type: "string" },
        repoRoot: { type: "string" },
      },
    },
  },
  {
    name: "set_caps",
    description:
      "Raise (or lower) a mission's token, minute or dollar cap. Token and minute caps stay set. Does not resume a paused mission.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slug"],
      properties: {
        slug: { type: "string", minLength: 1 },
        tokenCap: { type: "integer", minimum: 1 },
        minuteCap: { type: "integer", minimum: 1 },
        dollarCap: { type: "number", minimum: 0 },
        repoRoot: { type: "string" },
      },
    },
  },
];

const CONTROL_NAMES = new Set(CONTROL_DESCRIPTORS.map((d) => d.name));

export const isControlAction = (name: string): boolean => CONTROL_NAMES.has(name);

/** Who acts from Pi, for events: `pi session <id>`, or `pi session` when the id is unknown. */
export function piActor(ctx: Partial<Pick<ExtensionContext, "sessionManager">> | undefined): string {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return id ? `pi session ${id}` : "pi session";
  } catch {
    return "pi session";
  }
}

/** The session's confirm dialog when it has a UI, wrapped in `humanWait` so the call's deadline pauses. */
function dialog(context: FabricInvocationContext): PiConfirm | undefined {
  const ext = context.extensionContext as Partial<ExtensionContext> | undefined;
  const ui = ext?.ui;
  if (ext?.hasUI !== true || typeof ui?.confirm !== "function") return undefined;
  const ask: PiConfirm = (title, message) => ui.confirm(title, message);
  const wait = context.humanWait;
  return wait ? (title, message) => wait(() => ask(title, message)) : ask;
}

const text = (v: unknown, fallback: string) => (typeof v === "string" && v.trim() !== "" ? v : fallback);

/** Pauses an active mission for Pi; the stored reason names who. */
export function pauseFromPi(store: CaptainStore, slug: string, by: string, reason: string, at = Date.now()) {
  const mission = store.getMission(slug);
  if (!mission) throw new Error(`Unknown mission: ${slug}`);
  const why = `Paused from Pi by ${by}: ${reason}`;
  const paused = store.meter.pause(slug, "pi", why, at, by);
  const status = store.getMission(slug)?.status ?? mission.status;
  const message = paused
    ? `paused ${slug}: the service starts no new worker; running workers finish`
    : `mission ${slug} is ${status}, not active; nothing to pause`;
  return { paused, status, message, pause: store.meter.lastPause(slug) };
}

/** Resumes a paused mission for Pi. */
export function resumeFromPi(store: CaptainStore, slug: string, by: string, reason: string, at = Date.now()) {
  const mission = store.getMission(slug);
  if (!mission) throw new Error(`Unknown mission: ${slug}`);
  const resumed = store.meter.resume(slug, by, reason, at);
  const status = store.getMission(slug)?.status ?? mission.status;
  const message = resumed
    ? `resumed ${slug}; a cap still reached pauses it again at the next step. ${whoDrives(store.repoRoot, slug)}`
    : `mission ${slug} is ${status}, not paused; nothing to resume`;
  return { resumed, status, message };
}

/**
 * Resume never starts the unit. While a foreground `run` holds the repo's driver lock, say that it drives
 * the repo (and picks the change up when it drives this mission); otherwise how to start the service.
 */
function whoDrives(repoRoot: string, slug: string): string {
  const driver = driverHolder(repoRoot);
  if (driver && !driver.unit) {
    const tail =
      driver.slug === slug
        ? "it picks this up at its next step"
        : `it drives only ${driver.slug ? `mission ${driver.slug}` : "its own mission"}; start ${slug} once it ends`;
    return `A manual Captain run (pid ${driver.pid}) drives this repo: ${tail}.`;
  }
  return `If its service stopped while paused, start it again (captain.start or /captain start ${slug}).`;
}

function capsChange(args: Record<string, unknown>): CapsChange {
  const change: CapsChange = {};
  if (args.tokenCap !== undefined) change.tokens = args.tokenCap as number;
  if (args.minuteCap !== undefined) change.minutes = args.minuteCap as number;
  if (args.dollarCap !== undefined) {
    if (typeof args.dollarCap !== "number") throw new RangeError("dollarCap must be a number");
    if (args.dollarCap < 0) throw new RangeError(`dollarCap must be at least 0, got ${args.dollarCap}`);
    change.dollarCents = Math.round(args.dollarCap * 100);
  }
  if (Object.keys(change).length === 0) throw new Error("set_caps needs tokenCap, minuteCap or dollarCap");
  return change;
}

/**
 * Refuses a Captain control from a cwd at or under a `.herdr-spawn-fence`: a Captain worker's own session
 * or shell (slice worktrees sit under `.pi/captains/`). Pi's controls and the CLI's `start` and `run` share
 * this message.
 */
export function refuseMissionFolder(cwd: string): void {
  try {
    refuseFencedCwd(cwd);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`Captain controls are refused inside a Captain mission folder (${why})`);
  }
}

/**
 * The caller guard for every control action: a session whose cwd sits at or under a `.herdr-spawn-fence`
 * (a Captain worker's own session; slice worktrees sit under `.pi/captains/`) is refused, and so is a
 * repoRoot other than the git toplevel of the caller's cwd. Returns that toplevel. It stops a worker's own
 * session only: a child agent the worker spawns with its cwd in the main repo passes, and so do the CLI
 * (whose `start` and `run` check only the process cwd) and the store from bash, since they run as the same user.
 */
export function controlRoot(cwd: string, repoRoot: string | undefined): string {
  refuseMissionFolder(cwd);
  let top: string;
  try {
    top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  } catch {
    throw new Error(`Captain controls need a git repo: ${cwd} is not inside one`);
  }
  const real = (p: string) => (fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p));
  if (repoRoot !== undefined && real(path.resolve(cwd, repoRoot)) !== real(top))
    throw new Error(
      `repoRoot ${repoRoot} is not this session's repo (${top}); Captain controls act only on it`,
    );
  return real(top);
}

/** Whether `repoRoot` already holds a Captain store; pause, resume and set_caps never create one. */
export const hasStore = (repoRoot: string): boolean =>
  fs.existsSync(path.join(repoRoot, ".pi", "captains", "captain.sqlite"));

/** Runs one control action from Pi. `startOverrides` is the test seam for `start`. */
export async function invokeControl(
  actionName: string,
  args: Record<string, unknown>,
  context: FabricInvocationContext,
  startOverrides?: Partial<StartDeps>,
): Promise<unknown> {
  const slug = text(args.slug, "");
  if (slug === "") throw new Error(`captain.${actionName} needs a slug`);
  const given = typeof args.repoRoot === "string" && args.repoRoot !== "" ? args.repoRoot : undefined;
  const repoRoot = controlRoot(context.cwd, given);
  if (actionName === "start") {
    return startFromPi({
      repo: repoRoot,
      slug,
      yes: args.yes === true,
      confirm: dialog(context),
      overrides: startOverrides,
    });
  }
  const by = piActor(context.extensionContext as Partial<ExtensionContext> | undefined);
  if (!hasStore(repoRoot)) throw new Error(`No Captain store in ${repoRoot}: nothing to ${actionName}`);
  const store = new CaptainStore(repoRoot);
  try {
    if (actionName === "pause") return pauseFromPi(store, slug, by, text(args.reason, "no reason given"));
    if (actionName === "resume") return resumeFromPi(store, slug, by, text(args.reason, "no reason given"));
    if (actionName === "set_caps") {
      const caps = store.meter.setCaps(slug, capsChange(args), by, Date.now());
      const paused = store.getMission(slug)?.status === "paused";
      const message = paused
        ? `caps set for ${slug}; it is still paused: resume it with captain.resume`
        : `caps set for ${slug}`;
      return { caps, message };
    }
    throw new Error(`Unknown captain action: ${actionName}`);
  } finally {
    store.close();
  }
}
