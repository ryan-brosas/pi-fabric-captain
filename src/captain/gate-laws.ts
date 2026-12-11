import type { BudgetCounters, BudgetPolicy, SliceRecord } from "./types.js";

/**
 * Pure CaptainBudgetGate transitions proven inductively via mcp__gdp_wired (unit: CaptainBudgetGate):
 *   - dispatches_never_exceed_budget: dispatches <= maxDispatches
 *   - active_never_exceeds_slots: active <= maxConcurrent
 *   - retries_never_exceed_cap: retries <= maxRetries
 *   - integrated_plus_active_bounded_by_dispatches: integrated + active <= dispatches
 */
export type BudgetStepResult = { ok: true; next: BudgetCounters } | { ok: false; reason: string };

export function admitDispatch(counters: BudgetCounters, policy: BudgetPolicy): BudgetStepResult {
  if (counters.dispatches >= policy.maxDispatches) {
    return {
      ok: false,
      reason: `Dispatch budget exhausted (${counters.dispatches}/${policy.maxDispatches})`,
    };
  }
  if (counters.active >= policy.maxConcurrent) {
    return {
      ok: false,
      reason: `Concurrency slots full (${counters.active}/${policy.maxConcurrent})`,
    };
  }
  if (policy.maxCostUsd > 0 && counters.spentUsd >= policy.maxCostUsd) {
    return {
      ok: false,
      reason: `Cost ceiling reached ($${counters.spentUsd.toFixed(2)}/$${policy.maxCostUsd.toFixed(2)})`,
    };
  }
  return {
    ok: true,
    next: {
      ...counters,
      dispatches: counters.dispatches + 1,
      active: counters.active + 1,
    },
  };
}

export function admitIntegrate(counters: BudgetCounters): BudgetStepResult {
  if (counters.active <= 0) {
    return { ok: false, reason: "Cannot integrate when active slot count is 0" };
  }
  return {
    ok: true,
    next: {
      ...counters,
      active: counters.active - 1,
      integrated: counters.integrated + 1,
    },
  };
}

export function admitRetry(counters: BudgetCounters, policy: BudgetPolicy): BudgetStepResult {
  if (counters.active <= 0) {
    return { ok: false, reason: "Cannot retry an inactive slice" };
  }
  if (counters.retries >= policy.maxRetries) {
    return { ok: false, reason: `Retry cap reached (${counters.retries}/${policy.maxRetries})` };
  }
  if (counters.dispatches >= policy.maxDispatches) {
    return {
      ok: false,
      reason: `Dispatch budget exhausted (${counters.dispatches}/${policy.maxDispatches})`,
    };
  }
  if (policy.maxCostUsd > 0 && counters.spentUsd >= policy.maxCostUsd) {
    return {
      ok: false,
      reason: `Cost ceiling reached ($${counters.spentUsd.toFixed(2)}/$${policy.maxCostUsd.toFixed(2)})`,
    };
  }
  return {
    ok: true,
    next: {
      ...counters,
      dispatches: counters.dispatches + 1,
      retries: counters.retries + 1,
    },
  };
}

export function admitRelease(counters: BudgetCounters): BudgetStepResult {
  if (counters.active <= 0) {
    return { ok: false, reason: "Cannot release when active slot count is 0" };
  }
  return {
    ok: true,
    next: {
      ...counters,
      active: counters.active - 1,
    },
  };
}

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

export type IntegrateGateVerdict = { ok: true } | { ok: false; reasons: string[] };

export function evaluateIntegrateGate(slice: SliceRecord, liveHeadSha: string): IntegrateGateVerdict {
  const reasons: string[] = [];

  if (slice.status !== "completed") {
    reasons.push(`Slice status must be 'completed', got '${slice.status}'`);
  }
  if (!slice.verifyReceipt) {
    reasons.push("Missing verify receipt");
  } else {
    if (!slice.verifyReceipt.passed) {
      reasons.push("Verify receipt failed checks");
    }
    if (slice.verifyReceipt.dirty) {
      reasons.push("Worktree was dirty at verify time");
    }
    if (slice.verifyReceipt.headSha !== liveHeadSha) {
      reasons.push(
        `SHA drift detected: verified ${slice.verifyReceipt.headSha}, live HEAD is ${liveHeadSha}`,
      );
    }

    const passingReviews = slice.reviews.filter((r) => r.passed);
    if (passingReviews.length < slice.verifyReceipt.risk.reviewLenses) {
      reasons.push(
        `Requires ${slice.verifyReceipt.risk.reviewLenses} passing blind review(s), found ${passingReviews.length}`,
      );
    }

    if (slice.verifyReceipt.risk.securitySensitive && !slice.securityReview?.passed) {
      reasons.push(
        `Security-sensitive paths (${slice.verifyReceipt.risk.securityPaths.join(", ")}) require a passing security review`,
      );
    }

    if (slice.verifyReceipt.risk.formalSensitive && !slice.formalReview?.passed) {
      reasons.push(
        `Formal/stateful-law paths (${slice.verifyReceipt.risk.formalPaths.join(", ")}) require a passing law-guard/bend-prover review`,
      );
    }
  }

  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}
