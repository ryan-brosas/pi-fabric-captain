import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { checkProofs, type ProofContext, type ProofRun, planProofs } from "./proof-check.js";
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
 */
export async function blameIntegration(
  runs: readonly ProofRun[],
  ctx: BlameContext,
): Promise<ProofReceipt[]> {
  if (runs.every((r) => r.receipt.passed)) return runs.map((r) => r.receipt);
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
  const old = new Set(atBase.flatMap((r) => r.faults.map((f) => `${r.receipt.tool} ${f.key}`)));
  return runs.map(({ receipt, faults }) => {
    if (receipt.passed) return receipt;
    const known = faults.filter((f) => old.has(`${receipt.tool} ${f.key}`));
    if (known.length === 0) return receipt;
    if (known.length === faults.length) {
      return {
        ...receipt,
        reason: `${receipt.reason}; already fails at integration ${sha}: not caused by this slice`,
      };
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
  const tools = new Set(runs.filter((r) => !r.receipt.passed).map((r) => r.receipt.tool));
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

/** Removes the checkout and its registration, if any. */
function drop(ctx: BlameContext): void {
  git(ctx.worktree, ["worktree", "remove", "--force", ctx.baseDir]);
  fs.rmSync(ctx.baseDir, { recursive: true, force: true });
  git(ctx.worktree, ["worktree", "prune"]);
}
