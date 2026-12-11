import { afterConflict } from "../kernel.js";
import type { MissionRecord, RebaseRecord } from "../types.js";
import type { Effect, EffectResult, Snapshot } from "./types.js";

/** How many builders one slice may get to resolve a conflicted rebase (spec Q25: one retry). */
export const MAX_REBUILDS = 1;

/** Every reason that blocks a slice on a second conflicted rebase starts with this. */
export const REBASE_CONFLICT = "Rebase conflict:";

/** The slice was blocked because it still conflicts after its one builder resolve. For the card phase. */
export const isRebaseConflict = (lastError: string | null): boolean =>
  lastError?.startsWith(REBASE_CONFLICT) ?? false;

/**
 * Rebases each completed slice that a step left mid-rebase (the store's mark is still set): the rebase
 * effect recovers the worktree first. Returns those slices, which skip review and merge in this step.
 */
export function rebasePhase(s: Snapshot, effects: Effect[]): Set<string> {
  const marked = new Set((s.rebases ?? []).filter((r) => r.rebasing).map((r) => r.sliceId));
  const rebasing = new Set<string>();
  for (const slice of s.slices) {
    if (slice.status !== "completed" || !marked.has(slice.id)) continue;
    effects.push({ kind: "rebase", sliceId: slice.id });
    rebasing.add(slice.id);
  }
  return rebasing;
}

const files = (r: EffectResult): string => {
  const list = Array.isArray(r.conflictFiles) ? (r.conflictFiles as string[]) : [];
  return list.length > 0 ? list.join(", ") : "(no file named)";
};

/**
 * Follow-ups of the rebase path, or null for an effect it does not handle. A merge that conflicts rebases;
 * `kernel.afterConflict` picks what a rebase leads to: reverify, or a builder, sent once per slice.
 */
export function rebaseFollowUp(effect: Effect, result: EffectResult): Effect[] | null {
  const { sliceId } = effect;
  if (effect.kind === "merge" && !result.ok && Array.isArray(result.conflictFiles)) {
    return [{ kind: "rebase", sliceId }];
  }
  if (effect.kind !== "rebase") return null;
  if (!result.ok) return [{ kind: "block", sliceId, reason: `Rebase could not run: ${result.reason}` }];
  if (afterConflict(result.clean === true) === "reverify") return [{ kind: "verify", sliceId }];
  const rebuilds = typeof result.rebuilds === "number" ? result.rebuilds : 0;
  if (rebuilds >= MAX_REBUILDS) {
    const reason = `${REBASE_CONFLICT} still conflicts with the integration branch after a builder resolved it once, in ${files(result)}`;
    return [{ kind: "block", sliceId, reason }];
  }
  const reason = `Rebase onto the integration branch conflicted in ${files(result)}; a builder resolves it`;
  return [{ kind: "rebuild", sliceId, reason }];
}

/** The extra task for a builder sent to resolve a conflicted rebase, or null for an ordinary build. */
export function rebuildTask(
  mission: Pick<MissionRecord, "integrationBranch">,
  rebase: RebaseRecord | null,
): string | null {
  if (!rebase || rebase.rebuilds === 0) return null;
  const where = rebase.conflictFiles.length > 0 ? ` in ${rebase.conflictFiles.join(", ")}` : "";
  return [
    `This branch conflicts with ${mission.integrationBranch}${where}.`,
    `Run \`git rebase ${mission.integrationBranch}\`, resolve each conflict keeping this slice's intent,`,
    "finish the rebase, and leave the worktree clean. Do not merge into or push any other branch.",
  ].join(" ");
}
