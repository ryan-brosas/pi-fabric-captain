import { SliceFrozenError } from "../frozen.js";
import type { CaptainStore } from "../store.js";
import type { EffectResult } from "./types.js";

class Refused extends Error {}

/**
 * Applies a write in one transaction and, when it acts on a settled worker's result, marks the worker
 * applied in that transaction. A refused write rolls back and leaves the result for the next step. A write
 * the store refuses because its slice may never change again (`SliceFrozenError`) is refused the same way.
 */
export function consume(
  ctx: { store: CaptainStore; now: () => number },
  workerId: string | undefined,
  write: () => EffectResult,
): EffectResult {
  let result: EffectResult = { ok: true };
  try {
    ctx.store.transaction(() => {
      result = write();
      if (!result.ok) throw new Refused();
      if (workerId !== undefined) ctx.store.markWorkerApplied(workerId, ctx.now());
    });
  } catch (err) {
    if (err instanceof SliceFrozenError) return { ok: false, reason: err.message };
    if (!(err instanceof Refused)) throw err;
  }
  return result;
}
