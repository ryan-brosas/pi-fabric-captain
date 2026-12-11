import type { SliceRecord } from "./types.js";

function normalizeScopePrefix(glob: string): string {
  const cleaned = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  const wildcardIdx = cleaned.search(/[*?[{]/);
  const base = wildcardIdx === -1 ? cleaned : cleaned.slice(0, wildcardIdx);
  return base.replace(/\/+$/, "");
}

export function scopesOverlap(a: string, b: string): boolean {
  const pa = normalizeScopePrefix(a);
  const pb = normalizeScopePrefix(b);
  if (!pa || !pb) return true;
  if (pa === pb) return true;
  return pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`);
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
