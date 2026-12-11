import { afterConflict } from "../kernel.js";
import type { MissionRecord, RebaseRecord, SliceRecord } from "../types.js";
import type { Effect, EffectResult, Snapshot } from "./types.js";

/**
 * How many builders one slice may get to resolve a conflicted rebase (spec Q25: one retry).
 * This limit stays in TypeScript for v0.2 (Q37 = A): a kernel decision needs a law in the user-owned
 * SPEC.bend. The kernel's `afterConflict` still decides reverify vs rebuild; this count turns a rebuild into a
 * block, which escalates the slice to a human, and decides whether a conflicted slice still holds its scope
 * and waits for its rebuild. v0.3: move it into SPEC.bend with the user.
 */
export const MAX_REBUILDS = 1;

/** Every reason that blocks a slice on a second conflicted rebase starts with this. */
export const REBASE_CONFLICT = "Rebase conflict:";

/** The slice was blocked because it still conflicts after its one builder resolve. For the card phase. */
export const isRebaseConflict = (lastError: string | null): boolean =>
  lastError?.startsWith(REBASE_CONFLICT) ?? false;

/** How many conflict file names a prompt or a stored reason names, and how long each may be. */
export const MAX_NAMED_FILES = 20;
export const MAX_NAME_LENGTH = 200;

/**
 * Conflict file names come from the repo, so before they reach a builder prompt or a stored reason:
 * control and format characters (newlines included) are stripped, each name is capped, and the list is
 * capped with "and N more". When `truncated` (the list was cut short), N is a lower bound: "and at least N more".
 */
export function fileList(files: readonly string[], truncated = false): string {
  if (files.length === 0) return "(no file named)";
  const named = files.slice(0, MAX_NAMED_FILES).map((f) => {
    const clean = f.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "");
    if (clean === "") return "(unprintable name)";
    return clean.length > MAX_NAME_LENGTH ? `${clean.slice(0, MAX_NAME_LENGTH)}...` : clean;
  });
  const more = files.length - named.length;
  if (truncated) return `${named.join(", ")} and ${more > 0 ? `at least ${more} ` : ""}more`;
  return more > 0 ? `${named.join(", ")} and ${more} more` : named.join(", ");
}

/** Slices whose rebase mark is still set: Captain's rebase of them did not end. */
export const rebaseMarked = (s: Snapshot): Set<string> =>
  new Set((s.rebases ?? []).filter((r) => r.rebasing).map((r) => r.sliceId));

/** Completed slices whose last rebase conflicted, with a rebuild left and no rebase of theirs in progress. */
function conflicted(s: Snapshot): { slice: SliceRecord; onto: string }[] {
  const byId = new Map((s.rebases ?? []).map((r) => [r.sliceId, r]));
  return s.slices.flatMap((slice) => {
    const r = byId.get(slice.id);
    const may =
      slice.status === "completed" &&
      r !== undefined &&
      !r.rebasing &&
      r.rebuilds < MAX_REBUILDS &&
      r.conflictOnto !== null;
    return may && r.conflictOnto !== null ? [{ slice, onto: r.conflictOnto }] : [];
  });
}

/**
 * Completed slices whose last rebase conflicted, with a rebuild left: whatever the integration head is now,
 * they may still need a builder, so they hold their scope against pending slices. This ends when the slice
 * merges, is blocked, rebases clean, or uses its rebuild, so no scope is held forever.
 */
export const holdingScope = (s: Snapshot): SliceRecord[] => conflicted(s).map((c) => c.slice);

/**
 * The slices of `holdingScope` whose rebase conflicted on the integration head as it still is: the next merge
 * would conflict the same way. While an overlapping slice is in progress they wait instead of merging and
 * rebasing again every step. A new integration head ends the wait: it may rebase clean.
 */
export function awaitingRebuild(s: Snapshot): SliceRecord[] {
  const head = s.integrationHead ?? null;
  return conflicted(s)
    .filter((c) => c.onto === head)
    .map((c) => c.slice);
}

/** The reason a clean rebase that dropped every commit blocks: the change is already upstream. */
export const ALREADY_UPSTREAM =
  "Rebase left no commits: the slice's changes are already on the integration branch, so there is nothing to merge";

/**
 * Rebases each completed slice that a step left mid-rebase (the store's mark is still set): the rebase
 * effect recovers the worktree first. Returns those slices, which skip review and merge in this step.
 */
export function rebasePhase(s: Snapshot, effects: Effect[]): Set<string> {
  const marked = rebaseMarked(s);
  const rebasing = new Set<string>();
  for (const slice of s.slices) {
    if (slice.status !== "completed" || !marked.has(slice.id)) continue;
    effects.push({ kind: "rebase", sliceId: slice.id });
    rebasing.add(slice.id);
  }
  return rebasing;
}

const files = (r: EffectResult): string =>
  fileList(Array.isArray(r.conflictFiles) ? (r.conflictFiles as unknown[]).map(String) : []);

/**
 * Follow-ups of the rebase path, or null for an effect it does not handle. A merge that conflicts rebases;
 * `kernel.afterConflict` picks what a rebase leads to: reverify, or a builder, sent once per slice.
 */
export function rebaseFollowUp(effect: Effect, result: EffectResult): Effect[] | null {
  if (!("sliceId" in effect)) return null;
  const { sliceId } = effect;
  if (effect.kind === "merge" && !result.ok && Array.isArray(result.conflictFiles)) {
    return [{ kind: "rebase", sliceId }];
  }
  if (effect.kind === "recover") {
    return result.ok
      ? []
      : [{ kind: "block", sliceId, reason: `Rebase could not be recovered: ${result.reason}` }];
  }
  if (effect.kind !== "rebase") return null;
  if (!result.ok) return [{ kind: "block", sliceId, reason: `Rebase could not run: ${result.reason}` }];
  if (afterConflict(result.clean === true) === "reverify") {
    const empty = typeof result.headSha === "string" && result.headSha === result.onto;
    return [empty ? { kind: "block", sliceId, reason: ALREADY_UPSTREAM } : { kind: "verify", sliceId }];
  }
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
  const where = rebase.conflictFiles.length > 0 ? ` in ${fileList(rebase.conflictFiles)}` : "";
  return [
    `This branch conflicts with ${mission.integrationBranch}${where}.`,
    `Run \`git rebase ${mission.integrationBranch}\`, resolve each conflict keeping this slice's intent,`,
    "finish the rebase, and leave the worktree clean. Do not merge into or push any other branch.",
  ].join(" ");
}
