import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { prepareBaseWorktree, prepareSliceWorktree, verifySlice } from "../src/captain/git-refinery.js";
import type { ProofOptions } from "../src/captain/proof-check.js";
import { runMission } from "../src/captain/step/drive.js";
import type { CaptainStore } from "../src/captain/store.js";
import { fakes } from "./proof-fixtures.js";
import { commitFile, FakeHost, FakeJudge, fast, git, withRepo } from "./step-fixtures.js";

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
  return (await verifyAll(store, file, body, proof))[0];
}

/** `verifyEdit`, with every proof receipt. */
async function verifyAll(store: CaptainStore, file: string, body: string, proof: ProofOptions) {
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
  return receipt.proofs ?? [];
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
    "output past the cap at the slice: no base re-run, no excuse (N5)",
    withRepo(async (repo, store) => {
      commitFile(repo, "src/law.ts", LAW);
      const f = fakes();
      f.mode("gdp-wired", "flood");
      const r = await verifyEdit(store, "src/math.ts", WEAK, PATH, { ...f.options, maxOutputBytes: 1000 });
      expect(r).toMatchObject({
        tool: "gdp-wired",
        passed: false,
        reason: "gave too much output (over 1000 bytes)",
      });
      expect(f.args("gdp-wired")).not.toContain("proof-base");
    }),
    60_000,
  );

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

/**
 * Fake bend and lean: k1/PROOF.bend fails everywhere; k2/PROOF.bend passes only in the base checkout. Both name
 * the proof they stop at, as real bend does: a failure with no name nor place is never excused (N16).
 */
const BEND_K = `#!/bin/sh
case "$1" in
  */proof-base/*/k2/*) echo "ALL PROOFS CHECK"; exit 0 ;;
  */k1/*|*/k2/*) printf 'SOME PROOFS FAIL\nLocation: k_ok\n'; exit 1 ;;
esac
echo "ALL PROOFS CHECK"; exit 0
`;

/** Fake bend and lean like real bend 2.0.41: l1's slice stops at b_ok, base at c_ok; l2 stops at c_ok in both. */
const BEND_L = `#!/bin/sh
case "$1" in
  */proof-base/*/l1/*|*/l2/*) printf 'SOME PROOFS FAIL\\nLocation: c_ok\\n10 | def c_ok()\\n'; exit 1 ;;
  */l1/*) printf 'SOME PROOFS FAIL\\nLocation: b_ok\\n7 | def b_ok()\\n'; exit 1 ;;
esac
echo "ALL PROOFS CHECK"; exit 0
`;

describe("a failing bend check names the proof bend stopped at (4.6 N14)", () => {
  test(
    "the slice stops at an earlier proof than base: not excused; the same proof: already fails",
    withRepo(async (repo, store) => {
      const f = fakes([]);
      for (const t of ["bend", "lean"]) fs.writeFileSync(path.join(f.bin, t), BEND_L, { mode: 0o755 });
      commitFile(repo, "l1/PROOF.bend", "x\n");
      commitFile(repo, "l2/PROOF.bend", "x\n");
      const base = git(repo, ["rev-parse", "HEAD"]).slice(0, 12);
      const r = await verifyAll(store, "l1/main.bend", "def main() -> u32:\n  0\n", f.options);
      expect(r.map((p) => [p.files[0], p.reason])).toEqual([
        ["l1/PROOF.bend", "exited 1 at b_ok"],
        ["l2/PROOF.bend", `exited 1 at c_ok; already fails at integration ${base}`],
      ]);
    }),
    60_000,
  );
});

describe("a fault is excused only by the same fault on the same files at base (4.6 MF10)", () => {
  test(
    "two PROOF.bend files: k1 fails everywhere and is excused; k2 passes at base, so the slice is blamed",
    withRepo(async (repo, store) => {
      const f = fakes([]);
      for (const t of ["bend", "lean"]) fs.writeFileSync(path.join(f.bin, t), BEND_K, { mode: 0o755 });
      commitFile(repo, "k1/PROOF.bend", "x\n");
      commitFile(repo, "k2/PROOF.bend", "x\n");
      const base = git(repo, ["rev-parse", "HEAD"]).slice(0, 12);
      const r = await verifyAll(store, "k2/main.bend", "def main() -> u32:\n  0\n", f.options);
      // bend stops at a file's first failing proof, so it never says "not caused by this slice".
      expect(r.map((p) => [p.files[0], p.reason])).toEqual([
        ["k1/PROOF.bend", `exited 1 at k_ok; already fails at integration ${base}`],
        ["k2/PROOF.bend", "exited 1 at k_ok"],
      ]);
    }),
    60_000,
  );

  test(
    "gdp-wired with no report: a base run on other law files excuses nothing",
    withRepo(async (repo, store) => {
      commitFile(repo, "src/a.ts", LAW);
      const f = fakes();
      f.mode("gdp-wired", "fail");
      // The slice adds a law file: the base re-run checks only src/a.ts.
      expect(await verifyEdit(store, "src/b.ts", LAW_AT("B", 100), PATH, f.options)).toMatchObject({
        tool: "gdp-wired",
        files: ["src/a.ts", "src/b.ts"],
        reason: "exited 1",
      });
      expect(f.args("gdp-wired")).toContain("proof-base");
    }),
    60_000,
  );

  test(
    "gdp-wired with no report on the same law files at base is excused",
    withRepo(async (repo, store) => {
      commitFile(repo, "src/a.ts", LAW);
      const base = git(repo, ["rev-parse", "HEAD"]).slice(0, 12);
      const f = fakes();
      f.mode("gdp-wired", "fail");
      expect(await verifyEdit(store, "src/other.py", "x = 1\n", PATH, f.options)).toMatchObject({
        tool: "gdp-wired",
        reason: `exited 1; already fails at integration ${base}: not caused by this slice`,
      });
    }),
    60_000,
  );
});

describe("a slice that changes only a non-law file and breaks a law escalates as law-guard (4.6 N8)", () => {
  test(
    "runMission with the real gdp-wired: no judge, no reviewer, no merge",
    withRepo(async (repo, store) => {
      commitFile(repo, "src/math.ts", MATH);
      commitFile(repo, "src/law.ts", LAW);
      store.initMission({ slug: "m", goal: "Law" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["src/**"] });
      const host = new FakeHost({ a: { onBuild: (req) => commitFile(req.cwd, "src/math.ts", WEAK) } });
      const judge = new FakeJudge([{ answer: "retry" }]);
      const proof = { env: { ...process.env, PATH } };
      await runMission(store, "m", { host, judge, ...fast, proof, wait: async () => {} });
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      const escalations = store.failures.escalations("m");
      expect(escalations).toMatchObject([
        { trigger: "failure", cause: { kind: "review", lens: "law-guard" } },
      ]);
      expect(escalations[0]?.reason).toContain(
        "proof check gdp-wired on src/law.ts: exited 1: src/law.ts capped: broken",
      );
      expect(judge.asked).toEqual([]);
      expect(host.started.map((r) => r.role)).toEqual(["builder"]);
      expect(git(repo, ["rev-parse", "captain/m/integration"])).toBe(git(repo, ["rev-parse", "main"]));
    }),
    180_000,
  );
});
