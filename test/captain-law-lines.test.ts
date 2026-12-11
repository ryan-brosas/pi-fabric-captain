import { describe, expect, test } from "bun:test";
import { lawEdits, planProofs } from "../src/captain/proof-check.js";
import { runCommand } from "../src/captain/service/exec.js";
import { gdpWiredNeed } from "../src/captain/service/preflight.js";
import { commitFile, git, withRepo } from "./step-fixtures.js";

// Each body is one source line here, so this file holds no line that reads as a law itself.
const NOT_LAWS: Record<string, string> = {
  "src/string.ts": 'export const LAW = "// gdp: law x: a <= b";\n',
  "notes.md": '# Notes\n// gdp: law x: a <= b\n@GdpLaw("x: a <= b")\n',
  "src/doc.ts": "/**\n * the Java `@GdpLaw(...)` annotation, or a gdp: law comment\n */\nexport {};\n",
  "src/word.ts": "// gdp: lawful is not the tag\nexport {};\n",
};
const LAWS: Record<string, string> = {
  "src/tight.ts": "//gdp:law x: a <= b\nexport const a = 1;\n",
  "src/limiter.py": '@gdp_law("x: a <= b")\ndef step(): pass\n',
  "src/lib.rs": '#[doc = "gdp: law x: a <= b"]\npub fn step() {}\n',
  "src/Cap.java": '  @gdp.law("x: a <= b")\nclass Cap {}\n',
};

const gdp = (files: string[]) => [{ tool: "gdp-wired", lens: "law-guard", files }];

describe("a law counts only where gdp-wired reads one (4.6 M2)", () => {
  test(
    "a mark in a string, in Markdown, or mentioned in a doc comment is no law; gdp:law, @gdp_law, @gdp.law and #[doc] are",
    withRepo(async (repo) => {
      for (const [f, body] of Object.entries({ ...NOT_LAWS, ...LAWS })) commitFile(repo, f, body);
      const all = [...Object.keys(NOT_LAWS), ...Object.keys(LAWS)];
      expect(planProofs(repo, all, false)).toEqual(gdp(Object.keys(LAWS).sort()));
      // Q46 A: a change to any file gdp-wired reads checks every law file; one to Markdown only, none.
      expect(planProofs(repo, ["src/string.ts"], false)).toEqual(gdp(Object.keys(LAWS).sort()));
      expect(planProofs(repo, ["notes.md"], false)).toEqual([]);
    }),
  );

  test(
    "gdpWiredNeed ignores marks gdp-wired doesn't read, and sees one it does",
    withRepo(async (repo) => {
      for (const [f, body] of Object.entries(NOT_LAWS)) commitFile(repo, f, body);
      expect(gdpWiredNeed(repo, runCommand)).toBeNull();
      commitFile(repo, "src/lib.rs", LAWS["src/lib.rs"] as string);
      expect(gdpWiredNeed(repo, runCommand)).toBe("the repo tracks laws (src/lib.rs)");
    }),
  );

  test(
    "a removed or weakened law in any form is a law edit; editing a mere mention is not",
    withRepo(async (repo) => {
      for (const [f, body] of Object.entries({ ...NOT_LAWS, ...LAWS })) commitFile(repo, f, body);
      const base = git(repo, ["rev-parse", "HEAD"]);
      for (const f of Object.keys(NOT_LAWS)) commitFile(repo, f, "export {};\n");
      expect(lawEdits(repo, base)).toEqual([]);
      commitFile(repo, "src/lib.rs", '#[doc = "gdp: law x: true"]\npub fn step() {}\n');
      commitFile(repo, "src/limiter.py", "def step(): pass\n");
      commitFile(repo, "src/tight.ts", 'export const law = "//gdp:law x: a <= b";\n');
      expect(lawEdits(repo, base)).toEqual(["src/lib.rs", "src/limiter.py", "src/tight.ts"]);
    }),
  );
});

// A law on a code line: gdp-wired 0.66.0 reads it in every language but TS/JS (laws.js lawsIn, cli.js scoped).
const SAME_LINE: Record<string, string> = {
  "src/trail.py":
    "class Trail:\n    def hit(self, cost: int) -> bool:  # gdp: law capped: used <= limit\n        return True\n",
  "src/Cap.java":
    'class Cap {\n  public @GdpLaw("capped: used <= limit") boolean hit(int cost) { return true; }\n}\n',
  "src/Cap.kt":
    "class Cap {\n  fun hit(cost: Int): Boolean { // gdp: law capped: used <= limit\n    return true\n  }\n}\n",
};
const STILL_NOT: Record<string, string> = {
  "src/string.ts": NOT_LAWS["src/string.ts"] as string,
  "notes.md": NOT_LAWS["notes.md"] as string,
  "src/trail.ts": "export const hit = () => true; // gdp: law capped: used <= limit\n",
  "src/jsdoc.ts": "/** gdp: law capped: used <= limit */\nexport {};\n",
};

describe("a law on a code line counts where gdp-wired reads it there (4.6 MF1)", () => {
  test(
    "a .py law trailing its def, a Java public @GdpLaw and a Kotlin same-line // gdp: law are planned; Markdown, a TS string, a TS trailing comment and a one-line JSDoc are not",
    withRepo(async (repo) => {
      for (const [f, body] of Object.entries({ ...SAME_LINE, ...STILL_NOT })) commitFile(repo, f, body);
      const all = [...Object.keys(SAME_LINE), ...Object.keys(STILL_NOT)];
      expect(planProofs(repo, all, false)).toEqual(gdp(Object.keys(SAME_LINE).sort()));
      expect(planProofs(repo, ["src/jsdoc.ts"], false)).toEqual(gdp(Object.keys(SAME_LINE).sort()));
      expect(planProofs(repo, ["notes.md"], false)).toEqual([]);
      expect(gdpWiredNeed(repo, runCommand)).toStartWith("the repo tracks laws (");
    }),
  );

  test(
    "removing a .py law that trails its def, or rewriting the def line under it, is a law edit",
    withRepo(async (repo) => {
      commitFile(repo, "src/trail.py", SAME_LINE["src/trail.py"] as string);
      commitFile(repo, "src/other.py", SAME_LINE["src/trail.py"] as string);
      const base = git(repo, ["rev-parse", "HEAD"]);
      expect(lawEdits(repo, base)).toEqual([]);
      commitFile(
        repo,
        "src/trail.py",
        "class Trail:\n    def hit(self, cost: int) -> bool:\n        return True\n",
      );
      const moved =
        "class Trail:\n    def hit(self, cost: int, force: bool) -> bool:  # gdp: law capped: used <= limit\n";
      commitFile(repo, "src/other.py", `${moved}        return True\n`);
      expect(lawEdits(repo, base)).toEqual(["src/other.py", "src/trail.py"]);
    }),
  );
});
