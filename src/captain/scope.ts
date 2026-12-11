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
