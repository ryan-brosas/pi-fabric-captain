import fs from "node:fs";
import path from "node:path";

/** One thing a proof check found wrong. `key` matches the same failure in another checkout of the repo. */
export interface ProofFault {
  key: string;
  text: string;
}

/** The fields Captain reads of what gdp-wired 0.66.0's `check --json` prints (`main` in its `cli.js`). */
export interface GdpReport {
  rules: GdpRule[];
  exit: number;
}

/** One rule gdp-wired read: `file` is its target (a file, or a Go package's or Rust crate's folder) from its cwd. */
interface GdpRule {
  file: string;
  refusals?: { where: string; what: string }[];
  laws?: GdpLaw[];
}

/** One law: `where` is `<the law file's basename>:<line>` (`lawsIn` in its `laws.js`). */
interface GdpLaw {
  name: string;
  where: string;
  verdict: string;
  why?: string;
}

/** The `--json` report in `output` (stdout and stderr together), or null when there is none to read. */
export function readGdpReport(output: string): GdpReport | null {
  const start = output.search(/^\{$/m);
  const end = output.lastIndexOf("\n}");
  if (start < 0 || end < start) return null;
  try {
    const r = JSON.parse(output.slice(start, end + 2)) as GdpReport;
    return Array.isArray(r?.rules) && typeof r.exit === "number" ? r : null;
  } catch {
    return null;
  }
}

/** A short clause whatever gdp-wired wrote: its start, and its end, where a reader's cause often sits. */
export const clip = (s: string): string => (s.length > 240 ? `${s.slice(0, 150)} ... ${s.slice(-85)}` : s);

/**
 * What `report` says is wrong with the law files `files` (relative to `worktree`, gdp-wired's cwd): each law
 * not proven, and each file gdp-wired read fewer laws from than `want` says it holds (a reader that read
 * nothing, a law outside what its target reads), with why when a reader refused it.
 */
export function gdpFaults(
  report: GdpReport,
  worktree: string,
  files: readonly string[],
  want: (file: string) => number,
): ProofFault[] {
  const roots = [...new Set([worktree, realpath(worktree)])];
  const forms = (f: string) => roots.map((r) => path.join(r, f));
  // A rule reads a law file when its target is that file, or the folder (package, crate) it is in.
  const reads = (rule: GdpRule, file: string) =>
    roots.some((r) => {
      const at = path.resolve(r, rule.file);
      return forms(file).some((f) => f === at || f.startsWith(`${at}${path.sep}`));
    });
  const lines = new Map<string, Set<string>>(files.map((f) => [f, new Set()]));
  const why = new Map<string, string>();
  const faults: ProofFault[] = [];
  for (const rule of report.rules) {
    const refusal = rule.refusals?.[0]?.what;
    const mine = files.filter((f) => reads(rule, f));
    for (const f of mine) if (refusal && !why.has(f)) why.set(f, refusal);
    for (const law of rule.laws ?? []) {
      const at = law.where.lastIndexOf(":");
      const base = law.where.slice(0, at);
      const file = mine.find((f) => path.basename(f) === base);
      if (file) lines.get(file)?.add(law.where.slice(at + 1));
      if (law.verdict === "proven") continue;
      const label = file ?? rule.file;
      const cause = law.why === "the rule was refused" && refusal ? refusal : (law.why ?? "");
      faults.push({
        key: `${label}#${law.name}#${law.verdict}`,
        text: clip(`${label} ${law.name}: ${law.verdict}${cause ? ` (${cause})` : ""}`),
      });
    }
  }
  for (const [file, read] of lines) {
    const n = want(file);
    if (read.size >= n) continue;
    const refused = why.get(file);
    faults.push({
      key: `${file}#read`,
      text: clip(`${file}: gdp-wired read ${read.size} of its ${n} laws${refused ? ` (${refused})` : ""}`),
    });
  }
  return faults;
}

function realpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}
