import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type CommandRunner, firstLine } from "./exec.js";
import { RUN_EXIT, type UnitEnv } from "./types.js";

export const UNIT_TEMPLATE = "pi-fabric-captain@.service";

/** `pi-fabric-captain@<escaped repo path>.service`, escaped by `systemd-escape --path`. */
export function unitName(repoRoot: string, run: CommandRunner): string {
  const r = run("systemd-escape", ["--path", `--template=${UNIT_TEMPLATE}`, repoRoot]);
  if (r.status !== 0) throw new Error(`systemd-escape failed for ${repoRoot}: ${firstLine(r)}`);
  return r.stdout.trim();
}

export interface UnitSpec {
  repoRoot: string;
  /** The pinned `node` that runs the release's CLI. */
  node: string;
  /** The release snapshot folder; the unit runs `<releaseDir>/dist/cli.js` from there. */
  releaseDir: string;
  env: UnitEnv;
  /**
   * The unit's own name. `run` gets `--unit <name>` and no slug: it drives every mission of the repo
   * (ADR 0001) and disables the unit once none is unfinished; and `--interval` `BACKUP_INTERVAL_SEC`:
   * worker events wake it sooner.
   */
  unit: string;
}

/** Seconds between steps under the unit when no worker event wakes it first (plan: a 60 s backup timer). */
export const BACKUP_INTERVAL_SEC = 60;

function noNewline(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error(`unit value holds a newline: ${JSON.stringify(value)}`);
  return value;
}

/** Seconds between restarts. */
export const RESTART_SEC = 30;

/** More than `burst` starts within `intervalSec` stops the unit; RESTART_SEC must let that happen. */
export const START_LIMIT = { intervalSec: 1800, burst: 5 } as const;

/** A path setting: `%` would start a systemd specifier. */
const plain = (value: string): string => noNewline(value).replace(/%/g, "%%");

/** One double-quoted word for `ExecStart=` or `Environment=`. */
const quoted = (value: string): string =>
  `"${noNewline(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

/**
 * One `ExecStart=` argument: systemd also expands `$VAR` there, so `$` becomes `$$`. Not for the
 * executable itself: systemd never unescapes `$$` in that word, so it stays `quoted`.
 */
const execWord = (value: string): string => quoted(value).replace(/\$/g, "$$$$");

/**
 * The unit file text. It pins `PATH`, loads the optional env file, and runs the release snapshot,
 * never the repo checkout. It restarts after any failure (a crash exits `RUN_EXIT.error`, a kill is a
 * signal) but not after `run` exits `RUN_EXIT.blocked` on a blocked slice or `RUN_EXIT.paused` on a paused
 * mission, which would only loop.
 * An error that repeats fast stops the unit: more than `START_LIMIT.burst` starts within
 * `START_LIMIT.intervalSec` trips systemd's start limit, so a run that fails in under about 360 s
 * (1800 s / 5) stops after the sixth start. A run that lasts longer before each failure keeps restarting.
 * `run` gets the env file's path as `--env-file`, so it checks the file the unit loads, not a path it
 * would recompute from an `XDG_CONFIG_HOME` that the env file itself may set. `ExecStart` names no
 * mission, so starting another mission of the repo leaves the unit text as it is.
 */
export function renderUnit(spec: UnitSpec): string {
  const cli = path.join(spec.releaseDir, "dist", "cli.js");
  const exec = [
    quoted(spec.node),
    ...[
      cli,
      "run",
      "--unit",
      spec.unit,
      "--interval",
      String(BACKUP_INTERVAL_SEC),
      "--env-file",
      spec.env.envFile,
      spec.repoRoot,
    ].map(execWord),
  ].join(" ");
  return [
    "# Written by pi-fabric-captain start; the next start overwrites edits.",
    "[Unit]",
    `Description=${plain(`pi-fabric-captain for ${spec.repoRoot}`)}`,
    `StartLimitIntervalSec=${START_LIMIT.intervalSec}`,
    `StartLimitBurst=${START_LIMIT.burst}`,
    "",
    "[Service]",
    "Type=exec",
    `WorkingDirectory=${plain(spec.env.workingDirectory)}`,
    `Environment=${quoted(`PATH=${spec.env.pathEnv}`)}`,
    `EnvironmentFile=-${plain(spec.env.envFile)}`,
    `ExecStart=${exec}`,
    "Restart=on-failure",
    `RestartPreventExitStatus=${RUN_EXIT.blocked} ${RUN_EXIT.paused}`,
    `RestartSec=${RESTART_SEC}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/**
 * The mission a unit from 4.5a drives: its `ExecStart` ran `run [--flag <value>]... <repo> <slug>`. Null for
 * the current unit (`run --unit <name> ... <repo>`, no slug) or text with no such `ExecStart`. `start` reads it
 * before it rewrites an old unit, because that unit wrote no `mission.started` for its mission (re-check MF1).
 */
export function unitSlug(text: string): string | null {
  const exec = /^ExecStart=(.*)$/m.exec(text)?.[1];
  if (exec === undefined) return null;
  const words = [...exec.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
    (m[1] ?? "").replace(/\$\$/g, "$").replace(/%%/g, "%").replace(/\\(.)/g, "$1"),
  );
  const at = words.indexOf("run");
  if (at < 0) return null;
  let i = at + 1;
  while (words[i]?.startsWith("--")) i += 2;
  const positional = words.slice(i);
  return positional.length === 2 ? (positional[1] ?? null) : null;
}

/** `systemd-analyze --user verify` on the text, written to a temp folder. Null when it passes. */
export function verifyUnit(name: string, text: string, run: CommandRunner): string | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-unit-"));
  try {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text, "utf8");
    const r = run("systemd-analyze", ["--user", "verify", file]);
    return r.status === 0 ? null : `${r.stderr}${r.stdout}`.trim() || `exit ${r.status}`;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
