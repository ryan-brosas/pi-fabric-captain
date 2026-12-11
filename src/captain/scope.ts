import type { SliceRecord } from "./types.js";

/** The literal path before a glob's first wildcard. `open` means a wildcard continues its last segment (`src/foo*`). */
function scopePrefix(glob: string): { base: string; open: boolean } {
  const cleaned = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  const wildcardIdx = cleaned.search(/[*?[{]/);
  if (wildcardIdx === -1) return { base: cleaned.replace(/\/+$/, ""), open: false };
  const base = cleaned.slice(0, wildcardIdx);
  return { base: base.replace(/\/+$/, ""), open: base !== "" && !base.endsWith("/") };
}

export function scopesOverlap(a: string, b: string): boolean {
  const pa = scopePrefix(a);
  const pb = scopePrefix(b);
  if (!pa.base || !pb.base) return true;
  if (pa.base === pb.base) return true;
  if (pa.open && pb.base.startsWith(pa.base)) return true;
  if (pb.open && pa.base.startsWith(pb.base)) return true;
  return pa.base.startsWith(`${pb.base}/`) || pb.base.startsWith(`${pa.base}/`);
}

const cleanGlob = (glob: string): string => glob.replace(/\\/g, "/").replace(/^\.\//, "");

/** A part glob sits inside a parent glob when it equals it or starts with the parent's literal prefix. */
function globWithin(part: string, parent: string): boolean {
  const p = cleanGlob(parent);
  if (part === p) return true;
  const wildcardIdx = p.search(/[*?[{]/);
  if (wildcardIdx === -1) return part.startsWith(`${p.replace(/\/+$/, "")}/`);
  return part.startsWith(p.slice(0, wildcardIdx));
}

/**
 * Why a split part's globs would lease files its parent couldn't, or null. A part glob must be relative,
 * have no `..` segment, and start with the literal prefix of one of the parent's globs (the prefix is
 * all `scopesOverlap` leases on). A parent with no globs holds no lease, so its parts get none either.
 */
export function partScopeRefusal(parent: readonly string[], part: readonly string[]): string | null {
  for (const glob of part) {
    const g = cleanGlob(glob);
    if (/^(\/|~|[A-Za-z]:)/.test(g)) return `Part glob ${glob} is absolute`;
    if (g.split(/[/{},]/).includes("..")) return `Part glob ${glob} has a '..' segment`;
    if (parent.length === 0) return `Part glob ${glob}: the slice has no scope, so its parts get none`;
    if (!parent.some((p) => globWithin(g, p))) {
      return `Part glob ${glob} is not inside the slice's scope (${parent.join(", ")})`;
    }
  }
  return null;
}

export function findScopeConflicts(
  candidateScopes: readonly string[],
  activeSlices: readonly Pick<SliceRecord, "id" | "scopeGlobs">[],
): Array<{ sliceId: string; overlap: string }> {
  const conflicts: Array<{ sliceId: string; overlap: string }> = [];
  if (candidateScopes.length === 0) return conflicts;

  for (const active of activeSlices) {
    if (active.scopeGlobs.length === 0) continue;
    for (const cScope of candidateScopes) {
      for (const aScope of active.scopeGlobs) {
        if (scopesOverlap(cScope, aScope)) {
          conflicts.push({ sliceId: active.id, overlap: `${cScope} <-> ${aScope}` });
        }
      }
    }
  }
  return conflicts;
}

/**
 * Where a slice stands for the slices that depend on it and for its mission. `dropped`: you dropped it
 * from a card; the mission counts it as accepted, and a slice that depends on it blocks.
 */
export type SliceOutcome = "done" | "failed" | "open" | "dropped";

type Node = Pick<SliceRecord, "id" | "status" | "parentSliceId">;

/**
 * Each slice's outcome. `integrated` is done; `blocked` and `reverted` failed; `dropped` is dropped. A
 * `split` slice is failed once any part failed, done once all its parts are done, and dropped once all
 * are done or dropped with at least one dropped; a part that split counts the same way.
 */
export function sliceOutcomes(slices: readonly Node[]): Map<string, SliceOutcome> {
  const byId = new Map(slices.map((s) => [s.id, s]));
  const parts = new Map<string, string[]>();
  for (const s of slices) {
    if (s.parentSliceId !== null) parts.set(s.parentSliceId, [...(parts.get(s.parentSliceId) ?? []), s.id]);
  }
  const out = new Map<string, SliceOutcome>();
  const visit = (id: string, depth: number): SliceOutcome => {
    const known = out.get(id);
    if (known) return known;
    const status = byId.get(id)?.status;
    let outcome: SliceOutcome = "open";
    if (status === "integrated") outcome = "done";
    else if (status === "blocked" || status === "reverted") outcome = "failed";
    else if (status === "dropped") outcome = "dropped";
    else if (status === "split" && depth < slices.length) {
      const of = (parts.get(id) ?? []).map((part) => visit(part, depth + 1));
      if (of.includes("failed")) outcome = "failed";
      else if (of.length > 0 && of.every((o) => o === "done")) outcome = "done";
      else if (of.length > 0 && of.every((o) => o === "done" || o === "dropped")) outcome = "dropped";
    }
    out.set(id, outcome);
    return outcome;
  };
  for (const s of slices) visit(s.id, 0);
  return out;
}

/** The slices a dependant may build on: integrated, or split with every part done. */
export function doneSliceIds(slices: readonly Node[]): Set<string> {
  return new Set([...sliceOutcomes(slices)].filter(([, o]) => o === "done").map(([id]) => id));
}
