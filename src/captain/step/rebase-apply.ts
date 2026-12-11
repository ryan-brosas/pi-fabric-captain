import { rebaseSlice, recoverSliceRebase } from "../git-rebase.js";
import type { CaptainStore } from "../store.js";
import type { Effect, EffectResult } from "./types.js";

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Applies the rebase path's effects: git runs here, never in `decide`. */
export function applyRebase(
  store: CaptainStore,
  slug: string,
  effect: Extract<Effect, { kind: "rebase" | "rebuild" | "recover" }>,
): EffectResult {
  if (effect.kind === "recover") {
    try {
      recoverSliceRebase(store, slug, effect.sliceId);
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: message(err) };
    }
  }
  if (effect.kind === "rebuild") {
    const r = store.reopenForRebuild(slug, effect.sliceId, effect.reason);
    return r.ok ? { ok: true } : { ok: false, reason: r.reason };
  }
  try {
    const r = rebaseSlice(store, slug, effect.sliceId);
    const rebuilds = store.getRebase(slug, effect.sliceId)?.rebuilds ?? 0;
    return r.clean
      ? { ok: true, clean: true, rebuilds, onto: r.onto, fromSha: r.fromSha, headSha: r.headSha }
      : {
          ok: true,
          clean: false,
          rebuilds,
          onto: r.onto,
          fromSha: r.fromSha,
          conflictFiles: r.conflictFiles,
        };
  } catch (err) {
    return { ok: false, reason: message(err) };
  }
}
