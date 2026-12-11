import fs from "node:fs";
import path from "node:path";
import { meters } from "../caps.js";
import { parseGitVersion } from "../git-refinery.js";
import { capsSet } from "../kernel.js";
import { lawGrep } from "../proof-check.js";
import type { MissionRecord, SliceRecord } from "../types.js";
import { type CommandRunner, firstLine } from "./exec.js";
import { isBelow, isWithin, realish, unsafeBelow } from "./paths.js";
import type { Refusal } from "./types.js";
import { sliceWorktreePath } from "./worktree-recovery.js";

/** The first dependency cycle found, as slice ids ending where it started, or null. */
export function findCycle(slices: readonly Pick<SliceRecord, "id" | "dependsOn">[]): string[] | null {
  const deps = new Map(slices.map((s) => [s.id, s.dependsOn]));
  const state = new Map<string, "open" | "done">();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    if (state.get(id) === "done") return null;
    if (state.get(id) === "open") return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, "open");
    stack.push(id);
    for (const dep of deps.get(id) ?? []) {
      if (!deps.has(dep)) continue;
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(id, "done");
    return null;
  };
  for (const s of slices) {
    const cycle = visit(s.id);
    if (cycle) return cycle;
  }
  return null;
}

/** The plan rules: some slice, no cycle, no unknown dependency, every slice scoped, token and minute caps set. */
export function checkPlan(mission: MissionRecord, slices: readonly SliceRecord[]): Refusal[] {
  const out: Refusal[] = [];
  // An empty mission would read as merged and the unit would disable itself before any slice arrives.
  if (slices.length === 0)
    out.push({
      rule: "no-slices",
      reason: `mission ${mission.slug} has no slices; add its slices, then start it`,
    });
  const cycle = findCycle(slices);
  if (cycle)
    out.push({ rule: "cyclic-graph", reason: `slice dependencies form a cycle: ${cycle.join(" -> ")}` });
  const ids = new Set(slices.map((s) => s.id));
  for (const s of slices) {
    for (const dep of s.dependsOn) {
      if (!ids.has(dep))
        out.push({ rule: "unknown-dependency", reason: `slice ${s.id} depends on unknown slice ${dep}` });
    }
    if (!s.scopeGlobs.some((g) => g.trim() !== ""))
      out.push({ rule: "slice-without-scope", reason: `slice ${s.id} has no file scope` });
  }
  const m = meters(mission);
  if (!capsSet(m.tokens, m.minutes)) {
    const show = (v: number | null) => (v === null ? "unset" : String(v));
    out.push({
      rule: "caps-unset",
      reason: `mission ${mission.slug} needs a token cap and a minute cap (tokens: ${show(mission.caps.tokens)}, minutes: ${show(mission.caps.minutes)})`,
    });
  }
  return out;
}

/**
 * Why the repo's verifies will run `gdp-wired check`, so the unit needs it on its pinned PATH, or null: the
 * repo tracks a file with a law line (`lawGrep`, the rule verify plans by), or its package.json pins
 * gdp-wired. Throws when git
 * fails, so the check fails closed; an unreadable package.json counts as no pin.
 */
export function gdpWiredNeed(repoRoot: string, run: CommandRunner, git = "git"): string | null {
  const marked: string[] = [];
  for (const argv of lawGrep(null, ["-l"])) {
    const r = run(git, ["-C", repoRoot, ...argv]);
    if (r.status !== 0 && r.status !== 1) throw new Error(`git grep in ${repoRoot} failed: ${firstLine(r)}`);
    if (r.status === 0) marked.push(...r.stdout.split("\n").filter(Boolean));
  }
  if (marked.length > 0) return `the repo tracks laws (${marked.slice(0, 3).join(", ")})`;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as Record<
      string,
      Record<string, string> | undefined
    >;
    const kinds = ["dependencies", "devDependencies", "optionalDependencies"];
    if (kinds.some((k) => pkg[k]?.["gdp-wired"] !== undefined)) return "package.json pins gdp-wired";
  } catch {
    // No or unreadable package.json: no pin.
  }
  return null;
}

/** ADR 0005: v0.2 runs as a systemd user unit, so it starts only on Linux. */
export function checkPlatform(platform: NodeJS.Platform): Refusal[] {
  return platform === "linux"
    ? []
    : [
        {
          rule: "not-linux",
          reason: `Captain runs as a systemd user unit and needs Linux; this is ${platform}`,
        },
      ];
}

/** Patch-ids count whitespace and file modes only from git 2.41, so reviews need that git in the unit. */
export function checkGit(versionText: string): Refusal[] {
  const v = parseGitVersion(versionText);
  if (v && (v[0] > 2 || (v[0] === 2 && v[1] >= 41))) return [];
  return [
    {
      rule: "old-git",
      reason: `the unit's git must be 2.41 or later (patch-ids count file modes); found "${versionText.trim()}"`,
    },
  ];
}

const triple = (m: RegExpExecArray): number[] => [1, 2, 3].map((i) => Number(m[i] ?? 0));

/**
 * The unit's node must meet `engines.node` in the release's `package.json` (a `>=X[.Y[.Z]]` range).
 * No `engines.node` means no requirement; a range Captain can't read is refused, not guessed.
 */
export function checkNode(versionText: string, packageJson: string): Refusal[] {
  const refuse = (reason: string): Refusal[] => [{ rule: "old-node", reason }];
  const unreadable = (reason: string): Refusal[] => [{ rule: "node-range-unreadable", reason }];
  let range: unknown;
  try {
    range = (JSON.parse(fs.readFileSync(packageJson, "utf8")) as { engines?: { node?: unknown } })?.engines
      ?.node;
  } catch (e) {
    return unreadable(
      `could not read engines.node from ${packageJson}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (range === undefined) return [];
  const text = typeof range === "string" ? range.trim() : null;
  const want = text === null ? null : /^\s*>=\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?\s*$/.exec(text);
  if (!want)
    return unreadable(`${packageJson} asks for node ${JSON.stringify(range)}, a range start can't check`);
  const got = /^v?(\d+)\.(\d+)\.(\d+)/.exec(versionText.trim());
  if (!got) return refuse(`the unit's node printed "${versionText.trim()}", not a version`);
  const [a, b] = [triple(got), triple(want)];
  const i = a.findIndex((n, k) => n !== b[k]);
  if (i === -1 || (a[i] as number) > (b[i] as number)) return [];
  return refuse(`the unit's node is ${versionText.trim()}, but pi-fabric-captain needs node ${text}`);
}

/**
 * systemd applies `EnvironmentFile=` after `Environment=`, so a `PATH` in the env file would replace the
 * pinned one, in the probes and in the unit alike. Refusing it keeps the unit on the PATH start probed.
 * MF1/N5: the proof check reads the env file only through systemd (`unitEnvironment`), so this scan no longer
 * shapes the check's environment; it guards the unit's `PATH` before any probe runs (start, resume and the
 * CLI's check). A line is a `PATH` override as systemd reads it: `PATH=` with optional blanks around the name.
 * `export PATH=...` is not one: systemd skips it as the invalid name `export PATH`.
 * A file that exists but can't be read (or is a directory) is `env-file-unreadable`: systemd would skip
 * it, but start can't tell what it holds, so it fails closed.
 */
export function checkEnvFile(envFile: string): Refusal[] {
  let text: string;
  try {
    text = fs.readFileSync(envFile, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    const why = e instanceof Error ? e.message : String(e);
    return [
      {
        rule: "env-file-unreadable",
        reason: `could not read ${envFile} to check it leaves PATH alone: ${why}`,
      },
    ];
  }
  if (!/^[ \t]*PATH[ \t]*=/m.test(text)) return [];
  return [
    {
      rule: "env-sets-path",
      reason: `${envFile} sets PATH, which systemd applies over the unit's pinned PATH; remove that line (start pins PATH from the tools it finds on yours)`,
    },
  ];
}

/** The unit must not run code from inside the mission's repo, which its own workers change. */
export function checkUnitCode(repoRoot: string, code: readonly { label: string; path: string }[]): Refusal[] {
  return code
    .filter((c) => isWithin(c.path, repoRoot))
    .map((c) => ({
      rule: "unit-code-in-repo" as const,
      reason: `${c.label} ${c.path} is inside the mission repo ${repoRoot}`,
    }));
}

/**
 * Captain writes only under `.pi/captains/<slug>`: the drive, its integration worktree, every slice worktree.
 * A slice with no stored worktree is checked at the default path a claim will use, with no symlink on the way.
 */
export function checkDrivePaths(mission: MissionRecord, slices: readonly SliceRecord[]): Refusal[] {
  const drive = path.join(mission.repoRoot, ".pi", "captains", mission.slug);
  const outside = (what: string, p: string): Refusal => ({
    rule: "path-outside-drive",
    reason: `${what} ${p} is not under ${drive}`,
  });
  const out: Refusal[] = [];
  if (!isBelow(drive, mission.repoRoot))
    out.push({
      rule: "path-outside-drive",
      reason: `${drive} resolves to ${realish(drive)}, outside the repo ${mission.repoRoot} (a symlinked .pi?)`,
    });
  if (realish(mission.driveDir) !== realish(drive)) out.push(outside("driveDir", mission.driveDir));
  if (!isBelow(mission.integrationDir, drive)) out.push(outside("integrationDir", mission.integrationDir));
  for (const s of slices) {
    const dir = sliceWorktreePath(mission, s);
    const why = unsafeBelow(dir, drive);
    if (why) out.push({ rule: "path-outside-drive", reason: `slice ${s.id} worktree ${why}` });
  }
  return out;
}
