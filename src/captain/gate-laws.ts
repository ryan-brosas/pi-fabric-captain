import type { SliceRecord } from "./types.js";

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
