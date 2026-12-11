import { describe, expect, test } from "bun:test";
import path from "node:path";
import { prepareBaseWorktree, prepareSliceWorktree, verifySlice } from "../src/captain/git-refinery.js";
import { lawEdits, planProofs, runProofs } from "../src/captain/proof-check.js";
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
      ]);
    }),
  );
});
