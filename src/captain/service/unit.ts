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
  slug: string;
  /** The pinned `node` that runs the release's CLI. */
  node: string;
  /** The release snapshot folder; the unit runs `<releaseDir>/dist/cli.js` from there. */
  releaseDir: string;
  env: UnitEnv;
}

function noNewline(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error(`unit value holds a newline: ${JSON.stringify(value)}`);
  return value;
}

/** A path setting: `%` would start a systemd specifier. */
const plain = (value: string): string => noNewline(value).replace(/%/g, "%%");

/** One double-quoted word for `ExecStart=` or `Environment=`. */
const quoted = (value: string): string =>
  `"${noNewline(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

/** One `ExecStart=` word: systemd also expands `$VAR` there, so `$` becomes `$$`. */
const execWord = (value: string): string => quoted(value).replace(/\$/g, "$$$$");

/**
 * The unit file text. It pins `PATH`, loads the optional env file, and runs the release snapshot,
 * never the repo checkout. It restarts after any failure (a crash exits `RUN_EXIT.error`, a kill is a
 * signal) but not after `run` exits `RUN_EXIT.blocked` on a blocked slice, which would only loop.
 */
export function renderUnit(spec: UnitSpec): string {
  const cli = path.join(spec.releaseDir, "dist", "cli.js");
  const exec = [spec.node, cli, "run", spec.repoRoot, spec.slug].map(execWord).join(" ");
  return [
    "# Written by pi-fabric-captain start; the next start overwrites edits.",
    "[Unit]",
    `Description=${plain(`pi-fabric-captain for ${spec.repoRoot}`)}`,
    "",
    "[Service]",
    "Type=exec",
    `WorkingDirectory=${plain(spec.env.workingDirectory)}`,
    `Environment=${quoted(`PATH=${spec.env.pathEnv}`)}`,
    `EnvironmentFile=-${plain(spec.env.envFile)}`,
    `ExecStart=${exec}`,
    "Restart=on-failure",
    `RestartPreventExitStatus=${RUN_EXIT.blocked}`,
    "RestartSec=30",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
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
