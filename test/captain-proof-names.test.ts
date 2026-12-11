import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type GdpReport, gdpFaults, unreadCause } from "../src/captain/gdp-report.js";
import { lawLines, planProofs, runProofs } from "../src/captain/proof-check.js";
import { commitFile, withRepo } from "./step-fixtures.js";

/** This checkout, whose `node_modules/.bin/gdp-wired` (the pinned devDependency) runs the real checks. */
const HERE = path.resolve(import.meta.dir, "..");

/** The real gdp-wired on every law file, as a change to `z.py` plans it. */
async function realCheck(repo: string) {
  const plans = planProofs(repo, ["z.py"], false);
  const logPrefix = path.join(repo, ".git", "proof-log", "proof");
  return (await runProofs(plans, { worktree: repo, repoRoot: HERE, logPrefix }))[0];
}

const goFile = (pkg: string, slack = "") =>
  [
    `package ${pkg}\n\ntype Trail struct {\n\tUsed  uint\n\tLimit uint\n}\n\n// gdp: law capped: Used <= Limit\n`,
    `func (t *Trail) Hit(cost uint) bool {\n\tif t.Used+cost > t.Limit${slack} {\n\t\treturn false\n\t}\n`,
    "\tt.Used += cost\n\treturn true\n}\n",
  ].join("");
const TS_LAW = (limit: number) =>
  `export class Trail {\n  used = 0;\n\n  // gdp: law capped: used <= 100\n  hit(cost: number): boolean {\n    if (cost < 0 || this.used + cost > ${limit}) return false;\n    this.used += cost;\n    return true;\n  }\n}\n`;
const PY_LAW = (limit: number, extra = "") =>
  `class Trail:\n    def __init__(self):\n        self.used = 0\n${extra}\n    # gdp: law capped: used <= 100\n    def hit(self, cost: int) -> bool:\n        if cost < 0 or self.used + cost > ${limit}:\n            return False\n        self.used += cost\n        return True\n`;

describe("a law is credited only to the file gdp-wired read it from (4.6 MF8)", () => {
  test(
    "Go: x.go in a package and in its sub-package pass when both laws are proven; weakening either names that file",
    withRepo(async (repo) => {
      commitFile(repo, "go.mod", "module trail\n\ngo 1.22\n");
      commitFile(repo, "pkg/x.go", goFile("pkg"));
      commitFile(repo, "pkg/sub/x.go", goFile("sub"));
      expect(await realCheck(repo)).toMatchObject({
        files: ["pkg/sub/x.go", "pkg/x.go"],
        passed: true,
        exitCode: 0,
      });
      for (const [file, pkg] of [
        ["pkg/x.go", "pkg"],
        ["pkg/sub/x.go", "sub"],
      ] as const) {
        commitFile(repo, file, goFile(pkg, "+1"));
        expect(await realCheck(repo)).toMatchObject({
          passed: false,
          exitCode: 1,
          reason: `exited 1: ${file} capped: broken`,
        });
        commitFile(repo, file, goFile(pkg));
      }
    }),
    180_000,
  );

  test(
    "TS and Python: two law.ts and two trail.py in different folders; weakening one names that file",
    withRepo(async (repo) => {
      for (const d of ["a", "b"]) {
        commitFile(repo, `${d}/law.ts`, TS_LAW(100));
        commitFile(repo, `${d}/trail.py`, PY_LAW(100));
      }
      expect(await realCheck(repo)).toMatchObject({ passed: true, exitCode: 0 });
      commitFile(repo, "b/law.ts", TS_LAW(101));
      commitFile(repo, "a/trail.py", PY_LAW(101));
      expect(await realCheck(repo)).toMatchObject({
        passed: false,
        exitCode: 1,
        reason: "exited 1: a/trail.py capped: broken; b/law.ts capped: broken",
      });
    }),
    180_000,
  );

  test("Rust and Go reports: a crate reads only src/*.rs, a package only its own folder", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "captain-names-"));
    try {
      fs.writeFileSync(path.join(repo, "Cargo.toml"), "[package]\n");
      const law = (where: string, verdict = "proven") => ({ name: "capped", where, verdict });
      const rust: GdpReport = {
        rules: [{ file: ".", lang: "Rust", laws: [law("lib.rs:5")] }],
        exit: 0,
      } as GdpReport;
      // gdp-wired's crate target reads src/lib.rs, never src/a/lib.rs: the nested one is the unread file.
      expect(gdpFaults(rust, repo, ["src/a/lib.rs", "src/lib.rs"], () => [5]).map((f) => f.key)).toEqual([
        "src/a/lib.rs#read",
      ]);
      const go = {
        rules: [
          { file: "pkg", lang: "Go", laws: [law("x.go:8")] },
          { file: "pkg/sub", lang: "Go", laws: [law("x.go:8", "broken")] },
        ],
        exit: 1,
      } as GdpReport;
      expect(gdpFaults(go, repo, ["pkg/sub/x.go", "pkg/x.go"], () => [8]).map((f) => f.key)).toEqual([
        "pkg/sub/x.go#capped#broken",
      ]);
      // A rule with no lang reads only its own target file.
      const ts = { rules: [{ file: "pkg", laws: [law("x.go:8")] }], exit: 0 } as GdpReport;
      expect(gdpFaults(ts, repo, ["pkg/x.go"], () => [8]).map((f) => f.key)).toEqual(["pkg/x.go#read"]);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("a law line is what gdp-wired's FORMS read, plus a nameless law it drops (4.6 N1)", () => {
  const NOTES = "    # gdp: law\n    # gdp: law-like notes live in README\n    # gdp: lawful\n";

  test(
    "a bare gdp: law, law-like or lawful comment is no law; gdp: law: with no name is",
    withRepo(async (repo) => {
      commitFile(repo, "trail.py", PY_LAW(100, NOTES));
      expect(lawLines(repo, "HEAD").get("trail.py")).toEqual(["# gdp: law capped: used <= 100"]);
      expect(await realCheck(repo)).toMatchObject({ passed: true, exitCode: 0 });
      commitFile(repo, "trail.py", PY_LAW(100, "    # gdp: law: used <= 100\n"));
      expect(lawLines(repo, "HEAD").get("trail.py")).toEqual([
        "# gdp: law: used <= 100",
        "# gdp: law capped: used <= 100",
      ]);
      // gdp-wired drops the nameless law and exits 0; the check names the line it never read.
      expect(await realCheck(repo)).toMatchObject({
        passed: false,
        exitCode: 0,
        reason: "exited 0 but trail.py: gdp-wired read 1 of its 2 laws, not trail.py:4",
      });
    }),
    180_000,
  );
});

describe("a law is matched by its line, not by a count (4.6 N6)", () => {
  test("gdp-wired reads lines 4 and 7, Captain wants 4 and 9: the check fails naming line 9", () => {
    const law = (where: string) => ({ name: "capped", where, verdict: "proven" });
    const report = { rules: [{ file: "trail.py", laws: [law("trail.py:4"), law("trail.py:7")] }], exit: 0 };
    expect(
      gdpFaults(report as GdpReport, os.tmpdir(), ["trail.py"], () => [4, 9]).map((f) => f.text),
    ).toEqual(["trail.py: gdp-wired read 1 of its 2 laws, not trail.py:9"]);
  });
});

describe("a law gdp-wired can never read says why, and a refusal appears once (4.6 N9)", () => {
  const MOVE_GO = "gdp-wired doesn't read laws in Go test or spec files; move the law";
  const MOVE_RS =
    "gdp-wired doesn't read laws in nested Rust modules, only in its crate's src/*.rs; move the law";

  test(
    "Go: a law in x_test.go or y_spec.go fails naming its line and the cause",
    withRepo(async (repo) => {
      commitFile(repo, "go.mod", "module trail\n\ngo 1.22\n");
      commitFile(repo, "pkg/x.go", goFile("pkg"));
      const side = "package pkg\n\n// gdp: law capped: Used <= Limit\nfunc helper() {}\n";
      commitFile(repo, "pkg/x_test.go", side);
      commitFile(repo, "pkg/y_spec.go", side);
      expect(await realCheck(repo)).toMatchObject({
        passed: false,
        reason: `exited 0 but pkg/x_test.go: gdp-wired read 0 of its 1 laws, not pkg/x_test.go:3 (${MOVE_GO}); pkg/y_spec.go: gdp-wired read 0 of its 1 laws, not pkg/y_spec.go:3 (${MOVE_GO})`,
      });
      expect(unreadCause("pkg/z.test.go", repo)).toBe(MOVE_GO);
      expect(unreadCause("pkg/x.go", repo)).toBeNull();
    }),
    180_000,
  );

  test("Rust: a nested module's law says why; the crate's refusal, repeated per target, appears once", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "captain-names-"));
    try {
      fs.writeFileSync(path.join(repo, "Cargo.toml"), "[package]\n");
      const rule = {
        file: ".",
        lang: "Rust",
        refusals: [{ where: "src/lib.rs", what: "cargo: E0583" }],
        laws: [{ name: "capped", where: "lib.rs:5", verdict: "not read", why: "the rule was refused" }],
      };
      const report = { rules: [rule, rule], exit: 2 } as GdpReport;
      expect(gdpFaults(report, repo, ["src/a/lib.rs", "src/lib.rs"], () => [5]).map((f) => f.text)).toEqual([
        "src/lib.rs capped: not read (cargo: E0583)",
        `src/a/lib.rs: gdp-wired read 0 of its 1 laws, not src/a/lib.rs:5 (${MOVE_RS})`,
      ]);
      expect(unreadCause("src/lib.rs", repo)).toBeNull();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("two different faults never collapse into one (4.6 N11)", () => {
  test("two nested Rust files whose clipped texts match keep one fault each", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "captain-names-"));
    try {
      fs.writeFileSync(path.join(repo, "Cargo.toml"), "[package]\n");
      // The read fault keeps the first 150 and the last 85 characters; the cause fills the last 85, so the
      // two texts differ only in the clipped middle (re-check 6, T7).
      const deep = `src/${"d".repeat(150)}`;
      const files = [`${deep}/aa/lib.rs`, `${deep}/bb/lib.rs`];
      const faults = gdpFaults({ rules: [], exit: 0 } as unknown as GdpReport, repo, files, () => [5]);
      expect(faults[0]?.text).toBe(faults[1]?.text);
      expect(faults.map((f) => f.key)).toEqual(files.map((f) => `${f}#read`));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
