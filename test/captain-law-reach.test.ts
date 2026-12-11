import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { prepareBaseWorktree, prepareSliceWorktree, verifySlice } from "../src/captain/git-refinery.js";
import {
  LAW_FILES,
  LAW_READ_EXTS,
  LAW_READ_NAMES,
  lawEdits,
  lawSource,
  planProofs,
  runProofs,
} from "../src/captain/proof-check.js";
import { fakes } from "./proof-fixtures.js";
import { commitFile, git, withRepo } from "./step-fixtures.js";

/** This checkout, whose `node_modules/.bin/gdp-wired` (the pinned devDependency) runs the real checks. */
const HERE = path.resolve(import.meta.dir, "..");
const gdp = (files: string[]) => [{ tool: "gdp-wired", lens: "law-guard", files }];

// The re-check's repro: each law sits in one file and breaks through another it depends on.
const GO = {
  "go/go.mod": "module trail\n\ngo 1.22\n",
  "go/a.go": [
    "package trail\n\ntype Trail struct {\n\tUsed  uint\n\tLimit uint\n}\n",
    "\n// gdp: law capped: Used <= Limit\nfunc (t *Trail) Hit(cost uint) bool {",
    "\n\tif !fits(t.Used, cost, t.Limit) {\n\t\treturn false\n\t}\n\tt.Used += cost\n\treturn true\n}\n",
  ].join(""),
  "go/b.go": "package trail\n\nfunc fits(used, cost, limit uint) bool {\n\treturn used+cost <= limit\n}\n",
};
const GO_WEAK = GO["go/b.go"].replace("<= limit", "<= limit+1");
const TS = {
  "src/math.ts":
    "export function fits(used: number, cost: number, limit: number): boolean {\n  return used + cost <= limit;\n}\n",
  "src/law.ts": [
    'import { fits } from "./math.ts";\n\nexport class Trail {\n  used = 0;\n\n',
    "  // gdp: law capped: used <= 100\n  hit(cost: number): boolean {\n",
    "    if (cost < 0 || !fits(this.used, cost, 100)) return false;\n    this.used += cost;\n    return true;\n  }\n}\n",
  ].join(""),
};
const TS_WEAK = TS["src/math.ts"].replace("<= limit;", "<= limit + 1;");
const MATH_JS = "export function fits(used, cost, limit) {\n  return used + cost <= limit;\n}\n";
/** `src/law.ts` importing `./math.<ext>`, and that file. */
const tsVia = (ext: string) => ({
  "src/law.ts": TS["src/law.ts"].replace('"./math.ts"', `"./math.${ext}"`),
  [`src/math.${ext}`]: ext === "cts" ? TS["src/math.ts"] : MATH_JS,
});
const C = {
  "c/fits.hh":
    "static int fits(unsigned used, unsigned cost, unsigned limit) { return used + cost <= limit; }\n",
  "c/trail.c": [
    '#include "fits.hh"\n\nstruct trail { unsigned used; };\n\n// gdp: law capped: used <= 100\n',
    "int hit(struct trail *t, unsigned cost) {\n  if (!fits(t->used, cost, 100)) return 0;\n",
    "  t->used += cost;\n  return 1;\n}\n",
  ].join(""),
};

const GDP = path.join(HERE, "node_modules/gdp-wired/dist/core");
/** Every quoted file name in `text` between `from` and `to`; throws when the span or a name is missing. */
function namesIn(file: string, from: string, to: string, re: RegExp): string[] {
  const text = fs.readFileSync(path.join(GDP, file), "utf8");
  const start = text.indexOf(from);
  const end = text.indexOf(to, start + 1);
  if (start < 0 || end < 0) throw new Error(`no ${from} ... ${to} in ${file}`);
  const names = [...text.slice(start, end).matchAll(re)].map((m) => m[1] as string);
  if (names.length === 0) throw new Error(`no file names between ${from} and ${to} in ${file}`);
  return names;
}

/** Runs the real gdp-wired on `changed`'s plan in `repo`. */
async function realCheck(repo: string, changed: string[]) {
  const plans = planProofs(repo, changed, false);
  const logPrefix = path.join(repo, ".git", "proof-log", "proof");
  return { plans, receipts: await runProofs(plans, { worktree: repo, repoRoot: HERE, logPrefix }) };
}

describe("a change to any file gdp-wired reads checks every law file (4.6 Q46 A)", () => {
  test(
    "Go: weakening only b.go plans a.go's law in the same package, and the real gdp-wired finds it broken",
    withRepo(async (repo) => {
      for (const [f, body] of Object.entries(GO)) commitFile(repo, f, body);
      const base = git(repo, ["rev-parse", "HEAD"]);
      const before = await realCheck(repo, ["go/b.go"]);
      expect(before.plans).toEqual(gdp(["go/a.go"]));
      expect(before.receipts[0]).toMatchObject({ passed: true, exitCode: 0 });
      commitFile(repo, "go/b.go", GO_WEAK);
      expect(lawEdits(repo, base)).toEqual([]);
      const after = await realCheck(repo, ["go/b.go"]);
      expect(after.plans).toEqual(gdp(["go/a.go"]));
      expect(after.receipts[0]).toMatchObject({ passed: false, exitCode: 1, files: ["go/a.go"] });
    }),
    120_000,
  );

  test(
    "TS: weakening only an imported math.ts plans law.ts, and the real gdp-wired finds it broken",
    withRepo(async (repo) => {
      for (const [f, body] of Object.entries(TS)) commitFile(repo, f, body);
      const before = await realCheck(repo, ["src/math.ts"]);
      expect(before.plans).toEqual(gdp(["src/law.ts"]));
      expect(before.receipts[0]).toMatchObject({ passed: true, exitCode: 0 });
      commitFile(repo, "src/math.ts", TS_WEAK);
      const after = await realCheck(repo, ["src/math.ts"]);
      expect(after.plans).toEqual(gdp(["src/law.ts"]));
      expect(after.receipts[0]).toMatchObject({ passed: false, exitCode: 1, files: ["src/law.ts"] });
    }),
    120_000,
  );

  test(
    "a change to Markdown only plans no gdp-wired; a deleted or renamed source file plans every law file",
    withRepo(async (repo) => {
      for (const [f, body] of Object.entries({ ...GO, ...TS })) commitFile(repo, f, body);
      expect(planProofs(repo, ["README.md", "docs/notes.md"], false)).toEqual([]);
      expect(planProofs(repo, ["src/gone.py"], false)).toEqual(gdp(["go/a.go", "src/law.ts"]));
      expect(planProofs(repo, ["src/old.rs", "src/new.rs"], false)).toEqual(gdp(["go/a.go", "src/law.ts"]));
    }),
  );

  test(
    "verify runs one gdp-wired call on every law file when a slice edits only a file a law depends on",
    withRepo(async (repo, store) => {
      for (const [f, body] of Object.entries(TS)) commitFile(repo, f, body);
      commitFile(repo, "src/Cap.java", '@GdpLaw("capped: used <= limit")\nclass Cap {}\n');
      const f = fakes();
      store.initMission({ slug: "m", goal: "Reach" });
      prepareBaseWorktree(store, "m");
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["src/**"] });
      expect(store.claimSlice("m", "a").ok).toBe(true);
      const wt = prepareSliceWorktree(store, "m", "a").worktreePath;
      commitFile(wt, "src/math.ts", TS_WEAK);
      const receipt = await verifySlice(store, "m", "a", { commands: ["true"], proof: f.options });
      expect(receipt.proofs).toMatchObject([
        { tool: "gdp-wired", lens: "law-guard", files: ["src/Cap.java", "src/law.ts"], passed: true },
      ]);
      expect(receipt.proofs?.[0]?.argv).toEqual([
        path.join(f.bin, "gdp-wired"),
        "check",
        path.join(wt, "src/Cap.java"),
        path.join(wt, "src/law.ts"),
        "--no-propose",
        "--json",
      ]);
    }),
  );
});

describe("a change to a file gdp-wired reads but takes as no target checks every law (4.6 MF5)", () => {
  test(
    "TS: a change to only an imported .cts, .cjs or .jsx plans src/law.ts",
    withRepo(async (repo) => {
      for (const ext of ["cts", "cjs", "jsx"]) {
        for (const [f, body] of Object.entries(tsVia(ext))) commitFile(repo, f, body);
        expect(planProofs(repo, [`src/math.${ext}`], false)).toEqual(gdp(["src/law.ts"]));
      }
    }),
  );

  test(
    "C: a change to only an #included fits.hh plans trail.c",
    withRepo(async (repo) => {
      for (const [f, body] of Object.entries(C)) commitFile(repo, f, body);
      expect(planProofs(repo, ["c/fits.hh"], false)).toEqual(gdp(["c/trail.c"]));
    }),
  );

  test(
    "TS: weakening only an imported math.cjs plans law.ts, and the real gdp-wired finds it broken",
    withRepo(async (repo) => {
      for (const [f, body] of Object.entries(tsVia("cjs"))) commitFile(repo, f, body);
      const before = await realCheck(repo, ["src/math.cjs"]);
      expect(before.receipts[0]).toMatchObject({ passed: true, exitCode: 0 });
      commitFile(repo, "src/math.cjs", MATH_JS.replace("<= limit;", "<= limit + 1;"));
      const after = await realCheck(repo, ["src/math.cjs"]);
      expect(after.plans).toEqual(gdp(["src/law.ts"]));
      expect(after.receipts[0]).toMatchObject({ passed: false, exitCode: 1, files: ["src/law.ts"] });
      expect(after.receipts[0]?.reason).toBe("exited 1: src/law.ts capped: broken");
    }),
    120_000,
  );

  test("every file name and import extension the installed gdp-wired reads by is a lawSource", () => {
    const ts = namesIn("cli.js", "function relativeImports", "async function extractWith", /'\.([\w+]+)'/g);
    const strip = namesIn(
      "cli.js",
      "function relativeImports",
      "async function extractWith",
      /\\\.\(([\w|]+)\)\$/g,
    );
    const exts = [...ts, ...strip.flatMap((s) => s.split("|"))];
    expect(exts).toEqual(expect.arrayContaining(["ts", "tsx", "js", "jsx", "mjs", "cjs"]));
    const names = [
      ...namesIn("cli.js", "const holder = ", "const dir = up", /'([\w-]+\.[\w.]+)'/g),
      ...namesIn(
        "cli.js",
        "function targetsOf",
        "const swiftFiles",
        /path\.join\(abs, '([\w-]+\.[\w.]+)'\)/g,
      ),
      ...namesIn(
        "cli.js",
        "async function extractWith",
        "export function configFor",
        /'([\w-]+\.(?:toml|py|cfg|js|ts|json))'/g,
      ),
      ...namesIn("rb/reader.rb", "def initialize", "@recs", /(Gemfile|gems\.rb|\*\.gemspec)/g).map((n) =>
        n.replace("*", "x"),
      ),
      ...namesIn("c/reader.js", "The project's flags", "function", /(compile_commands\.json)/g),
    ];
    expect(names).toEqual(
      expect.arrayContaining(["gdp.toml", "Cargo.toml", "go.mod", "setup.cfg", "foundry.toml"]),
    );
    for (const f of [...exts.map((e) => `src/x.${e}`), ...names.map((n) => `sub/${n}`)]) {
      expect([f, lawSource(f)]).toEqual([f, true]);
    }
    // The trigger-only sets add to gdp-wired's targets, never repeat them.
    const targets = new Set(LAW_FILES.map((f) => f.slice(2)));
    expect(LAW_READ_EXTS.filter((e) => targets.has(e))).toEqual([]);
    for (const n of LAW_READ_NAMES) expect(lawSource(`deep/dir/${n}`)).toBe(true);
    // The whole list (N2), also the names gdp-wired's source never names: cargo reads Cargo.lock, go reads
    // go.sum and go.work*, Bundler reads Gemfile.lock, in the builds gdp-wired's Rust, Go and Ruby readers run.
    expect(LAW_READ_NAMES).toEqual([
      ...["gdp.toml", "pyproject.toml", "package.json", "setup.cfg", "foundry.toml", "compile_commands.json"],
      ...[
        "Cargo.toml",
        "Cargo.lock",
        "go.mod",
        "go.sum",
        "go.work",
        "go.work.sum",
        "Gemfile",
        "Gemfile.lock",
      ],
    ]);
    for (const f of ["README.md", "notes.txt", "data.json", "Makefile"]) expect(lawSource(f)).toBe(false);
  });
});
