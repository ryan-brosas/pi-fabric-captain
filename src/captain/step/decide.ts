import { type FailureCause, requiredLenses } from "../kernel.js";
import { LENS_TEMPLATES } from "../risk.js";
import { doneSliceIds, findScopeConflicts, sliceOutcomes } from "../scope.js";
import type {
  ReviewVerdict,
  SliceRecord,
  SliceStatus,
  VerifyReceipt,
  WorkerOutcome,
  WorkerRecord,
  WorkerVerdict,
} from "../types.js";
import { meterPhase, type StartGate } from "./meter.js";
import { awaitingRebuild, holdingScope, rebaseFollowUp, rebaseMarked, rebasePhase } from "./rebase.js";
import type { Effect, EffectResult, Snapshot } from "./types.js";

type ReviewFact = Pick<ReviewVerdict, "lens" | "passed" | "patchId" | "findings">;

/** A settled worker's result that no step has acted on yet. */
interface Outcome {
  worker: WorkerRecord;
  outcome: WorkerOutcome;
  verdict: WorkerVerdict | null;
  summary: string;
}

/** A review passes only when the reviewer completed and said "pass". Anything else fails closed. */
export const reviewPassed = (outcome: WorkerOutcome, verdict: WorkerVerdict | null): boolean =>
  outcome === "completed" && verdict === "pass";

function reviewFindings(o: Outcome): string {
  if (o.outcome !== "completed") return `reviewer ${o.outcome}: ${o.summary}`;
  if (o.verdict === null) return `no verdict: ${o.summary}`;
  return o.summary;
}

/** The files a check ran on, or how many past three: its reason names the ones that failed. */
const checked = (files: readonly string[]): string =>
  files.length > 3 ? `${files.length} law files` : files.join(", ");

function verifyFailure(r: VerifyReceipt): string {
  if (r.dirty) return "Verify failed: the worktree had uncommitted changes";
  if (r.patchId === "") return "Verify failed: the slice has no changes";
  const failed = r.commands.filter((c) => c.exitCode !== 0);
  const proofs = (r.proofs ?? []).filter((p) => !p.passed);
  return `Verify failed: ${[
    ...proofs.map((p) => `proof check ${p.tool} on ${checked(p.files)}: ${p.reason} (${p.logPath})`),
    ...failed.map((c) => `${c.cmd} ${c.reason ?? `exited ${c.exitCode}`} (${c.logPath})`),
  ].join("; ")}`;
}

/**
 * Why a verify failed, for `kernel.afterFailure`: a failed proof check is a failed review of its lens
 * (`bend-prover` or `law-guard`), which always escalates; anything else is failed work.
 */
function verifyCause(r: VerifyReceipt): FailureCause {
  const proof = (r.proofs ?? []).find((p) => !p.passed);
  return proof ? { kind: "review", lens: proof.lens } : { kind: "work" };
}

/** Slice statuses whose workers keep running. */
const ACTIVE: readonly SliceStatus[] = ["in_progress", "completed"];

interface Step {
  s: Snapshot;
  effects: Effect[];
  /** Each slice's status as this step's effects leave it. */
  status: Map<string, SliceStatus>;
  /** Slices whose builder result this step acts on. */
  touched: Set<string>;
  /** Settled results to act on: the store's unapplied ones, then the ones settled by this step. */
  outcomes: Outcome[];
  /** Unsettled workers still running after this step's settles and stops. */
  live: WorkerRecord[];
  /** Reviews recorded by this step, by slice id. */
  newReviews: Map<string, ReviewFact[]>;
  /** Completed slices a crash left mid-rebase: this step rebases them instead of reviewing or merging. */
  rebasing: Set<string>;
  canStart: boolean;
  /** The mission is completed or aborted: its slices never change again, and every live worker stops. */
  ended: boolean;
}

/**
 * Settles finished workers, records terminals a host found, and stops workers of inactive slices and workers
 * running unleased: a lost lease with no free slot would break "live workers <= slot cap", so that worker is a
 * failed attempt, like one `hc --keep` can't resume.
 */
function settlePhase(st: Step): void {
  const byId = new Map(st.s.observations.map((o) => [o.workerId, o]));
  const lost = new Set(st.s.leasesLost ?? []);
  for (const worker of st.s.workers) {
    const obs = byId.get(worker.id);
    const { id: workerId, sliceId } = worker;
    if (obs?.state === "settled") {
      const { outcome, verdict, summary } = obs;
      st.effects.push({
        kind: "settle",
        workerId,
        sliceId,
        role: worker.role,
        outcome,
        verdict,
        summary,
        endedAt: st.s.now,
      });
      st.outcomes.push({ worker, outcome, verdict, summary });
      continue;
    }
    const found = obs?.state === "running" ? obs.terminal : undefined;
    if (worker.terminal === null && found)
      st.effects.push({ kind: "attach", sliceId, workerId, terminal: found });
    const terminal = worker.terminal ?? found ?? null;
    const status = st.status.get(sliceId);
    if (terminal !== null && (st.ended || !(status && ACTIVE.includes(status)))) {
      const reason = st.ended
        ? `mission ${st.s.mission.slug} is ${st.s.mission.status}`
        : `slice ${sliceId} is ${status ?? "gone"}`;
      st.effects.push({ kind: "stopWorker", sliceId, workerId, terminal, reason });
      continue;
    }
    if (terminal !== null && lost.has(workerId)) {
      const reason = "its slot lease was lost and no slot is free";
      st.effects.push({ kind: "stopWorker", sliceId, workerId, terminal, reason, outcome: "failed" });
      continue;
    }
    st.live.push(worker);
  }
}

/**
 * Acts on each settled result exactly once: a reviewer's becomes a review; a builder's completes or
 * blocks its in-progress slice, or is discarded when the slice has moved on.
 */
function outcomePhase(st: Step): void {
  for (const o of st.outcomes) {
    const { worker } = o;
    const { id: workerId, sliceId } = worker;
    if (worker.role !== "builder") {
      const now = st.status.get(sliceId);
      if (now !== "completed") {
        const reason = `Reviewer ${o.outcome}, but slice ${sliceId} is ${now ?? "gone"}`;
        st.effects.push({ kind: "discard", sliceId, workerId, reason });
        continue;
      }
      const review: ReviewFact = {
        lens: worker.role,
        passed: reviewPassed(o.outcome, o.verdict),
        patchId: worker.patchId ?? "",
        findings: reviewFindings(o),
      };
      st.newReviews.set(sliceId, [...(st.newReviews.get(sliceId) ?? []), review]);
      st.effects.push({
        kind: "recordReview",
        sliceId,
        workerId,
        ...review,
        reportPath: worker.reportPath,
        recordedAt: st.s.now,
      });
      continue;
    }
    const status = st.status.get(sliceId);
    if (status !== "in_progress") {
      const reason = `Builder ${o.outcome}, but slice ${sliceId} is ${status ?? "gone"}`;
      st.effects.push({ kind: "discard", sliceId, workerId, reason });
      continue;
    }
    st.touched.add(sliceId);
    if (o.outcome === "completed") {
      st.status.set(sliceId, "completed");
      st.effects.push({ kind: "complete", sliceId, workerId }, { kind: "verify", sliceId });
    } else {
      // Placeholder: the slice leaves in_progress this step (pending, split or blocked); nothing else acts on it.
      st.status.set(sliceId, "blocked");
      const reason = `Builder ${o.outcome}: ${o.summary}`;
      if (o.outcome === "blocked") {
        st.effects.push({ kind: "escalate", sliceId, workerId, trigger: "worker-blocked", reason });
      } else {
        st.effects.push({ kind: "fail", sliceId, workerId, cause: { kind: "work" }, reason });
      }
    }
  }
}

/**
 * Claims every ready pending slice: dependencies done (`doneSliceIds`), no scope overlap with an active slice
 * or with a completed slice whose rebase conflicted and may still get a rebuild, which takes the lease first.
 */
function claimPhase(st: Step, holding: readonly SliceRecord[]): Set<string> {
  const claimed = new Set<string>();
  // A pending slice that depends on a dropped slice can never build: it blocks with its own card.
  const outcomes = sliceOutcomes(st.s.slices);
  for (const slice of st.s.slices) {
    if (st.status.get(slice.id) !== "pending") continue;
    const dropped = slice.dependsOn.filter((d) => outcomes.get(d) === "dropped");
    if (dropped.length === 0) continue;
    const reason = `It depends on ${dropped.map((d) => `slice ${d}`).join(", ")}, which you dropped`;
    st.effects.push({ kind: "escalate", sliceId: slice.id, trigger: "dropped-dependency", reason });
    st.status.set(slice.id, "blocked");
  }
  if (!st.canStart) return claimed;
  const done = doneSliceIds(st.s.slices);
  const active: SliceRecord[] = [...st.s.slices.filter((x) => x.status === "in_progress"), ...holding];
  for (const slice of st.s.slices) {
    if (st.status.get(slice.id) !== "pending") continue;
    if (!slice.dependsOn.every((d) => done.has(d))) continue;
    if (findScopeConflicts(slice.scopeGlobs, active).length > 0) continue;
    st.effects.push({ kind: "claim", sliceId: slice.id });
    st.status.set(slice.id, "in_progress");
    claimed.add(slice.id);
    active.push(slice);
  }
  return claimed;
}

/** Prepares the worktree of each in-progress slice without one, and starts a builder where none runs. */
function buildPhase(st: Step, claimed: Set<string>): void {
  const marked = rebaseMarked(st.s);
  for (const slice of st.s.slices) {
    if (st.status.get(slice.id) !== "in_progress" || st.touched.has(slice.id)) continue;
    // A slice reopened with its rebase mark still set gets its worktree recovered before any builder.
    if (marked.has(slice.id)) {
      st.effects.push({ kind: "recover", sliceId: slice.id });
      continue;
    }
    if (claimed.has(slice.id) || !slice.worktreePath) st.effects.push({ kind: "prepare", sliceId: slice.id });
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
    if (slice.status !== "completed" || st.rebasing.has(slice.id)) continue;
    const receipt = slice.verifyReceipt;
    if (!receipt) {
      st.effects.push({ kind: "verify", sliceId: slice.id });
      continue;
    }
    if (!receipt.passed) {
      st.effects.push({
        kind: "fail",
        sliceId: slice.id,
        cause: verifyCause(receipt),
        reason: verifyFailure(receipt),
      });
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
      st.effects.push({
        kind: "fail",
        sliceId: slice.id,
        cause: { kind: "review", lens: failed.lens },
        reason,
      });
      continue;
    }
    const missing = required.filter((lens) => !reviews.some((r) => r.lens === lens && r.passed));
    if (missing.length === 0) {
      // Law edits merge only with your approval of this exact patch-id; anything else opens a law-edit card.
      if (receipt.risk.laws && !(st.s.lawApproved?.[slice.id] ?? []).includes(current)) {
        const reason = `Edits law files: ${receipt.risk.lawPaths.join(", ")}`;
        st.effects.push({ kind: "escalate", sliceId: slice.id, trigger: "law-edit", reason });
        continue;
      }
      ready.push(slice.id);
      continue;
    }
    const templates = st.s.templates;
    const absent = templates ? missing.filter((l) => !templates.includes(LENS_TEMPLATES[l].template)) : [];
    if (absent.length > 0) {
      const names = absent.map((l) => `${l} (template ${LENS_TEMPLATES[l].template})`).join(", ");
      const reason = `No template for required lens: ${names}`;
      st.effects.push({ kind: "escalate", sliceId: slice.id, trigger: "template", reason });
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

/**
 * Merges each ready slice, except one awaiting its rebuild while an overlapping slice holds the scope lease:
 * it waits, so the step stays idle instead of merging, rebasing and being refused again.
 */
function mergePhase(st: Step, ready: string[], awaiting: readonly SliceRecord[]): void {
  const leased = st.s.slices.filter((x) => st.status.get(x.id) === "in_progress");
  const waiting = new Set(
    awaiting
      .filter(
        (a) =>
          findScopeConflicts(
            a.scopeGlobs,
            leased.filter((x) => x.id !== a.id),
          ).length > 0,
      )
      .map((a) => a.id),
  );
  for (const sliceId of ready) if (!waiting.has(sliceId)) st.effects.push({ kind: "merge", sliceId });
}

function toOutcome(worker: WorkerRecord): Outcome[] {
  if (worker.outcome === null) return [];
  return [{ worker, outcome: worker.outcome, verdict: worker.verdict, summary: worker.summary ?? "" }];
}

/**
 * The step's decisions: a pure function from a snapshot to the effects to apply, in order.
 * Phases: settle, outcomes, meter, claim, build, review, merge. Results come from the store's settled but
 * unapplied workers as well as this step's observations, so a crash between settling a worker and
 * acting on its result loses nothing. Starts go through `kernel.mayStart`, lenses through
 * `kernel.requiredLenses`; the merge effect goes through the refinery's `kernel.mayMerge`.
 */
export function decide(s: Snapshot): Effect[] {
  return decideStep(s).effects;
}

/** `decide`, plus the meter phase's start gate, which a judge started by a `fail` effect also obeys. */
export function decideStep(s: Snapshot): { effects: Effect[]; gate: StartGate } {
  const st: Step = {
    s,
    effects: [],
    status: new Map(s.slices.map((x) => [x.id, x.status])),
    touched: new Set(),
    outcomes: s.settled.flatMap(toOutcome),
    live: [],
    newReviews: new Map(),
    rebasing: new Set(),
    canStart: false,
    ended: s.mission.status === "completed" || s.mission.status === "aborted",
  };
  settlePhase(st);
  if (st.ended) return endedStep(st);
  if (s.watch) return watchStep(st);
  outcomePhase(st);
  const gate = meterPhase(s, st.live);
  st.effects.push(...gate.effects);
  st.canStart = gate.canStart;
  st.live = gate.live;
  const claimed = claimPhase(st, holdingScope(s));
  buildPhase(st, claimed);
  st.rebasing = rebasePhase(s, st.effects);
  mergePhase(st, reviewPhase(st), awaitingRebuild(s));
  return {
    effects: st.effects,
    gate: { canStart: gate.canStart, startRefusal: gate.startRefusal, spend: gate.spend },
  };
}

/**
 * The whole step of a completed or aborted mission (laws/slice.laws.ts: an ended mission's slices never
 * change). `settlePhase` already settled finished workers and stopped every live one; each settled result
 * is discarded, and only spend is still charged. Nothing claims, builds, verifies, reviews, judges,
 * rebases, merges or reverts, so no slice status and no card changes.
 */
function endedStep(st: Step): { effects: Effect[]; gate: StartGate } {
  for (const o of st.outcomes) {
    const { id: workerId, sliceId } = o.worker;
    const reason = `${o.worker.role} ${o.outcome}, but mission ${st.s.mission.slug} is ${st.s.mission.status}`;
    st.effects.push({ kind: "discard", sliceId, workerId, reason });
  }
  const gate = meterPhase(st.s, st.live);
  st.effects.push(...gate.effects.filter((e) => e.kind === "meter"));
  return {
    effects: st.effects,
    gate: { canStart: false, startRefusal: gate.startRefusal, spend: gate.spend },
  };
}

/**
 * The step of a mission the unit only watches (Q50: run by hand, not started). Like a paused mission's live
 * workers, they are settled, metered and held to the caps by the meter phase (pause at the cap, stop at cap
 * plus grace), and nothing starts. Unlike a paused mission, nothing else happens either: settled results stay
 * unapplied for the mission's next driver, and nothing verifies, reviews, judges, rebases or merges.
 */
function watchStep(st: Step): { effects: Effect[]; gate: StartGate } {
  const gate = meterPhase(st.s, st.live);
  st.effects.push(...gate.effects);
  return {
    effects: st.effects,
    gate: { canStart: false, startRefusal: gate.startRefusal, spend: gate.spend },
  };
}

/**
 * Effects that follow from an applied effect's result: a refused merge, a failed worktree or a verify
 * that can't run escalates. A merge reverted by its post-merge check stays `reverted`, apart from a block.
 */
export function followUp(effect: Effect, result: EffectResult): Effect[] {
  const rebase = rebaseFollowUp(effect, result);
  if (rebase) return rebase;
  // A pause has no slice; nothing follows from it.
  if (result.ok || !("sliceId" in effect)) return [];
  const sliceId = effect.sliceId;
  if (effect.kind === "merge") {
    if (result.reverted === true) {
      return [{ kind: "escalate", sliceId, trigger: "revert", status: "reverted", reason: result.reason }];
    }
    return [{ kind: "escalate", sliceId, trigger: "merge", reason: `Merge refused: ${result.reason}` }];
  }
  if (effect.kind === "prepare") {
    return [
      { kind: "escalate", sliceId, trigger: "setup", reason: `Worktree setup failed: ${result.reason}` },
    ];
  }
  if (effect.kind === "verify") {
    return [
      { kind: "escalate", sliceId, trigger: "setup", reason: `Verify could not run: ${result.reason}` },
    ];
  }
  return [];
}
