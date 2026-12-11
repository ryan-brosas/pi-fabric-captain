import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareBaseWorktree, prepareSliceWorktree, verifySlice } from "../src/captain/git-refinery.js";
import { bendWhere } from "../src/captain/proof-check.js";
import { resolveTools, toolHomeDirs } from "../src/captain/service/tools.js";
import type { CaptainStore } from "../src/captain/store.js";
import { fakes } from "./proof-fixtures.js";
import { commitFile, git, withRepo } from "./step-fixtures.js";

/** What real bend 2.0.41 printed for each failure (/tmp/m46r7/bend, re-run for 4.6b), worktree path `W`. */
const OUT = {
  parseMain:
    "SOME PROOFS FAIL\nError:\n- expected : a name\n- observed : ':'\nLocation:\n10 |   3\n11>| def broken(:\n   |            ^\n12 | \n--> W/k/main.bend:11:12\n",
  parseProof:
    "SOME PROOFS FAIL\nError:\n- expected : a name\n- observed : '>'\nLocation:\n12>| def x_ok( -> {\n--> W/k/PROOF.bend:12:12\n",
  missingImport:
    "SOME PROOFS FAIL\nError:\n- message  : no such file: W/k/nope.bend\nLocation:\n2>| import ./nope.bend as K\n--> W/k/PROOF.bend:2:8\n",
  typeMain:
    'SOME PROOFS FAIL\nError:\n- expected : U32\n- observed : String\nLocation: b\n7>|   "s"\n--> W/k/main.bend:7:3\n',
};

describe("bendWhere: where a failed bend --verdict failed (4.6b N16, N17)", () => {
  test("a Location name wins; else the --> place, relative to the PROOF.bend folder; else null", () => {
    const at = (o: string, w: string) => bendWhere(o.replaceAll("W/", `${w}/`), `${w}/k/PROOF.bend`);
    expect(at(OUT.typeMain, "/a")).toBe("b");
    expect(at(OUT.parseMain, "/a")).toBe("main.bend:11:12");
    expect(at(OUT.parseProof, "/a")).toBe("PROOF.bend:12:12");
    expect(at(OUT.missingImport, "/a")).toBe("PROOF.bend:2:8");
    // The same failure in another checkout gives the same place.
    expect(at(OUT.parseMain, "/b/proof-base/a")).toBe(at(OUT.parseMain, "/a"));
    expect(bendWhere("SOME PROOFS FAIL\nLocation:\n", "/a/k/PROOF.bend")).toBeNull();
  });
});

/** A fake bend that prints `slice` in a slice worktree and `base` in the proof-base checkout. */
function bendPrinting(slice: string, base: string): ReturnType<typeof fakes> {
  const f = fakes([]);
  // Like real bend, the place is absolute: `W` becomes the checkout the PROOF.bend sits in.
  const say = (s: string) => `printf '%s' '${s.replaceAll("'", "'\\''")}' | sed "s#W/k#$(dirname "$1")#g"`;
  const script = `#!/bin/sh\ncase "$1" in\n  */proof-base/*) ${say(base)} ;;\n  *) ${say(slice)} ;;\nesac\nexit 1\n`;
  for (const t of ["bend", "lean"]) fs.writeFileSync(path.join(f.bin, t), script, { mode: 0o755 });
  return f;
}

async function bendReason(
  store: CaptainStore,
  slice: Record<string, string>,
  proof: Parameters<typeof verifySlice>[3],
): Promise<string | null | undefined> {
  store.initMission({ slug: "m", goal: "B" });
  prepareBaseWorktree(store, "m");
  store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["**"] });
  expect(store.claimSlice("m", "a").ok).toBe(true);
  const wt = prepareSliceWorktree(store, "m", "a").worktreePath;
  for (const [f, s] of Object.entries(slice)) commitFile(wt, f, s);
  const r = await verifySlice(store, "m", "a", { commands: ["true"], ...proof });
  return r.proofs?.find((p) => p.tool === "bend")?.reason;
}

describe("a nameless bend failure is keyed by its place, or never excused (4.6b N16)", () => {
  test(
    "R1: base fails parsing main.bend, the slice another place in PROOF.bend: not excused",
    withRepo(async (repo, store) => {
      commitFile(repo, "k/PROOF.bend", "x\n");
      const f = bendPrinting(OUT.parseProof, OUT.parseMain);
      const reason = await bendReason(store, { "k/main.bend": "y\n" }, { proof: f.options });
      expect(reason).toBe("exited 1 at PROOF.bend:12:12");
    }),
    60_000,
  );

  test(
    "the same place at base excuses it",
    withRepo(async (repo, store) => {
      commitFile(repo, "k/PROOF.bend", "x\n");
      const base = git(repo, ["rev-parse", "HEAD"]).slice(0, 12);
      // Each side's absolute path is its own checkout's.
      const f = bendPrinting(OUT.parseMain, OUT.parseMain);
      const reason = await bendReason(store, { "k/main.bend": "y\n" }, { proof: f.options });
      expect(reason).toBe(`exited 1 at main.bend:11:12; already fails at integration ${base}`);
    }),
    60_000,
  );

  test(
    "no name and no place: never excused, even by the same output at base, which is not run",
    withRepo(async (repo, store) => {
      commitFile(repo, "k/PROOF.bend", "x\n");
      const f = bendPrinting("SOME PROOFS FAIL\nLocation:\n", "SOME PROOFS FAIL\nLocation:\n");
      fs.writeFileSync(
        path.join(f.bin, "bend"),
        `#!/bin/sh\necho "$1" >> "$(dirname "$0")/bend.args"\nprintf 'SOME PROOFS FAIL\\nLocation:\\n'\nexit 1\n`,
        { mode: 0o755 },
      );
      const reason = await bendReason(store, { "k/main.bend": "y\n" }, { proof: f.options });
      expect(reason).toBe("exited 1");
      expect(f.args("bend")).not.toContain("proof-base");
    }),
    60_000,
  );
});

const realBend = resolveTools(["bend", "lean"], process.env.PATH ?? "", toolHomeDirs(os.homedir()));
const MAIN = "import Base\n\ndef a() -> U32:\n  1\n\ndef b() -> U32:\n  2\n";
const PROOF =
  "import Base\nimport ./main.bend as K\n\ndef a_ok() -> {K.a() == 1 : U32}:\n  {==}\n\ndef b_ok() -> {K.b() == 2 : U32}:\n  {==}\n";

describe("real bend 2.0.41 (skipped when bend or lean is missing)", () => {
  test.skipIf(realBend.missing.length > 0)(
    "a new parse error in main.bend is not excused by a base parse error at another place in PROOF.bend",
    withRepo(async (repo, store) => {
      commitFile(repo, "k/main.bend", MAIN);
      commitFile(repo, "k/PROOF.bend", `${PROOF}def x_ok( -> {\n`);
      const dirs = realBend.pins.map((p) => path.dirname(p.path));
      const env = { PATH: [...dirs, "/usr/bin", "/bin"].join(":"), HOME: os.homedir() };
      const reason = await bendReason(
        store,
        { "k/main.bend": `${MAIN}def broken(:\n` },
        { proof: { env, timeoutMs: 120_000, killGraceMs: 200 } },
      );
      expect(reason).toBe("exited 1 at main.bend:8:12");
    }),
    300_000,
  );

  test.skipIf(realBend.missing.length > 0)(
    "R1 (reviewer repro): bend stops at the base's main.bend parse error before the slice's, so it prints the same place",
    withRepo(async (repo, store) => {
      commitFile(repo, "k/main.bend", `${MAIN}def broken(:\n`);
      commitFile(repo, "k/PROOF.bend", PROOF);
      const base = git(repo, ["rev-parse", "HEAD"]).slice(0, 12);
      const dirs = realBend.pins.map((p) => path.dirname(p.path));
      const env = { PATH: [...dirs, "/usr/bin", "/bin"].join(":"), HOME: os.homedir() };
      const reason = await bendReason(
        store,
        { "k/PROOF.bend": `${PROOF}def x_ok( -> {\n` },
        { proof: { env, timeoutMs: 120_000, killGraceMs: 200 } },
      );
      expect(reason).toBe(`exited 1 at main.bend:8:12; already fails at integration ${base}`);
    }),
    300_000,
  );

  test.skipIf(realBend.missing.length > 0)(
    "N17: a type error in a main.bend definition says `at b`, and base excuses the same one",
    withRepo(async (repo, store) => {
      const bad = MAIN.replace("  2\n", '  "s"\n');
      commitFile(repo, "k/main.bend", bad);
      commitFile(repo, "k/PROOF.bend", PROOF);
      const base = git(repo, ["rev-parse", "HEAD"]).slice(0, 12);
      const dirs = realBend.pins.map((p) => path.dirname(p.path));
      const env = { PATH: [...dirs, "/usr/bin", "/bin"].join(":"), HOME: os.homedir() };
      const reason = await bendReason(
        store,
        { "k/main.bend": `${bad}\n` },
        { proof: { env, timeoutMs: 120_000, killGraceMs: 200 } },
      );
      expect(reason).toBe(`exited 1 at b; already fails at integration ${base}`);
    }),
    300_000,
  );
});
