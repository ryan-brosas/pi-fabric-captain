import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildHerdrTaskPrompt } from "../../herdr/settlement.js";
import { integrationHead } from "../git-rebase.js";
import { integrateSlice, prepareSliceWorktree, verifySlice } from "../git-refinery.js";
import type { Notifier } from "../notify.js";
import { LENS_TEMPLATES } from "../risk.js";
import type { SlotPool } from "../slots.js";
import type { CaptainStore } from "../store.js";
import type { MissionRecord, Role, SliceRecord } from "../types.js";
import { applyAnswers, notifyCards, reconcileCards } from "./cards.js";
import { decideStep, followUp } from "./decide.js";
import { escalate, resolveFailure } from "./failure.js";
import type { JudgeHost } from "./judge.js";
import { type StartGate, TOKEN_READ_FAILURE_LIMIT } from "./meter.js";
import { rebuildTask } from "./rebase.js";
import { applyRebase } from "./rebase-apply.js";
import { newWorkerToken } from "./report.js";
import { beatLeases, freeLease, leaseHolder, leaseSlot, SLOT_WAIT } from "./slot.js";
import { readTokens, type TokenReadError, type TokenSource } from "./tokens.js";
import type { AppliedEffect, Effect, EffectResult, Snapshot, WorkerHost } from "./types.js";

export interface StepOptions {
  host: WorkerHost;
  /** Judges failures. Without one, every judge answer is missing, so failures escalate. */
  judge?: JudgeHost;
  now?: () => number;
  /** Makes worker ids; each worker's report sits at `<driveDir>/workers/<id>/report.json`. */
  newId?: () => string;
  /** Verify commands; default: detected from the repo or WORKFLOW.md. */
  verifyCommands?: string[];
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
}

export interface MissionRunOptions extends StepOptions {
  wait?: (ms: number) => Promise<void>;
  /** Wait between steps while workers run. Default 60 s. */
  intervalMs?: number;
  /** Throws past this many steps. Default: no limit. */
  maxSteps?: number;
  /** Called after each step, before any wait. */
  onStep?: (result: StepResult) => void;
  /** How often the heartbeat beats this process's leases while the run lasts. Default `slots.ttlMs / 6`. */
  heartbeatMs?: number;
  /** Starts the heartbeat timer and returns its stop. Default: an unref'd `setInterval`. Tests drive it by hand. */
  every?: (beat: () => void, ms: number) => () => void;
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
      labels: { mission: mission.slug, slice: slice.id, role, worker: id },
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

class Refused extends Error {}

function withSnapshot(ctx: Ctx, result: EffectResult): EffectResult {
  if (result.ok) ctx.store.writeSnapshot(ctx.mission.slug);
  return result;
}

/**
 * Applies a write in one transaction and, when it acts on a settled worker's result, marks the worker
 * applied in that transaction. A refused write rolls back and leaves the result for the next step.
 */
function consume(ctx: Ctx, workerId: string | undefined, write: () => EffectResult): EffectResult {
  let result: EffectResult = { ok: true };
  try {
    ctx.store.transaction(() => {
      result = write();
      if (!result.ok) throw new Refused();
      if (workerId !== undefined) ctx.store.markWorkerApplied(workerId, ctx.now());
    });
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
  }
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
        const r = verifySlice(store, slug, effect.sliceId, { commands: options.verifyCommands });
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
 */
export async function runStep(store: CaptainStore, slug: string, options: StepOptions): Promise<StepResult> {
  const startedAt = performance.now();
  const now = options.now ?? Date.now;
  // Answers recorded since the last step apply first, so this step decides on what you chose.
  const answered = store.getMission(slug) ? applyAnswers(store, slug, now) : [];
  const mission = store.getMission(slug);
  if (!mission) throw new Error(`Unknown mission: ${slug}`);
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

/**
 * Runs steps until one makes no progress and no worker is live. Steps again at once after a step that
 * changed something; waits `intervalMs` after an idle step while workers run, or while an active
 * mission with a token cap has settled workers whose tokens are still pending a read: until a read
 * succeeds or `TOKEN_READ_FAILURE_LIMIT` failures pause it. With no token cap nothing pauses on failed
 * reads, so it does not wait for them: their tokens stay pending for a later run. A step whose effects all failed is idle, so a stuck
 * effect waits instead of spinning.
 */
export async function runMission(
  store: CaptainStore,
  slug: string,
  options: MissionRunOptions,
): Promise<StepResult[]> {
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const intervalMs = options.intervalMs ?? 60_000;
  const maxSteps = options.maxSteps ?? Number.POSITIVE_INFINITY;
  const results: StepResult[] = [];
  const beat = startHeartbeat(store, slug, options);
  try {
    while (results.length < maxSteps) {
      // A beat's error ends the run as an error (`RUN_EXIT.error`, which the unit restarts), never mid-step.
      if (beat.failure) throw beat.failure.error;
      const r = await runStep(store, slug, options);
      results.push(r);
      options.onStep?.(r);
      if (r.progressed) continue;
      // A start waiting for a slot waits for a later step; it never ends the run.
      if (r.live === 0 && r.slotWaits === 0 && !awaitingTokens(store, slug, options)) return results;
      await wait(intervalMs);
    }
  } finally {
    beat.stop();
  }
  throw new Error(`Mission ${slug} still had work after ${maxSteps} steps`);
}

const everyInterval = (beat: () => void, ms: number): (() => void) => {
  const timer = setInterval(beat, ms);
  timer.unref();
  return () => clearInterval(timer);
};

/** A run's heartbeat timer: its stop, and the first error a beat threw (a busy pool is not an error). */
interface Heartbeat {
  stop: () => void;
  failure: { error: unknown } | null;
}

/**
 * At a run's start nothing of the mission is in flight but its live workers, so every other lease of this holder
 * is freed (any kind). Then, while the run lasts, a timer beats this process's leases independent of steps, so a
 * long step keeps them and only a dead service lets them expire. A beat never throws out of the timer (that
 * would exit 1, the blocked code): it keeps its first error, records `slot.beat_error`, and the run rethrows it.
 */
function startHeartbeat(store: CaptainStore, slug: string, options: MissionRunOptions): Heartbeat {
  const hb: Heartbeat = { stop: () => {}, failure: null };
  const pool = options.slots;
  const mission = store.getMission(slug);
  if (!pool || !mission) return hb;
  const now = options.now ?? Date.now;
  const live = store.listUnsettledWorkers(slug).map((w) => w.id);
  if (!pool.freeHolder(leaseHolder(mission), live)) {
    store.meter.slotEvent(slug, "slot.busy", { what: "start", at: now() });
  }
  const ms = options.heartbeatMs ?? Math.max(1, Math.floor(pool.ttlMs / 6));
  const tick = () => {
    try {
      beatLeases(store, mission, pool, now());
    } catch (error) {
      if (hb.failure) return;
      hb.failure = { error };
      const message = error instanceof Error ? error.message : String(error);
      try {
        store.meter.slotEvent(slug, "slot.beat_error", { error: message, at: now() });
      } catch {
        // The store may be failing too; the kept error still ends the run.
      }
    }
  };
  hb.stop = (options.every ?? everyInterval)(tick, ms);
  return hb;
}

/**
 * An active mission with a token cap and a token source still has settled workers whose tokens no read
 * has charged. Without a token cap a source that stays down never pauses it, so waiting could not end.
 */
function awaitingTokens(store: CaptainStore, slug: string, options: StepOptions): boolean {
  if ((options.tokenSources ?? []).length === 0) return false;
  const mission = store.getMission(slug);
  if (mission?.status !== "active" || mission.caps.tokens === null) return false;
  return store.meter.tokensPending(slug).length > 0;
}
