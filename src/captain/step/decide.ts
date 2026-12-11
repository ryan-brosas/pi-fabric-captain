import { meters } from "../caps.js";
import { mayStart, requiredLenses } from "../kernel.js";
import { findScopeConflicts } from "../scope.js";
import type {
  ReviewVerdict,
  SliceRecord,
  VerifyReceipt,
  WorkerOutcome,
  WorkerRecord,
  WorkerVerdict,
} from "../types.js";
import type { Effect, EffectResult, Observation, Snapshot } from "./types.js";

type Settled = Extract<Observation, { state: "settled" }>;
type ReviewFact = Pick<ReviewVerdict, "lens" | "passed" | "patchId" | "findings">;

/** A review passes only when the reviewer completed and said "pass". Anything else fails closed. */
export const reviewPassed = (outcome: WorkerOutcome, verdict: WorkerVerdict | null): boolean =>
  outcome === "completed" && verdict === "pass";

function reviewFindings(o: Settled): string {
  if (o.outcome !== "completed") return `reviewer ${o.outcome}: ${o.summary}`;
  if (o.verdict === null) return `no verdict: ${o.summary}`;
  return o.summary;
}

function verifyFailure(r: VerifyReceipt): string {
  if (r.dirty) return "Verify failed: the worktree had uncommitted changes";
  if (r.patchId === "") return "Verify failed: the slice has no changes";
  const failed = r.commands.filter((c) => c.exitCode !== 0);
  return `Verify failed: ${failed.map((c) => `${c.cmd} exited ${c.exitCode} (${c.logPath})`).join("; ")}`;
}

interface Step {
  s: Snapshot;
  effects: Effect[];
  /** Workers settled by this step, by id. */
  settled: Map<string, { worker: WorkerRecord; obs: Settled }>;
  /** Unsettled workers still running after this step's settles. */
  live: WorkerRecord[];
  /** Reviews recorded by this step, by slice id. */
  newReviews: Map<string, ReviewFact[]>;
  canStart: boolean;
}

function settlePhase(st: Step): void {
  const byId = new Map(st.s.observations.map((o) => [o.workerId, o]));
  for (const worker of st.s.workers) {
    const obs = byId.get(worker.id);
    if (obs?.state !== "settled") continue;
    st.settled.set(worker.id, { worker, obs });
    st.effects.push({
      kind: "settle",
      workerId: worker.id,
      sliceId: worker.sliceId,
      role: worker.role,
      outcome: obs.outcome,
      verdict: obs.verdict,
      summary: obs.summary,
      endedAt: st.s.now,
    });
    if (worker.role === "builder") continue;
    const review: ReviewFact = {
      lens: worker.role,
      passed: reviewPassed(obs.outcome, obs.verdict),
      patchId: worker.patchId ?? "",
      findings: reviewFindings(obs),
    };
    st.newReviews.set(worker.sliceId, [...(st.newReviews.get(worker.sliceId) ?? []), review]);
    st.effects.push({
      kind: "recordReview",
      sliceId: worker.sliceId,
      workerId: worker.id,
      ...review,
      reportPath: worker.reportPath,
      recordedAt: st.s.now,
    });
  }
  st.live = st.s.workers.filter((w) => !st.settled.has(w.id));
}

/** Claims every ready pending slice: dependencies integrated, no scope overlap with an active slice. */
function claimPhase(st: Step): Set<string> {
  const claimed = new Set<string>();
  if (!st.canStart) return claimed;
  const integrated = new Set(st.s.slices.filter((x) => x.status === "integrated").map((x) => x.id));
  const active: SliceRecord[] = st.s.slices.filter((x) => x.status === "in_progress");
  for (const slice of st.s.slices) {
    if (slice.status !== "pending") continue;
    if (!slice.dependsOn.every((d) => integrated.has(d))) continue;
    if (findScopeConflicts(slice.scopeGlobs, active).length > 0) continue;
    st.effects.push({ kind: "claim", sliceId: slice.id });
    claimed.add(slice.id);
    active.push(slice);
  }
  return claimed;
}

/** Starts a builder on each claimed slice without one, and finishes slices whose builder settled. */
function buildPhase(st: Step, claimed: Set<string>): void {
  for (const slice of st.s.slices) {
    if (slice.status !== "in_progress" && !claimed.has(slice.id)) continue;
    const done = [...st.settled.values()].filter(
      ({ worker }) => worker.sliceId === slice.id && worker.role === "builder",
    );
    const last = done[done.length - 1];
    if (last) {
      const { outcome, summary } = last.obs;
      if (outcome === "completed") {
        st.effects.push({ kind: "complete", sliceId: slice.id }, { kind: "verify", sliceId: slice.id });
      } else {
        st.effects.push({ kind: "block", sliceId: slice.id, reason: `Builder ${outcome}: ${summary}` });
      }
      continue;
    }
    const building = st.live.some((w) => w.sliceId === slice.id && w.role === "builder");
    if (!building && st.canStart) {
      st.effects.push({ kind: "startWorker", sliceId: slice.id, role: "builder", patchId: null });
    }
  }
}

/**
 * For each completed slice: verify if needed, block on a failed verify or a failing required review of
 * the current patch-id, start one reviewer per missing lens, and return the slices ready to merge.
 */
function reviewPhase(st: Step): string[] {
  const ready: string[] = [];
  for (const slice of st.s.slices) {
    if (slice.status !== "completed") continue;
    const receipt = slice.verifyReceipt;
    if (!receipt) {
      st.effects.push({ kind: "verify", sliceId: slice.id });
      continue;
    }
    if (!receipt.passed) {
      st.effects.push({ kind: "block", sliceId: slice.id, reason: verifyFailure(receipt) });
      continue;
    }
    const current = receipt.patchId;
    const required = requiredLenses(receipt.risk);
    const reviews: ReviewFact[] = [...slice.reviews, ...(st.newReviews.get(slice.id) ?? [])].filter(
      (r) => r.patchId === current && required.includes(r.lens),
    );
    const failed = reviews.find((r) => !r.passed);
    if (failed) {
      const reason = `${failed.lens} review did not pass: ${failed.findings}`;
      st.effects.push({ kind: "block", sliceId: slice.id, reason });
      continue;
    }
    const missing = required.filter((lens) => !reviews.some((r) => r.lens === lens && r.passed));
    if (missing.length === 0) {
      ready.push(slice.id);
      continue;
    }
    if (!st.canStart) continue;
    for (const lens of missing) {
      const reviewing = st.live.some(
        (w) => w.sliceId === slice.id && w.role === lens && w.patchId === current,
      );
      if (!reviewing)
        st.effects.push({ kind: "startWorker", sliceId: slice.id, role: lens, patchId: current });
    }
  }
  return ready;
}

function mergePhase(st: Step, ready: string[]): void {
  for (const sliceId of ready) st.effects.push({ kind: "merge", sliceId });
}

/**
 * The step's decisions: a pure function from a snapshot to the effects to apply, in order.
 * Phases: settle, claim, build, review, merge. Starts go through `kernel.mayStart`, lenses through
 * `kernel.requiredLenses`; the merge effect goes through the refinery's `kernel.mayMerge`.
 */
export function decide(s: Snapshot): Effect[] {
  const m = meters(s.mission);
  const st: Step = {
    s,
    effects: [],
    settled: new Map(),
    live: [],
    newReviews: new Map(),
    canStart: mayStart(m.tokens, m.minutes, m.dollars),
  };
  settlePhase(st);
  const claimed = claimPhase(st);
  buildPhase(st, claimed);
  mergePhase(st, reviewPhase(st));
  return st.effects;
}

/** Effects that follow from an applied effect's result: a refused merge blocks the slice. */
export function followUp(effect: Effect, result: EffectResult): Effect[] {
  if (effect.kind === "merge" && !result.ok) {
    return [{ kind: "block", sliceId: effect.sliceId, reason: `Merge refused: ${result.reason}` }];
  }
  return [];
}
