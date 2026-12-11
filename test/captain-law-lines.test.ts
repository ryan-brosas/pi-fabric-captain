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
      expect(planProofs(repo, all, false)).toEqual(gdp(Object.keys(LAWS)));
      expect(planProofs(repo, Object.keys(NOT_LAWS), false)).toEqual([]);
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
