import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type CommandResult, type CommandRunner, runCommand } from "../src/captain/service/exec.js";
import { type StartDeps, type StartResult, startMission } from "../src/captain/service/start.js";
import { REQUIRED_TOOLS, resolveTools } from "../src/captain/service/tools.js";
import type { CaptainStore } from "../src/captain/store.js";

export const PACKAGE_ROOT = path.resolve(import.meta.dir, "..");
const REAL_GIT = resolveTools(["git"], process.env.PATH ?? "").pins[0]?.path ?? "/usr/bin/git";

/**
 * A fake tool script. `git` answers `--version` itself and hands everything else to the real git;
 * `bend` fails on `--version` like Bend 2.0.41 does and passes `--verdict`; `node` prints a version that meets
 * `engines.node`; `gdp-wired check` prints a `--json` report proving every law line (start's proof pre-flight).
 */
export function fakeTool(name: string): string {
  if (name === "git")
    return `#!/bin/sh\nif [ "$1" = --version ]; then echo 'git version 2.47.1'; exit 0; fi\nexec '${REAL_GIT}' "$@"\n`;
  if (name === "bend")
    return '#!/bin/sh\nif [ "$1" = --version ]; then echo "bend: unknown option --version" >&2; exit 1; fi\nif [ "$2" = --verdict ]; then echo "ALL PROOFS CHECK"; exit 0; fi\necho "Bend 2.0.41"\n';
  if (name === "gdp-wired") return FAKE_GDP;
  if (name === "node") return "#!/bin/sh\necho v24.0.0\n";
  return `#!/bin/sh\necho '${name} 1.0'\n`;
}

/** `gdp-wired check <files> --json`: one proven law per `gdp:` line of each absolute file argument. */
const FAKE_GDP = `#!/bin/sh
if [ "$1" != check ]; then echo 'gdp-wired 1.0'; exit 0; fi
printf '{\\n"rules": ['; sep=
for f in "$@"; do
  case "$f" in /*) ;; *) continue ;; esac
  printf '%s{"file": "%s", "laws": [' "$sep" "$f"; sep=,
  awk -v b="\${f##*/}" '/gdp:/ { printf "%s{\\"name\\": \\"l%d\\", \\"where\\": \\"%s:%d\\", \\"verdict\\": \\"proven\\"}", s, NR, b, NR; s = "," }' "$f"
  printf ']}'
done
printf '],\\n"exit": 0\\n}\\n'
`;

export function writeTools(dir: string, tools: readonly string[]): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const t of tools) fs.writeFileSync(path.join(dir, t), fakeTool(t), { mode: 0o755 });
}

export interface Harness {
  deps: StartDeps;
  calls: string[][];
  lines: string[];
  bin: string;
  tmp: string;
  /** Per-tool canned answer of `systemd-run <tool> ...`; a tool without one runs its fake directly. */
  probe: Map<string, CommandResult>;
  /**
   * What the fake systemd's `systemd-run ... /usr/bin/env -0` prints for a transient unit, with `PATH` from its
   * `-E PATH=`: synthetic values only, never the host's environment. A canned `probe.get("env")` replaces it.
   */
  unitEnv: Record<string, string>;
  /** What the stubbed `systemctl --user is-active` says; a stubbed `stop` clears it. */
  state: { active: boolean };
  cleanup: () => void;
}

/** Temp unit dir, env file, releases and home; fake tools on a temp PATH; `systemd-run` and `systemctl` stubbed. */
export function harness(tools: readonly string[] = REQUIRED_TOOLS): Harness {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-service-"));
  const bin = path.join(tmp, "bin");
  writeTools(bin, tools);
  const calls: string[][] = [];
  const lines: string[] = [];
  const probe = new Map<string, CommandResult>();
  const state = { active: false };
  const unitEnv: Record<string, string> = { HOME: path.join(tmp, "home"), LANG: "C.UTF-8" };
  const run: CommandRunner = (file, args, opts) => {
    calls.push([file, ...args]);
    if (file === "systemd-run") {
      const command = args.slice(args.indexOf("--") + 1);
      const canned = probe.get(path.basename(command[0] ?? ""));
      if (canned) return canned;
      if (path.basename(command[0] ?? "") === "env") {
        const pathArg = args.find((a) => a.startsWith("PATH="));
        const env = { ...unitEnv, ...(pathArg ? { PATH: pathArg.slice(5) } : {}) };
        const stdout = Object.entries(env)
          .map(([k, v]) => `${k}=${v}\0`)
          .join("");
        return { status: 0, stdout, stderr: "" };
      }
      return runCommand(command[0] ?? "", command.slice(1), opts);
    }
    if (file === "systemctl") {
      if (args.includes("is-active")) return { status: state.active ? 0 : 3, stdout: "", stderr: "" };
      if (args[1] === "stop") state.active = false;
      return { status: 0, stdout: "", stderr: "" };
    }
    return runCommand(file, args, opts);
  };
  const deps: StartDeps = {
    paths: {
      unitDir: path.join(tmp, "systemd", "user"),
      envFile: path.join(tmp, "config", "env"),
      releasesRoot: path.join(tmp, "releases"),
    },
    run,
    platform: "linux",
    searchPath: bin,
    home: path.join(tmp, "home"),
    packageRoot: PACKAGE_ROOT,
    yes: true,
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
    now: () => 1000,
  };
  return {
    deps,
    calls,
    lines,
    bin,
    tmp,
    probe,
    unitEnv,
    state,
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

export function plan(store: CaptainStore, caps: { tokens?: number | null; minutes?: number | null } = {}) {
  store.initMission({ slug: "m", goal: "g", caps: { tokens: 1000, minutes: 60, ...caps } });
  store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
}

/** Runs the build's stamp step in `pkg`, as `bun run build` does after compiling. */
export function stampBuild(pkg: string): void {
  const s = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "scripts", "stamp-build.mjs")], {
    cwd: pkg,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (s.status !== 0) throw new Error(`stamp-build failed: ${s.stderr}`);
}

/** A non-empty slice `a` worktree folder with no `.git`: what a crash in `git worktree add` leaves. */
export function halfMade(repo: string): string {
  const dir = path.join(repo, ".pi", "captains", "m", "worktrees", "a");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), "partial");
  return dir;
}

/** Wraps a runner so one command gives a canned answer; a `!` prefix makes it fail with that stderr. */
export function override(
  base: CommandRunner,
  when: (file: string, args: readonly string[]) => string | null,
): CommandRunner {
  return (file, args, opts) => {
    const stdout = when(file, args);
    if (stdout === null) return base(file, args, opts);
    return stdout.startsWith("!")
      ? { status: 1, stdout: "", stderr: stdout.slice(1) }
      : { status: 0, stdout, stderr: "" };
  };
}

/** Every systemctl call: a refused start makes none (the proof check reads its environment via systemd-run). */
export const systemctlCalls = (h: Harness) => h.calls.filter((c) => c[0] === "systemctl");
export const rules = (r: { refusals: { rule: string }[] }) => r.refusals.map((x) => x.rule);

export async function refusedWith(h: Harness, repo: string, rule: string): Promise<StartResult> {
  const r = await startMission(repo, "m", h.deps);
  expect(r.code).toBe(1);
  expect(rules(r)).toContain(rule);
  expect(systemctlCalls(h)).toEqual([]);
  expect(fs.existsSync(h.deps.paths.unitDir)).toBe(false);
  expect(fs.existsSync(h.deps.paths.releasesRoot)).toBe(false);
  return r;
}

/** Installs the unit, then edits its file so the next start sees a changed unit; returns the old text. */
export async function installedThenChanged(
  h: Harness,
  repo: string,
): Promise<{ unitPath: string; old: string }> {
  const first = await startMission(repo, "m", h.deps);
  expect(first.code).toBe(0);
  const unitPath = first.unitPath ?? "";
  fs.writeFileSync(unitPath, `${fs.readFileSync(unitPath, "utf8")}# old\n`);
  return { unitPath, old: fs.readFileSync(unitPath, "utf8") };
}
