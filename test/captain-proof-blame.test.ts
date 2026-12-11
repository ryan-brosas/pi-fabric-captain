import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { prepareBaseWorktree, prepareSliceWorktree, verifySlice } from "../src/captain/git-refinery.js";
import type { ProofOptions } from "../src/captain/proof-check.js";
import type { CaptainStore } from "../src/captain/store.js";
import { fakes } from "./proof-fixtures.js";
import { commitFile, git, withRepo } from "./step-fixtures.js";

/** This checkout's pinned gdp-wired runs the real checks. */
const BIN = path.resolve(import.meta.dir, "../node_modules/.bin");
const PATH = [BIN, process.env.PATH ?? ""].join(path.delimiter);
/** PATH without any folder that holds `go`. */
const NO_GO = PATH.split(path.delimiter)
  .filter((d) => path.isAbsolute(d) && !fs.existsSync(path.join(d, "go")))
  .join(path.delimiter);

const MATH =
  "export function fits(used: number, cost: number, limit: number): boolean {\n  return used + cost <= limit;\n}\n";
const WEAK = MATH.replace("<= limit;", "<= limit + 1;");
const LAW = [
  'import { fits } from "./math.ts";\n\nexport class Trail {\n  used = 0;\n\n',
  "  // gdp: law capped: used <= 100\n  hit(cost: number): boolean {\n",
  "    if (cost < 0 || !fits(this.used, cost, 100)) return false;\n    this.used += cost;\n    return true;\n  }\n}\n",
].join("");
const GO = {
  "go/go.mod": "module trail\n\ngo 1.22\n",
  "go/a.go": [
    "package trail\n\ntype Trail struct {\n\tUsed  uint\n\tLimit uint\n}\n\n// gdp: law capped: Used <= Limit\n",
    "func (t *Trail) Hit(cost uint) bool {\n\tif t.Used+cost > t.Limit {\n\t\treturn false\n\t}\n",
    "\tt.Used += cost\n\treturn true\n}\n",
  ].join(""),
};

/** Verifies one slice that commits `file` over the repo's HEAD, with the real gdp-wired on `path`. */
async function verifyEdit(
  store: CaptainStore,
  file: string,
  body: string,
  path_ = PATH,
  proof: ProofOptions = { env: { ...process.env, PATH: path_ } },
) {
  store.initMission({ slug: "m", goal: "Blame" });
  prepareBaseWorktree(store, "m");
  store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["**"] });
  expect(store.claimSlice("m", "a").ok).toBe(true);
  const wt = prepareSliceWorktree(store, "m", "a").worktreePath;
  commitFile(wt, file, body);
  const receipt = await verifySlice(store, "m", "a", {
    commands: ["true"],
    proof,
  });
  // The checkout at the base is gone, and git no longer lists it.
  expect(git(wt, ["worktree", "list"])).not.toContain("proof-base");
  return receipt.proofs?.[0];
}

describe("a proof check that already fails at the integration head says so (4.6 MF7)", () => {
  test(
    "a broken base law and a slice that edits an unrelated file: not caused by this slice",
    withRepo(async (repo, store) => {
      commitFile(repo, "src/math.ts", WEAK);
      commitFile(repo, "src/law.ts", LAW);
      const base = git(repo, ["rev-parse", "HEAD"]);
      const r = await verifyEdit(store, "src/other.py", "x = 1\n");
      expect(r).toMatchObject({ tool: "gdp-wired", passed: false, exitCode: 1 });
      expect(r?.reason).toBe(
        `exited 1: src/law.ts capped: broken; already fails at integration ${base.slice(0, 12)}: not caused by this slice`,
      );
    }),
    180_000,
  );

  test(
    "a slice that breaks a passing law is blamed for it",
    withRepo(async (repo, store) => {
      commitFile(repo, "src/math.ts", MATH);
      commitFile(repo, "src/law.ts", LAW);
      const r = await verifyEdit(store, "src/math.ts", WEAK);
      expect(r).toMatchObject({
        tool: "gdp-wired",
        passed: false,
        reason: "exited 1: src/law.ts capped: broken",
      });
    }),
    180_000,
  );

  test(
    "a Go law with no go on PATH: gdp-wired could not run, and why",
    withRepo(async (repo, store) => {
      expect(Bun.which("go", { PATH: NO_GO })).toBeNull();
      for (const [f, body] of Object.entries(GO)) commitFile(repo, f, body);
      const base = git(repo, ["rev-parse", "HEAD"]);
      const r = await verifyEdit(store, "go/other.go", "package trail\n", NO_GO);
      expect(r).toMatchObject({ tool: "gdp-wired", passed: false, exitCode: 2 });
      expect(r?.reason).toStartWith("gdp-wired could not run (exited 2): ");
      expect(r?.reason).toContain("go ENOENT");
      expect(r?.reason).toEndWith(
        `already fails at integration ${base.slice(0, 12)}: not caused by this slice`,
      );
    }),
    180_000,
  );
});

const LAW_AT = (name: string, limit: number) =>
  LAW.replace("class Trail", `class ${name}`).replace("cost, 100)", `cost, ${limit})`);

describe("the base re-run excuses only what already failed there (4.6 MF9)", () => {
  test(
    "a slice that breaks a passing law next to an already-broken one is blamed for the new one",
    withRepo(async (repo, store) => {
      commitFile(repo, "src/math.ts", MATH);
      commitFile(repo, "src/a.ts", LAW_AT("A", 100));
      commitFile(repo, "src/b.ts", LAW_AT("B", 101));
      const base = git(repo, ["rev-parse", "HEAD"]);
      const r = await verifyEdit(store, "src/math.ts", WEAK);
      expect(r).toMatchObject({ tool: "gdp-wired", passed: false, exitCode: 1 });
      expect(r?.reason).toBe(
        `exited 1: src/a.ts capped: broken; src/b.ts capped: broken; of these, already failing at integration ${base.slice(0, 12)}: src/b.ts capped: broken`,
      );
      expect(r?.reason).not.toContain("not caused by this slice");
    }),
    180_000,
  );
});

describe("a check that proves nothing is never excused (4.6 N3)", () => {
  /** The fake gdp-wired in `mode`, each check cut at 300 ms. */
  const cut = (mode: string) => {
    const f = fakes();
    f.mode("gdp-wired", mode);
    return { ...f.options, timeoutMs: 300, killGraceMs: 100 };
  };

  for (const [mode, reason] of [
    ["hang", "timed out after 300 ms"],
    ["selfkill", "killed by SIGKILL"],
  ] as const) {
    test(
      `${reason} at the slice: no base re-run, no excuse`,
      withRepo(async (repo, store) => {
        commitFile(repo, "src/law.ts", LAW);
        const r = await verifyEdit(store, "src/math.ts", WEAK, PATH, cut(mode));
        expect(r).toMatchObject({ tool: "gdp-wired", passed: false, reason });
      }),
      60_000,
    );
  }

  test(
    "a base re-run cut short excuses nothing and says the integration head was not checked",
    withRepo(async (repo, store) => {
      commitFile(repo, "src/law.ts", LAW);
      const base = git(repo, ["rev-parse", "HEAD"]);
      const r = await verifyEdit(store, "src/math.ts", WEAK, PATH, cut("basehang"));
      expect(r).toMatchObject({
        tool: "gdp-wired",
        passed: false,
        reason: `exited 1; integration ${base.slice(0, 12)} not checked: timed out after 300 ms`,
      });
    }),
    60_000,
  );
});
