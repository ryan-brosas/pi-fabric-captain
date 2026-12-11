import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PI_SETTLE_MS } from "./driver-lock.js";
import { runCommand } from "./exec.js";
import { defaultServicePaths } from "./paths.js";
import { type StartDeps, type StartResult, startMission } from "./start.js";
import type { Refusal } from "./types.js";

/** The package whose `dist/` becomes the release: three folders up from `<src|dist>/captain/service/`. */
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** A Pi confirm dialog: a title and the text to show above the yes/no buttons. */
export type PiConfirm = (title: string, message: string) => Promise<boolean>;

export interface PiStartInput {
  repo: string;
  slug: string;
  /** Install a new or changed unit without asking. Used only when there is no UI (`confirm` absent). */
  yes: boolean;
  /** How `yes` is spelled in a not-confirmed refusal. Default: `yes: true` (captain.start). */
  yesName?: string;
  /** The session's confirm dialog, when it has a UI. Then start always asks, whatever `yes` says. */
  confirm?: PiConfirm;
  /** Test seam, like `CliDeps.start`: paths, runner, PATH and package root. */
  overrides?: Partial<StartDeps>;
}

export interface PiStartOutcome {
  started: boolean;
  /** `StartResult.code`: 0 started, 1 refused or not confirmed, 2 usage or run error. */
  code: StartResult["code"];
  refusals: Refusal[];
  /** Every line start printed: the unit shown, what it moved, and each refusal. */
  output: string[];
  /** One line for a person: started, or why not. */
  message: string;
  unitPath?: string;
}

/**
 * `captain.start` and `/captain start`: the CLI's `startMission`, with its pre-flight, from a Pi session.
 * With a UI the confirm dialog shows every line start printed so far, so the exact unit file, and asks;
 * an agent can't skip it with `yes`. With no UI a new or changed unit needs `yes: true`, as the CLI
 * needs `--yes`.
 */
export async function startFromPi(input: PiStartInput): Promise<PiStartOutcome> {
  const output: string[] = [];
  const { confirm } = input;
  const ask = confirm
    ? (question: string) => confirm(question.replace(/\s*\[y\/N\]\s*$/, ""), output.join("\n"))
    : undefined;
  const deps: StartDeps = {
    paths: defaultServicePaths(),
    run: runCommand,
    platform: process.platform,
    searchPath: process.env.PATH ?? "",
    home: os.homedir(),
    packageRoot: PACKAGE_ROOT,
    now: Date.now,
    // Pi must not block on a lagging driver.json; the lagging answer is "a manual run", which only
    // leaves half-made worktrees to that run and names it in the start line.
    driverSettleMs: PI_SETTLE_MS,
    ...input.overrides,
    yes: confirm ? false : input.yes,
    yesName: input.yesName ?? "yes: true",
    confirm: ask,
    out: (line) => output.push(line),
    err: (line) => output.push(line),
  };
  const r = await startMission(input.repo, input.slug, deps);
  const why = r.refusals.map((x) => `${x.rule}: ${x.reason}`).join("; ");
  const message =
    r.code === 0
      ? (output.at(-1) ?? `started ${input.slug}`)
      : `start ${input.slug} ${r.code === 1 ? "refused" : "failed"}: ${why || (output.at(-1) ?? "no reason recorded")}`;
  return {
    started: r.code === 0,
    code: r.code,
    refusals: r.refusals,
    output,
    message,
    unitPath: r.unitPath,
  };
}
