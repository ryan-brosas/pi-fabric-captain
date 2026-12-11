import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildHerdrTaskPrompt } from "../../herdr/settlement.js";
import { type MergeRecovery, recoverMerges } from "../git-merge-undo.js";
import { integrationHead } from "../git-rebase.js";
import { integrateSlice, prepareSliceWorktree, verifySlice } from "../git-refinery.js";
import type { Notifier } from "../notify.js";
import type { GroupLimits } from "../process-group.js";
import type { ProofOptions } from "../proof-check.js";
import { LENS_TEMPLATES } from "../risk.js";
import type { SlotPool } from "../slots.js";
import type { CaptainStore } from "../store.js";
import type { MissionRecord, Role, SliceRecord } from "../types.js";
import { applyAnswers, notifyCards, reconcileCards } from "./cards.js";
import { consume } from "./consume.js";
import { decideStep, followUp } from "./decide.js";
import { escalate, resolveFailure } from "./failure.js";
import type { JudgeHost } from "./judge.js";
import { type StartGate, TOKEN_READ_FAILURE_LIMIT } from "./meter.js";
import { rebuildTask } from "./rebase.js";
import { applyRebase } from "./rebase-apply.js";
import { newWorkerToken } from "./report.js";
import { freeLease, leaseHolder, leaseSlot, SLOT_WAIT } from "./slot.js";
import { readTokens, type TokenReadError, type TokenSource } from "./tokens.js";
import type { AppliedEffect, Effect, EffectResult, Snapshot, WorkerHost } from "./types.js";
import { repoLabel } from "./wake.js";

export interface StepOptions {
  host: WorkerHost;
  /** Judges failures. Without one, every judge answer is missing, so failures escalate. */
  judge?: JudgeHost;
  now?: () => number;
  /** Makes worker ids; each worker's report sits at `<driveDir>/workers/<id>/report.json`. */
  newId?: () => string;
  /** Verify commands; default: detected from the repo or WORKFLOW.md. */
  verifyCommands?: string[];
  /** Limits and environment of the proof checks verify runs (`proof-check.ts`). Default: `process.env`. */
  proof?: ProofOptions;
  /** Bounds of each verify command (default 20 minutes, `VERIFY_TIMEOUT_MS`); past them it fails. */
  verifyLimits?: Partial<GroupLimits>;
  /** Post-merge commands; default: detected from the repo or WORKFLOW.md. */
  postMergeCommands?: string[];
  /** Where worker tokens are read (4.3). Default: none, so workers count toward minutes only. */
  tokenSources?: readonly TokenSource[];
  /** How long each token source may take per step; a slower read fails. Default `TOKEN_READ_TIMEOUT_MS`. */
  tokenReadTimeoutMs?: number;
  /** Runs once per newly opened Accept Card. Default: none, so nothing is sent (the CLI passes the real one). */
  notify?: Notifier;
  /** Called after each applied effect is traced. Tests throw from it to crash a step between effects. */
  afterEffect?: (applied: AppliedEffect) => void;
  /**
   * The machine-wide slot pool (4.3b). Every builder, reviewer and judge leases a slot before it starts; with
   * none free the start waits for a later step. Absent: no pool, as in tests that don't exercise it.
   */
  slots?: SlotPool;
  /**
   * Missions this run only watches (Q50: the unit and a mission run by hand). Their step settles and meters
   * live workers and enforces caps; it applies no answer, recovers no merge, and starts or merges nothing.
   */
  watch?: (store: CaptainStore, slug: string) => boolean;
}

export interface StepResult {
  step: number;
  applied: AppliedEffect[];
  /**
   * Whether any effect other than `meter` succeeded. A step whose effects all failed, or that only
   * metered running workers, changed nothing a next step could act on, and counts as idle.
   */
  progressed: boolean;
  /** Unsettled workers after the step. */
  live: number;
  /**
   * Milliseconds for the whole step, and for Captain's own part of it: reading the store, deciding and
   * writing the trace. Time in the host's observe and in applying effects (git, workers) isn't its own.
   */
  ms: { total: number; own: number };
  /**
   * Token sources that failed or timed out this step, also recorded as a `meter.token_error` event.
   * The workers they read, settled ones too, are read again each step until a read succeeds.
   */
  tokenErrors: TokenReadError[];
  /** Starts (workers and judges) this step put off because the machine had no free slot. */
  slotWaits: number;
  /**
   * Live workers whose expired lease was reclaimed and found no free slot to lease again this step: they ran
   * unleased, over the machine cap. Each is recorded as a `slot.lost` event and stopped this step.
   */
  leasesLost: string[];
  /** Merges a crashed step started and never recorded, settled before deciding; `left` ones stay on the branch. */
  merges: MergeRecovery[];
}

interface Ctx {
  store: CaptainStore;
  mission: MissionRecord;
  options: StepOptions;
  now: () => number;
  /** The meter phase's start gate for this step: a judge starts only where a worker may. */
  gate: StartGate;
}

export function tracePath(mission: Pick<MissionRecord, "driveDir">): string {
  return path.join(mission.driveDir, "trace.jsonl");
}

/** Ends a line torn by a crash mid-append, so the next line starts clean. Reads one byte. */
function mendTrace(file: string): void {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return;
  }
  let torn = false;
  try {
    const size = fs.fstatSync(fd).size;
    const last = Buffer.alloc(1);
    torn = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } finally {
    fs.closeSync(fd);
  }
  if (torn) fs.appendFileSync(file, "\n");
}

function workerPrompt(
  mission: MissionRecord,
  slice: SliceRecord,
  role: Role,
  patchId: string | null,
  reportPath: string,
  token: string,
  resolve: string | null = null,
): string {
  if (role === "builder") {
    const task = [
      `Build slice ${slice.id}: ${slice.title}`,
      slice.description,
      resolve,
      `Scope: ${slice.scopeGlobs.join(", ") || "(none)"}. Commit your work on this worktree's branch.`,
    ]
      .filter(Boolean)
      .join("\n\n");
    return buildHerdrTaskPrompt(task, reportPath, { sliceId: slice.id, token });
  }
  const task = [
    `Review slice ${slice.id} (${slice.title}) as the ${role} lens.`,
    `Read the diff of this worktree's HEAD from its merge-base with ${mission.integrationBranch} (patch-id ${patchId}).`,
  ].join("\n\n");
  return buildHerdrTaskPrompt(task, reportPath, { readOnly: true, sliceId: slice.id, review: true, token });
}

/** Records a worker about to start; `startedAt` is now, after its lease was taken. */
function addRecord(
  ctx: Ctx,
  id: string,
  sliceId: string,
  reportPath: string,
  tokenHash: string,
  effect: Extract<Effect, { kind: "startWorker" }>,
): void {
  ctx.store.addWorker({
    id,
    missionSlug: ctx.mission.slug,
    sliceId,
    role: effect.role,
    terminal: null,
    reportPath,
    tokenHash,
    patchId: effect.patchId,
    startedAt: ctx.now(),
  });
}

/**
 * Leases a slot, then records the worker, then starts it, so a crash never leaves a started worker untracked. The
 * worker's token goes only into its prompt; the store keeps its hash, and errors never carry it.
 */
async function startWorker(
  ctx: Ctx,
  effect: Extract<Effect, { kind: "startWorker" }>,
): Promise<EffectResult> {
  const { store, mission } = ctx;
  const slice = store.getSlice(mission.slug, effect.sliceId);
  if (!slice?.worktreePath) return { ok: false, reason: `Slice ${effect.sliceId} has no worktree` };
  if (effect.role === "builder" && store.getRebase(mission.slug, slice.id)?.rebasing) {
    return {
      ok: false,
      reason: `Slice ${slice.id} worktree may be mid-rebase: its rebase mark is still set`,
    };
  }
  const id = (ctx.options.newId ?? randomUUID)();
  // The lease comes first: time waiting for a slot is never recorded as the worker's, so never charged.
  const wait = leaseSlot(ctx.options.slots, id, leaseHolder(mission), "worker", ctx.now());
  if (wait) return wait;
  const reportPath = path.join(mission.driveDir, "workers", id, "report.json");
  const { role, patchId } = effect;
  const { token, hash } = newWorkerToken();
  // The status is read in the transaction that records the worker: a pause from Pi that lands after the
  // step's snapshot still stops the start. A pause after this commit finds the worker running, as any pause.
  // A refused or failed record frees the lease it took.
  let refused: string | null;
  try {
    refused = store.transaction(() => {
      const status = store.getMission(mission.slug)?.status ?? "gone";
      if (status !== "active") return `Mission ${mission.slug} is ${status}, not active: no worker starts`;
      addRecord(ctx, id, slice.id, reportPath, hash, effect);
      return null;
    });
  } catch (err) {
    freeLease(store, mission, ctx.options.slots, id, ctx.now());
    throw err;
  }
  if (refused !== null) {
    freeLease(store, mission, ctx.options.slots, id, ctx.now());
    return { ok: false, reason: refused };
  }
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  let terminal: string;
  try {
    ({ terminal } = await ctx.options.host.start({
      missionSlug: mission.slug,
      sliceId: slice.id,
      role,
      template: role === "builder" ? "builder" : LENS_TEMPLATES[role].template,
      cwd: slice.worktreePath,
      prompt: workerPrompt(
        mission,
        slice,
        role,
        patchId,
        reportPath,
        token,
        role === "builder" ? rebuildTask(mission, store.getRebase(mission.slug, slice.id)) : null,
      ),
      reportPath,
      labels: { mission: mission.slug, slice: slice.id, role, worker: id, repo: repoLabel(store.repoRoot) },
      readOnly: role !== "builder",
      token,
    }));
  } catch (err) {
    // The worker stays recorded with no terminal; the next observe attaches it by label or settles it failed.
    return {
      ok: false,
      reason: `Start failed: ${(err instanceof Error ? err.message : String(err)).replaceAll(token, "[token]")}`,
      workerId: id,
    };
  }
  store.setWorkerTerminal(id, terminal);
  return { ok: true, workerId: id, terminal };
}

function withSnapshot(ctx: Ctx, result: EffectResult): EffectResult {
  if (result.ok) ctx.store.writeSnapshot(ctx.mission.slug);
  return result;
}

async function apply(ctx: Ctx, effect: Effect): Promise<EffectResult> {
  const { store, mission, options } = ctx;
  const slug = mission.slug;
  switch (effect.kind) {
    case "settle": {
      const { outcome, verdict, summary, endedAt } = effect;
      store.settleWorker(effect.workerId, { outcome, verdict, summary, endedAt });
      freeLease(store, mission, options.slots, effect.workerId, ctx.now());
      return { ok: true };
    }
    case "attach":
      store.setWorkerTerminal(effect.workerId, effect.terminal);
      return { ok: true };
    case "stopWorker": {
      try {
        await options.host.stop(effect.terminal);
      } catch (err) {
        return { ok: false, reason: `Stop failed: ${err instanceof Error ? err.message : String(err)}` };
      }
      const summary = `Stopped: ${effect.reason}`;
      // A failed stop (a lost lease) leaves its result unapplied: the next step sends it through the failure path.
      const failed = effect.outcome === "failed";
      store.transaction(() => {
        store.settleWorker(effect.workerId, {
          outcome: failed ? "failed" : "blocked",
          verdict: null,
          summary,
          endedAt: ctx.now(),
        });
        if (!failed) store.markWorkerApplied(effect.workerId, ctx.now());
      });
      freeLease(store, mission, options.slots, effect.workerId, ctx.now());
      return { ok: true };
    }
    case "recordReview":
      return consume(ctx, effect.workerId, () => {
        store.recordReview(slug, effect.sliceId, {
          lens: effect.lens,
          runner: LENS_TEMPLATES[effect.lens].runner,
          passed: effect.passed,
          patchId: effect.patchId,
          findings: effect.findings,
          artifactPath: effect.reportPath,
          recordedAt: effect.recordedAt,
        });
        return { ok: true };
      });
    case "claim": {
      const claim = store.claimSlice(slug, effect.sliceId);
      return claim.ok ? { ok: true } : { ok: false, reason: claim.reason };
    }
    case "prepare":
      try {
        const wt = prepareSliceWorktree(store, slug, effect.sliceId);
        return { ok: true, worktreePath: wt.worktreePath, branchName: wt.branchName };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    case "startWorker":
      return startWorker(ctx, effect);
    case "complete":
      return consume(ctx, effect.workerId, () => {
        store.markSliceCompleted(slug, effect.sliceId);
        return { ok: true };
      });
    case "verify":
      try {
        const r = await verifySlice(store, slug, effect.sliceId, {
          commands: options.verifyCommands,
          proof: options.proof,
          commandLimits: options.verifyLimits,
        });
        return { ok: true, passed: r.passed, headSha: r.headSha, patchId: r.patchId };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    case "merge": {
      const r = integrateSlice(store, slug, effect.sliceId, { postMergeCommands: options.postMergeCommands });
      return r.ok
        ? { ok: true, mergeSha: r.mergeSha }
        : {
            ok: false,
            reason: r.reason ?? "Merge refused",
            reverted: r.reverted,
            ...(r.conflictFiles ? { conflictFiles: r.conflictFiles } : {}),
          };
    }
    case "rebase":
    case "rebuild":
    case "recover":
      return applyRebase(store, slug, effect);
    case "block": {
      // The rebase path's block: escalated like any other, so its card opens in the same transaction.
      const e = { ...effect, kind: "escalate" as const, trigger: "rebase" as const };
      return consume(ctx, effect.workerId, () => withSnapshot(ctx, escalate(ctx, e)));
    }
    case "discard":
      return consume(ctx, effect.workerId, () => ({ ok: true }));
    case "fail": {
      const newId = ctx.options.newId ?? randomUUID;
      const write = await resolveFailure(
        { store, mission, judge: options.judge, now: ctx.now, newId, gate: ctx.gate, slots: options.slots },
        effect,
      );
      return consume(ctx, effect.workerId, () => withSnapshot(ctx, write()));
    }
    case "escalate":
      return consume(ctx, effect.workerId, () => withSnapshot(ctx, escalate(ctx, effect)));
    case "meter": {
      const { seconds, tokens } = effect;
      const totals = { seconds, tokens };
      const added = store.meter.charge(
        slug,
        effect.workerId,
        totals,
        ctx.now(),
        effect.final,
        effect.tokenRead,
      );
      return { ok: true, addedSeconds: added.seconds, addedTokens: added.tokens };
    }
    case "pause":
      return store.meter.pause(slug, effect.cause, effect.reason, ctx.now())
        ? { ok: true }
        : { ok: false, reason: `Mission ${slug} is not active` };
  }
}

/**
 * One step: build the snapshot, decide, then apply each effect in order through the store, the
 * refinery and the host, appending one trace line per applied effect. A refused claim or a failed
 * worktree skips the rest of that slice's effects in this step, except its block.
 * Low-level and unlocked: it takes no driver lock. Call it only while holding the repo's driver lock;
 * `runMission` and `driveMissions` take it themselves (ADR 0001).
 */
export async function runStep(store: CaptainStore, slug: string, options: StepOptions): Promise<StepResult> {
  const startedAt = performance.now();
  const now = options.now ?? Date.now;
  const watch = options.watch?.(store, slug) ?? false;
  // Answers recorded since the last step apply first, so this step decides on what you chose.
  const answered = store.getMission(slug) && !watch ? applyAnswers(store, slug, now) : [];
  const mission = store.getMission(slug);
  if (!mission) throw new Error(`Unknown mission: ${slug}`);
  // After End too: a dropped slice's unrecorded merge must not stay on the integration branch.
  const merges = watch ? [] : recoverMerges(store, slug, now());
  const workers = store.listUnsettledWorkers(slug);
  // Every lease of a live worker beats; this mission's other worker leases are freed. A busy pool skips it.
  const synced = options.slots?.sync(
    leaseHolder(mission),
    workers.map((w) => w.id),
    now(),
  );
  if (synced?.busy) store.meter.slotEvent(slug, "slot.busy", { what: "sync", at: now() });
  const leasesLost = synced?.lost ?? [];
  const lostSlice = new Map(workers.map((w) => [w.id, w.sliceId]));
  for (const id of leasesLost) {
    store.meter.slotEvent(slug, "slot.lost", { workerId: id, sliceId: lostSlice.get(id), at: now() });
  }
  const slices = store.listSlices(slug);
  const settled = store.listUnappliedWorkers(slug);
  const sources = options.tokenSources ?? [];
  // Loaded even with no token source: such a step reads nothing, so it must keep every count as stored.
  const failures = store.meter.tokenFailures(slug);
  // With no token source there is nothing to read again, so settled workers are never pending.
  // Past the failure limit a worker is read again only once its mission is active: resumed by hand.
  const pending = (sources.length > 0 ? store.meter.tokensPending(slug) : []).filter(
    (w) => mission.status === "active" || (failures[w.id] ?? 0) < TOKEN_READ_FAILURE_LIMIT,
  );
  const unmetered = store.meter.secondsOwed(slug);
  const observeAt = performance.now();
  const observations = await options.host.observe(workers);
  const tokens = await readTokens(
    sources,
    [...workers, ...pending],
    options.tokenReadTimeoutMs,
    mission.driveDir,
  );
  const templates = options.host.templates ? await options.host.templates().catch(() => null) : null;
  let elsewhereMs = performance.now() - observeAt;
  store.meter.tokenErrors(slug, tokens.errors, now());
  const charged = store.meter.charged(slug);
  const rebases = store.listRebases(slug);
  // Only a completed slice whose rebase conflicted needs the head: once merged or blocked it is never read.
  const completed = new Set(slices.filter((x) => x.status === "completed").map((x) => x.id));
  const conflicted = rebases.some((r) => r.conflictOnto !== null && completed.has(r.sliceId));
  const head = conflicted ? integrationHead(mission) : null;
  const snapshot: Snapshot = {
    mission,
    slices,
    workers,
    settled,
    observations,
    templates,
    rebases,
    integrationHead: head,
    now: now(),
    charged,
    usage: tokens.usage,
    pending,
    unmetered,
    tokensReadOk: sources.length > 0 && tokens.errors.length === 0,
    tokenErrors: tokens.errors,
    tokenFailures: failures,
    lawApproved: lawApprovals(store, slug),
    leasesLost,
    watch,
  };
  const step = store.nextStep(slug);
  const trace = tracePath(mission);
  mendTrace(trace);
  const write = (effect: AppliedEffect["effect"], result: EffectResult) => {
    fs.appendFileSync(trace, `${JSON.stringify({ at: now(), step, effect, result })}\n`);
    options.afterEffect?.({ effect, result });
  };
  for (const a of answered) write(a.effect, a.result);
  const decided = decideStep(snapshot);
  const ctx: Ctx = { store, mission, options, now, gate: decided.gate };
  const queue = decided.effects;
  const refused = new Set<string>();
  const applied: AppliedEffect[] = [...answered];
  for (let i = 0; i < queue.length; i += 1) {
    const effect = queue[i] as Effect;
    const exempt = effect.kind === "block" || effect.kind === "escalate";
    if ("sliceId" in effect && refused.has(effect.sliceId) && !exempt) {
      const result: EffectResult = {
        ok: false,
        reason: `Skipped: slice ${effect.sliceId} was not claimed or prepared`,
      };
      write(effect, result);
      applied.push({ effect, result });
      continue;
    }
    let result: EffectResult;
    const applyAt = performance.now();
    try {
      result = await apply(ctx, effect);
    } catch (err) {
      write(effect, { ok: false, reason: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    elsewhereMs += performance.now() - applyAt;
    if ((effect.kind === "claim" || effect.kind === "prepare") && !result.ok) refused.add(effect.sliceId);
    write(effect, result);
    applied.push({ effect, result });
    queue.splice(i + 1, 0, ...followUp(effect, result));
  }
  reconcileCards(store, slug, now());
  if (options.notify) {
    const notifyAt = performance.now();
    for (const a of await notifyCards(store, slug, options.notify, now)) {
      write(a.effect, a.result);
      applied.push(a);
    }
    elsewhereMs += performance.now() - notifyAt;
  }
  const progressed = applied.some(
    (a) => a.result.ok && a.effect.kind !== "meter" && a.effect.kind !== "notify",
  );
  const live = store.listUnsettledWorkers(slug).length;
  const total = performance.now() - startedAt;
  return {
    step,
    applied,
    progressed,
    live,
    ms: { total, own: total - elsewhereMs },
    tokenErrors: tokens.errors,
    slotWaits: applied.filter((a) => !a.result.ok && a.result.waiting === SLOT_WAIT).length,
    leasesLost,
    merges,
  };
}

/** The patch-ids you approved law edits for, by slice, from applied law-edit cards. */
function lawApprovals(store: CaptainStore, slug: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const c of store.cards.list(slug)) {
    if (c.kind !== "law-edit" || c.appliedAt === null || c.answer?.option !== "approve") continue;
    if (!c.sliceId || !c.patchId) continue;
    out[c.sliceId] = [...(out[c.sliceId] ?? []), c.patchId];
  }
  return out;
}
