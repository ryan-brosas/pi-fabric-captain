import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { checkProofs, type ProofContext, type ProofFault, type ProofRun, planProofs } from "./proof-check.js";
import type { ProofReceipt } from "./types.js";

/** Where and against what a slice's failed proof checks run again. */
export interface BlameContext {
  /** The slice's worktree, whose git adds the detached checkout. */
  worktree: string;
  /** The slice's merge-base with the integration branch. */
  base: string;
  /** The folder for that checkout: removed first and after. */
  baseDir: string;
  /** The slice's changed paths and whether it touched a `.bend` file, to plan the same checks at `base`. */
  changedFiles: readonly string[];
  bendTouched: boolean;
  proof: Omit<ProofContext, "worktree">;
}

const git = (cwd: string, args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });

/**
 * Each run's receipt, a failed one's reason saying which of its faults already fail at the integration
 * head (`base`), so a card blames the slice only for what it broke (4.6 MF7). The same tool's checks run
 * once on a detached checkout of `base`, planned as at the slice. Only `reason` changes: the slice still
 * fails, and escalates. When the checkout can't be made, the reason says so and nothing else changes.
 * A fault that proves nothing (`inconclusive`: timed out, killed by a signal, past the output cap) is never
 * excused, and a run with only those is not run again; a base run cut short excuses nothing and says so (N3).
 * A bend run says only `already fails at integration`, never `not caused by this slice`: bend 2.0.41 stops at
 * the first failing proof in a file, so a slice that breaks a second proof prints what the base printed (MF10).
 */
export async function blameIntegration(
  runs: readonly ProofRun[],
  ctx: BlameContext,
): Promise<ProofReceipt[]> {
  if (!runs.some(conclusive)) return runs.map((r) => r.receipt);
  const sha = ctx.base.slice(0, 12);
  let atBase: ProofRun[];
  try {
    atBase = await checkBase(runs, ctx);
  } catch (e) {
    const note = `; integration ${sha} not checked: ${e instanceof Error ? e.message : String(e)}`;
    return runs.map((r) =>
      r.receipt.passed ? r.receipt : { ...r.receipt, reason: `${r.receipt.reason}${note}` },
    );
  }
  const cutShort = new Map<string, string>();
  for (const r of atBase) {
    if (r.faults.some((f) => f.inconclusive)) cutShort.set(r.receipt.tool, r.receipt.reason ?? "");
  }
  const old = new Set(
    atBase
      .filter((r) => !cutShort.has(r.receipt.tool))
      .flatMap((r) => r.faults.map((f) => `${r.receipt.tool} ${f.key}`)),
  );
  return runs.map(({ receipt, faults }) => {
    if (receipt.passed) return receipt;
    const cut = cutShort.get(receipt.tool);
    if (cut !== undefined)
      return { ...receipt, reason: `${receipt.reason}; integration ${sha} not checked: ${cut}` };
    const known = faults.filter((f) => excusable(f) && old.has(`${receipt.tool} ${f.key}`));
    if (known.length === 0) return receipt;
    if (known.length === faults.length) {
      const why = receipt.tool === "bend" ? "" : ": not caused by this slice";
      return { ...receipt, reason: `${receipt.reason}; already fails at integration ${sha}${why}` };
    }
    const names = known.slice(0, 5).map((f) => f.text);
    const more = known.length > 5 ? `; and ${known.length - 5} more` : "";
    return {
      ...receipt,
      reason: `${receipt.reason}; of these, already failing at integration ${sha}: ${names.join("; ")}${more}`,
    };
  });
}

/** The failed runs' tools, planned and checked again on a detached checkout of `base`, then removed. */
async function checkBase(runs: readonly ProofRun[], ctx: BlameContext): Promise<ProofRun[]> {
  const tools = new Set(runs.filter(conclusive).map((r) => r.receipt.tool));
  fs.mkdirSync(path.dirname(ctx.baseDir), { recursive: true });
  if (fs.lstatSync(path.dirname(ctx.baseDir)).isSymbolicLink()) {
    throw new Error(`${path.dirname(ctx.baseDir)} is a symlink`);
  }
  drop(ctx);
  const add = git(ctx.worktree, ["worktree", "add", "--detach", ctx.baseDir, ctx.base]);
  if (add.status !== 0) throw new Error(`git worktree add failed: ${(add.stderr ?? "").trim()}`);
  try {
    const plans = planProofs(ctx.baseDir, ctx.changedFiles, ctx.bendTouched).filter((p) => tools.has(p.tool));
    return await checkProofs(plans, {
      ...ctx.proof,
      worktree: ctx.baseDir,
      logPrefix: `${ctx.proof.logPrefix}-integration`,
    });
  } finally {
    drop(ctx);
  }
}

/** A fault base may excuse: one that says something about the laws (N3) and can be matched there (N16). */
const excusable = (f: ProofFault): boolean => !f.inconclusive && !f.unkeyed;

/** A failed run with a fault base may excuse: the only kind worth checking at base. */
const conclusive = (r: ProofRun): boolean => !r.receipt.passed && r.faults.some(excusable);

/** Removes the checkout and its registration, if any. */
function drop(ctx: BlameContext): void {
  git(ctx.worktree, ["worktree", "remove", "--force", ctx.baseDir]);
  fs.rmSync(ctx.baseDir, { recursive: true, force: true });
  git(ctx.worktree, ["worktree", "prune"]);
}
