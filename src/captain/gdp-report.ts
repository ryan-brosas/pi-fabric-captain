import fs from "node:fs";
import path from "node:path";

/** One thing a proof check found wrong. `key` matches the same failure in another checkout of the repo. */
export interface ProofFault {
  key: string;
  text: string;
  /** It says nothing about the laws (timed out, killed by a signal, past the output cap): never excused (N3). */
  inconclusive?: true;
  /**
   * Nothing matches it in another checkout (a bend failure with neither a `Location:` name nor a `-->` place):
   * never excused, and a run with only such faults is not checked again at base (N16).
   */
  unkeyed?: true;
}

/** The fields Captain reads of what gdp-wired 0.66.0's `check --json` prints (`main` in its `cli.js`). */
export interface GdpReport {
  rules: GdpRule[];
  exit: number;
}

/**
 * One rule gdp-wired read: `file` is its target (a file, or a Go package's or Rust crate's folder) from its cwd,
 * `lang` its `LANG_NAME` (`Go`, `Rust`, ...).
 */
interface GdpRule {
  file: string;
  lang?: string;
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
 * True when gdp-wired 0.66.0 read `file`'s laws under `rule`: `file` is in its target's file list (`targetsOf`'s
 * `t.files` in `cli.js`, the only files `scoped` reads laws from). That is the target file itself; for Go, a file
 * directly in the package folder; for Rust, a file directly in `<crate>/src` (a folder holding `Cargo.toml`),
 * else directly in the folder. Never a file in a sub-package or sub-module, so two law files with one name in
 * nested folders never share a rule, and a law's `<basename>:<line>` names one file (4.6 MF8).
 */
export function readsLaws(rule: GdpRule, file: string, roots: readonly string[]): boolean {
  return roots.some((r) => {
    const at = path.resolve(r, rule.file);
    return roots.some((r2) => {
      const f = path.join(r2, file);
      if (f === at) return true;
      if (rule.lang === "Go") return path.extname(f) === ".go" && path.dirname(f) === at;
      if (rule.lang !== "Rust" || path.extname(f) !== ".rs") return false;
      const crate = fs.existsSync(path.join(at, "Cargo.toml"));
      return path.dirname(f) === (crate ? path.join(at, "src") : at);
    });
  });
}

/**
 * What `report` says is wrong with the law files `files` (relative to `worktree`, gdp-wired's cwd): each law
 * not proven, and each file with a law line `want` lists (its line numbers) that gdp-wired did not read (a
 * reader that read nothing, a law outside what its target reads, a law with no name), naming those lines,
 * with why when a reader refused it.
 */
export function gdpFaults(
  report: GdpReport,
  worktree: string,
  files: readonly string[],
  want: (file: string) => readonly number[],
): ProofFault[] {
  const roots = [...new Set([worktree, realpath(worktree)])];
  const reads = (rule: GdpRule, file: string) => readsLaws(rule, file, roots);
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
    const wanted = want(file);
    const unread = wanted.filter((n) => !read.has(String(n)));
    if (unread.length === 0 && (wanted.length > 0 || read.size > 0)) continue;
    const n = Math.max(1, wanted.length);
    const at = unread.slice(0, 5).map((l) => `${file}:${l}`);
    const more = unread.length > 5 ? `, and ${unread.length - 5} more` : "";
    const named = at.length > 0 ? `, not ${at.join(", ")}${more}` : "";
    const causes = [unreadCause(file, worktree), why.get(file)].filter(Boolean).join("; ");
    faults.push({
      key: `${file}#read`,
      text: clip(
        `${file}: gdp-wired read ${wanted.length - unread.length} of its ${n} laws${named}${causes ? ` (${causes})` : ""}`,
      ),
    });
  }
  // gdp-wired checks a Go package or Rust crate once per target file, so one refusal can repeat (N9). Drop
  // repeats by key: two different faults can clip to the same text, and one would vanish (N11).
  const seen = new Set<string>();
  return faults.filter((f) => !seen.has(f.key) && seen.add(f.key));
}

/**
 * Why gdp-wired 0.66.0 never reads a law in `file`, or null: `targetsOf` drops Go test and spec files
 * (`/_test\.go$|\.test\.|_spec\./`), and a Rust crate reads only `<crate>/src/*.rs` (N9).
 */
export function unreadCause(file: string, worktree: string): string | null {
  const name = path.basename(file);
  if (path.extname(file) === ".go" && /_test\.go$|\.test\.|_spec\./.test(name)) {
    return "gdp-wired doesn't read laws in Go test or spec files; move the law";
  }
  if (path.extname(file) !== ".rs") return null;
  const dir = path.dirname(path.join(worktree, file));
  for (let up = dir; ; up = path.dirname(up)) {
    if (fs.existsSync(path.join(up, "Cargo.toml"))) {
      if (dir === path.join(up, "src")) return null;
      return "gdp-wired doesn't read laws in nested Rust modules, only in its crate's src/*.rs; move the law";
    }
    if (path.dirname(up) === up) return null;
  }
}

function realpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}
