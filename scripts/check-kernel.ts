// Proof gate for the Captain kernel in src/captain/kernel. Run by `bun run check`.
//   1. bend is the pinned version.
//   2. `bend PROOF.bend --verdict` prints ALL PROOFS CHECK.
//   3. kernel.mjs is byte for byte what main.bend compiles to.
//   4. Every broken kernel below still compiles, and --verdict rejects it.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BEND_VERSION = "2.0.41";
const KERNEL = path.resolve(import.meta.dir, "../src/captain/kernel");
const FILES = ["SPEC.bend", "LAWS.bend", "main.bend", "PROOF.bend"];

// Each mutant breaks one agreed rule in main.bend. --verdict type-checks every def in PROOF.bend, so a
// mutant may be caught by a law or by a PROOF.bend theorem with no law (the unknown-token-spend gate). If main.bend changes so an anchor no longer
// matches, move the anchor to the new code; never delete a mutant to make this check pass.
const MUTANTS: Array<{ name: string; from: string; to: string }> = [
  {
    name: "writes main",
    from: "    case Spec.Main{}:\n      False{}",
    to: "    case Spec.Main{}:\n      True{}",
  },
  { name: "starts at the cap", from: "      (spent < cap : Nat)", to: "      (spent <= cap : Nat)" },
  {
    name: "stops at the cap, ignoring grace",
    from: "((cap + grace : Nat) <= spent : Nat)",
    to: "(cap <= spent : Nat)",
  },
  { name: "overbooks the slot pool", from: "(live < cap : Nat)", to: "(live <= cap : Nat)" },
  { name: "skips agy-reviewer up to 100 lines", from: "(80n < lines : Nat)", to: "(100n < lines : Nat)" },
  {
    name: "counts reviews of an older change",
    from: "(same_lens(lens, l) && passed && same_change)",
    to: "(same_lens(lens, l) && passed)",
  },
  {
    name: "trusts verify at an old SHA",
    from: "      passed && clean && same_commit",
    to: "      passed && clean",
  },
  {
    name: "merges oversized diffs",
    from: "verified(v) && Bool.not(too_big(r))",
    to: "verified(v) && True{}",
  },
  {
    name: "retries past the cap",
    from: "allow((retries < max_retries : Nat) && budget, Spec.Retry{})",
    to: "allow(budget, Spec.Retry{})",
  },
  {
    name: "splits past the depth limit",
    from: "allow((depth < max_depth : Nat) && budget, Spec.Split{})",
    to: "allow(budget, Spec.Split{})",
  },
  {
    name: "retries on a malformed judge answer",
    from: "    case Spec.JudgeMalformed{}:\n      Spec.Escalate{}",
    to: "    case Spec.JudgeMalformed{}:\n      Spec.Retry{}",
  },
  {
    name: "lets the judge retry after a failed security or formal review",
    from: "allow(Bool.not(hard(c)), judged(",
    to: "allow(True{}, judged(",
  },
  {
    name: "treats a failed security review as retryable",
    from: "    case Spec.SecurityReviewer{}:\n      True{}",
    to: "    case Spec.SecurityReviewer{}:\n      False{}",
  },
  {
    name: "starts on an unknown token spend under a token cap",
    from: "may_start(t, m, d) && Bool.not(set(t) && read_failed)",
    to: "may_start(t, m, d) && Bool.not(False{} && read_failed)",
  },
  {
    name: "blocks starts on an unknown token spend with no token cap",
    from: "Bool.not(set(t) && read_failed)",
    to: "Bool.not(True{} && read_failed)",
  },
  {
    name: "pauses a mission with no token cap on a blind worker",
    from: "  set(t) && blind\n",
    to: "  True{} && blind\n",
  },
  {
    name: "never pauses on a blind worker",
    from: "  set(t) && blind\n",
    to: "  set(t) && False{}\n",
  },
  {
    name: "cleans up before main has the work",
    from: "    case Spec.Landed{}:\n      contained",
    to: "    case Spec.Landed{}:\n      True{}",
  },
];

function bend(cwd: string, ...args: string[]): string {
  const r = spawnSync("bend", args, {
    cwd,
    encoding: "utf8",
    timeout: 600_000,
    env: { ...process.env, BEND_NO_TELEMETRY: "1" },
  });
  if (r.error) {
    throw new Error(
      `cannot run bend (${r.error.message}); install Bend ${BEND_VERSION}, see .github/actions/setup-bend`,
    );
  }
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}

function run(tmp: string): void {
  const version = bend(KERNEL, "version").trim().split("\n")[0];
  if (version !== `bend ${BEND_VERSION}`) throw new Error(`need bend ${BEND_VERSION}, found "${version}"`);

  const verdict = bend(KERNEL, "PROOF.bend", "--verdict");
  if (!verdict.includes("ALL PROOFS CHECK"))
    throw new Error(
      `PROOF.bend --verdict failed (it needs Lean 4.34.0, see .github/actions/setup-bend):\n${verdict}`,
    );
  console.log("check:kernel: PROOF.bend --verdict: ALL PROOFS CHECK");

  const built = path.join(tmp, "kernel.mjs");
  const out = bend(KERNEL, "main.bend", "-o", built);
  if (!fs.existsSync(built)) throw new Error(`bend main.bend -o failed:\n${out}`);
  if (!fs.readFileSync(built).equals(fs.readFileSync(path.join(KERNEL, "kernel.mjs")))) {
    throw new Error("kernel.mjs does not match main.bend: run `bun run build:kernel` and commit it");
  }
  console.log("check:kernel: kernel.mjs matches main.bend");

  const dir = path.join(tmp, "mutant");
  for (const m of MUTANTS) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir);
    for (const f of FILES) fs.copyFileSync(path.join(KERNEL, f), path.join(dir, f));
    const main = fs.readFileSync(path.join(dir, "main.bend"), "utf8");
    if (main.split(m.from).length !== 2) {
      throw new Error(`mutant "${m.name}": its anchor must match main.bend exactly once; move it`);
    }
    fs.writeFileSync(path.join(dir, "main.bend"), main.split(m.from).join(m.to));
    const compiles = bend(dir, "main.bend", "--check-only");
    if (!compiles.includes("ALL PROOFS CHECK")) {
      throw new Error(`mutant "${m.name}" does not compile, so it tests nothing:\n${compiles}`);
    }
    if (!bend(dir, "PROOF.bend", "--verdict").includes("SOME PROOFS FAIL")) {
      throw new Error(`mutant "${m.name}" passed --verdict: the laws do not catch it`);
    }
  }
  console.log(`check:kernel: all ${MUTANTS.length} broken kernels rejected`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-kernel-"));
try {
  run(tmp);
} catch (e) {
  console.error(`check:kernel: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
