import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  JS_UNICODE_SPACES,
  LAW_RULES,
  lawEdits,
  lawLines,
  OWN_LINE_LAW,
  planProofs,
  runProofs,
} from "../src/captain/proof-check.js";
import { classifyRisk } from "../src/captain/risk.js";
import { runCommand } from "../src/captain/service/exec.js";
import { gdpWiredNeed } from "../src/captain/service/preflight.js";
import { commitFile, git, withRepo } from "./step-fixtures.js";

const gdp = (files: string[]) => [{ tool: "gdp-wired", lens: "law-guard", files: [...files].sort() }];
/** `planProofs` for a non-.bend change, each plan's files sorted. */
const plan = (repo: string, changed: string[]) =>
  planProofs(repo, changed, false).map((p) => ({ ...p, files: [...p.files].sort() }));

/** Writes every file, then commits them together. */
function commitAll(repo: string, files: Record<string, string>): void {
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), body, "utf8");
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "files"]);
}

/** Runs `fn` with `LC_ALL` set as given in this process's environment, which git inherits. */
function withLocale<T>(lcAll: string | undefined, fn: () => T): T {
  const old = process.env.LC_ALL;
  if (lcAll === undefined) delete process.env.LC_ALL;
  else process.env.LC_ALL = lcAll;
  try {
    return fn();
  } finally {
    if (old === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = old;
  }
}

describe("a law written with a Unicode space counts, as gdp-wired's JS \\s reads it (4.6 MF2)", () => {
  test("JS_UNICODE_SPACES is every non-ASCII code point JS \\s matches", () => {
    const all: number[] = [];
    for (let c = 0x80; c <= 0x10ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      if (/\s/.test(String.fromCodePoint(c))) all.push(c);
    }
    expect([...JS_UNICODE_SPACES]).toEqual(all);
  });

  test(
    "for each Unicode space, a .py law trailing its def and a .ts own-line law are planned, also under LC_ALL=C",
    withRepo(async (repo) => {
      const files: Record<string, string> = {};
      for (const c of JS_UNICODE_SPACES) {
        const s = String.fromCodePoint(c);
        const hex = c.toString(16);
        files[`py/u${hex}.py`] =
          `class T:\n    def hit(self) -> bool:  #${s}gdp:${s}law x: a <= b\n        return True\n`;
        files[`ts/u${hex}.ts`] = `${s}//${s}gdp:${s}law x: a <= b\nexport const hit = () => true;\n`;
      }
      commitAll(repo, files);
      const names = Object.keys(files);
      for (const lcAll of [undefined, "C"]) {
        withLocale(lcAll, () => {
          const env = runCommand("sh", ["-c", 'printf %s "$LC_ALL"']);
          expect(env.stdout).toBe(lcAll ?? "");
          expect(plan(repo, names)).toEqual(gdp(names));
          expect([...lawLines(repo, "HEAD").keys()].sort()).toEqual([...names].sort());
          expect(gdpWiredNeed(repo, runCommand)).toStartWith("the repo tracks laws (");
        });
      }
    }),
  );
});

describe("a .gitattributes binary or -diff mark hides no law file (4.6 MF3)", () => {
  const LAW_PY = "class T:\n    def hit(self, cost: int) -> bool:  # gdp: law capped: used <= limit\n";

  test(
    "a commit that marks *.py binary and weakens a .py law: planned, reported, and removing the law is a law edit",
    withRepo(async (repo) => {
      commitFile(repo, "trail.py", `${LAW_PY}        return self.used + cost <= self.limit\n`);
      const base = git(repo, ["rev-parse", "HEAD"]);
      commitAll(repo, { ".gitattributes": "*.py binary\n", "trail.py": `${LAW_PY}        return True\n` });
      expect(plan(repo, ["trail.py", ".gitattributes"])).toEqual(gdp(["trail.py"]));
      expect(gdpWiredNeed(repo, runCommand)).toBe("the repo tracks laws (trail.py)");
      expect(lawEdits(repo, base)).toEqual([]);
      commitFile(repo, "trail.py", "class T:\n    def hit(self, cost: int) -> bool:\n        return True\n");
      expect(lawEdits(repo, base)).toEqual(["trail.py"]);
    }),
  );

  test(
    "a repo whose attributes already mark *.go -diff: its Go law is planned, reported, and its removal is a law edit",
    withRepo(async (repo) => {
      commitAll(repo, {
        ".gitattributes": "*.go -diff\n",
        "go/trail.go":
          "package trail\n\n// gdp: law capped: Used <= Limit\nfunc Hit() bool { return true }\n",
      });
      const base = git(repo, ["rev-parse", "HEAD"]);
      expect(plan(repo, ["go/trail.go"])).toEqual(gdp(["go/trail.go"]));
      expect(gdpWiredNeed(repo, runCommand)).toBe("the repo tracks laws (go/trail.go)");
      commitFile(repo, "go/trail.go", "package trail\n\nfunc Hit() bool { return true }\n");
      expect(lawEdits(repo, base)).toEqual(["go/trail.go"]);
    }),
  );

  test("a change to .gitattributes, at any depth, needs security-reviewer", () => {
    for (const f of [".gitattributes", "sub/dir/.gitattributes"]) {
      const r = classifyRisk([f], 1);
      expect(r.securityPaths).toEqual([f]);
      expect(r.lenses).toContain("security-reviewer");
    }
    expect(classifyRisk(["docs/gitattributes.md"], 1).lenses).toEqual(["reviewer"]);
  });
});

/** `EXT`'s extensions in the installed gdp-wired's `cli.js`; throws when it can't be found or read. */
function installedExt(): string[] {
  const cli = path.resolve(import.meta.dir, "../node_modules/gdp-wired/dist/core/cli.js");
  const text = fs.readFileSync(cli, "utf8");
  const block = /const EXT = \{([^}]*)\}/.exec(text)?.[1];
  if (!block) throw new Error(`no EXT table in ${cli}`);
  const exts = [...block.matchAll(/['"]\.([a-z0-9+]+)['"]\s*:/g)].map((m) => m[1] as string);
  if (exts.length === 0) throw new Error(`EXT in ${cli} lists no extension`);
  return exts;
}

describe("LAW_RULES covers exactly the extensions the installed gdp-wired reads (4.6 MF4)", () => {
  test("each EXT extension sits in exactly one rule, own-line exactly when gdp-wired hands it to scopedTS", () => {
    const exts = installedExt();
    const all = LAW_RULES.flatMap((r) => r.files);
    expect([...all].sort()).toEqual(exts.map((e) => `*.${e}`).sort());
    for (const ext of exts) {
      const rules = LAW_RULES.filter((r) => r.files.includes(`*.${ext}`));
      expect(rules.length).toBe(1);
      expect(rules[0]?.line === OWN_LINE_LAW).toBe(/\.[cm]?[jt]sx?$/.test(`f.${ext}`));
    }
  });

  test(
    "a law file in each EXT extension is planned",
    withRepo(async (repo) => {
      const hash = new Set(["py", "rb", "ex", "exs"]);
      const files: Record<string, string> = {};
      for (const ext of installedExt()) {
        files[`src/f.${ext}`] = `${hash.has(ext) ? "#" : "//"} gdp: law x: a <= b\n`;
      }
      commitAll(repo, files);
      expect(plan(repo, Object.keys(files))).toEqual(gdp(Object.keys(files)));
    }),
  );
});

describe("a law counts only in a form gdp-wired reads (4.6 re-check 2 nits)", () => {
  test(
    "TS: #, --, % and ** openers are no law (scopedTS's standalone check refuses them); @gdp_law needs a quoted law",
    withRepo(async (repo) => {
      const not = {
        "src/hash.ts": "# gdp: law x: a <= b\n",
        "src/dash.ts": "-- gdp: law x: a <= b\n",
        "src/pct.ts": "% gdp: law x: a <= b\n",
        "src/stars.ts": "** gdp: law x: a <= b\n",
        "src/bare.py": "@gdp_law x: a <= b\ndef step(): pass\n",
        "src/bare.ts": "@GdpLaw x\nexport {};\n",
      };
      const laws = {
        "src/star.ts": "/*\n * gdp: law x: a <= b\n */\nexport {};\n",
        "src/value.kt": '@GdpLaw (value = "x: a <= b")\nfun step() {}\n',
        "src/single.py": "@gdp_law('x: a <= b')\ndef step(): pass\n",
      };
      commitAll(repo, { ...not, ...laws });
      expect([...lawLines(repo, "HEAD").keys()].sort()).toEqual(Object.keys(laws).sort());
    }),
  );
});

const TRAIL_PY = [
  "class Trail:\n    def __init__(self):\n        self.used = 0\n\n",
  "    # gdp: law capped: used <= 100\n    def hit(self, cost: int) -> bool:\n",
  "        if cost < 0 or self.used + cost > 100:\n            return False\n",
  "        self.used += cost\n        return True\n",
].join("");

describe("gdp-wired reading fewer laws than planned fails the check (4.6 MF6)", () => {
  test(
    "a committed working-tree-encoding=UTF-16LE with a weakened guard gives a failed law-guard receipt naming the file",
    withRepo(async (repo) => {
      commitFile(repo, "trail.py", TRAIL_PY);
      const base = git(repo, ["rev-parse", "HEAD"]);
      const run = async () =>
        runProofs(planProofs(repo, [".gitattributes", "trail.py"], false), {
          worktree: repo,
          repoRoot: path.resolve(import.meta.dir, ".."),
          logPrefix: path.join(repo, ".git", "proof-log", "proof"),
        });
      expect(await run()).toMatchObject([{ lens: "law-guard", passed: true, exitCode: 0 }]);
      fs.writeFileSync(path.join(repo, ".gitattributes"), "trail.py working-tree-encoding=UTF-16LE\n");
      fs.writeFileSync(
        path.join(repo, "trail.py"),
        Buffer.from(TRAIL_PY.replace("> 100", "> 101"), "utf16le"),
      );
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-m", "re-encode"]);
      // The blob is UTF-8, so the plan and lawEdits see the law; gdp-wired reads the UTF-16LE checkout.
      expect(git(repo, ["show", "HEAD:trail.py"])).toContain("# gdp: law capped");
      expect(lawEdits(repo, base)).toEqual([]);
      const [r] = await run();
      expect(r).toMatchObject({ tool: "gdp-wired", lens: "law-guard", files: ["trail.py"], passed: false });
      expect(r?.exitCode).toBe(0);
      expect(r?.reason).toStartWith(
        "exited 0 but trail.py: gdp-wired read 0 of its 1 laws, not trail.py:5 (the reader read nothing: ",
      );
    }),
    120_000,
  );
});
