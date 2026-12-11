import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildHerdrTaskPrompt } from "../../herdr/settlement.js";
import { integrationHead } from "../git-rebase.js";
import { integrateSlice, prepareSliceWorktree, verifySlice } from "../git-refinery.js";
import { LENS_TEMPLATES } from "../risk.js";
import { unsafeBelow } from "../service/paths.js";
import { sliceWorktreePath } from "../service/worktree-recovery.js";
import type { CaptainStore } from "../store.js";
import type { MissionRecord, Role, SliceRecord } from "../types.js";
import { decide, followUp } from "./decide.js";
import { TOKEN_READ_FAILURE_LIMIT } from "./meter.js";
import { rebuildTask } from "./rebase.js";
import { applyRebase } from "./rebase-apply.js";
import { readTokens, type TokenReadError, type TokenSource } from "./tokens.js";
import type { AppliedEffect, Effect, EffectResult, Snapshot, WorkerHost } from "./types.js";

/**
 * Start checked the slice worktree path once; the unit then runs for the whole mission. Check it again
 * right before the worktree is made, so a `<drive>/worktrees` symlink made since (by a worker, say) is
 * never followed out of the drive.
 */
function unsafeSliceWorktree(store: CaptainStore, slug: string, sliceId: string): string | null {
  const mission = store.getMission(slug);
  const slice = store.getSlice(slug, sliceId);
  if (!mission || !slice) return null;
  const why = unsafeBelow(sliceWorktreePath(mission, slice), mission.driveDir);
  return why && `slice ${sliceId} worktree ${why}; remove that symlink, then retry the slice`;
}

export interface StepOptions {
  host: WorkerHost;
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
}

export interface MissionRunOptions extends StepOptions {
  wait?: (ms: number) => Promise<void>;
  /** Wait between steps while workers run. Default 60 s. */
  intervalMs?: number;
  /** Throws past this many steps. Default: no limit. */
  maxSteps?: number;
  /** Called after each step, before any wait. */
  onStep?: (result: StepResult) => void;
}

interface Ctx {
  store: CaptainStore;
  mission: MissionRecord;
  options: StepOptions;
  now: () => number;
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
    return buildHerdrTaskPrompt(task, reportPath, { sliceId: slice.id });
  }
  const task = [
    `Review slice ${slice.id} (${slice.title}) as the ${role} lens.`,
    `Read the diff of this worktree's HEAD from its merge-base with ${mission.integrationBranch} (patch-id ${patchId}).`,
  ].join("\n\n");
  return buildHerdrTaskPrompt(task, reportPath, { readOnly: true, sliceId: slice.id, review: true });
}

/** Records the worker first, then starts it, so a crash never leaves a started worker untracked. */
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
  const reportPath = path.join(mission.driveDir, "workers", id, "report.json");
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  const { role, patchId } = effect;
  store.addWorker({
    id,
    missionSlug: mission.slug,
    sliceId: slice.id,
    role,
    terminal: null,
    reportPath,
    patchId,
    startedAt: ctx.now(),
  });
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
        role === "builder" ? rebuildTask(mission, store.getRebase(mission.slug, slice.id)) : null,
      ),
      reportPath,
      labels: { mission: mission.slug, slice: slice.id, role, worker: id },
      readOnly: role !== "builder",
    }));
  } catch (err) {
    // The worker stays recorded with no terminal; the next observe attaches it by label or settles it failed.
    return {
      ok: false,
      reason: `Start failed: ${err instanceof Error ? err.message : String(err)}`,
      workerId: id,
    };
  }
  store.setWorkerTerminal(id, terminal);
  return { ok: true, workerId: id, terminal };
}

class Refused extends Error {}

/**
 * Applies a write that acts on a settled worker's result, and marks the worker applied in the same
 * transaction. A refused write rolls back and leaves the result for the next step.
 */
function consume(ctx: Ctx, workerId: string | undefined, write: () => EffectResult): EffectResult {
  if (workerId === undefined) return write();
  let result: EffectResult = { ok: true };
  try {
    ctx.store.transaction(() => {
      result = write();
      if (!result.ok) throw new Refused();
      ctx.store.markWorkerApplied(workerId, ctx.now());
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
      store.transaction(() => {
        store.settleWorker(effect.workerId, {
          outcome: "blocked",
          verdict: null,
          summary,
          endedAt: ctx.now(),
        });
        store.markWorkerApplied(effect.workerId, ctx.now());
      });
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
        const unsafe = unsafeSliceWorktree(store, slug, effect.sliceId);
        if (unsafe) return { ok: false, reason: unsafe };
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
    case "block":
      return consume(ctx, effect.workerId, () => {
        const r = store.releaseSlice(slug, effect.sliceId, effect.reason, "blocked");
        return r.ok ? { ok: true } : { ok: false, reason: r.reason };
      });
    case "discard":
      return consume(ctx, effect.workerId, () => ({ ok: true }));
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
  const mission = store.getMission(slug);
  if (!mission) throw new Error(`Unknown mission: ${slug}`);
  const workers = store.listUnsettledWorkers(slug);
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
  };
  const step = store.nextStep(slug);
  const trace = tracePath(mission);
  mendTrace(trace);
  const write = (effect: Effect, result: EffectResult) =>
    fs.appendFileSync(trace, `${JSON.stringify({ at: now(), step, effect, result })}\n`);
  const ctx: Ctx = { store, mission, options, now };
  const queue = decide(snapshot);
  const refused = new Set<string>();
  const applied: AppliedEffect[] = [];
  for (let i = 0; i < queue.length; i += 1) {
    const effect = queue[i] as Effect;
    if ("sliceId" in effect && refused.has(effect.sliceId) && effect.kind !== "block") {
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
  const progressed = applied.some((a) => a.result.ok && a.effect.kind !== "meter");
  const live = store.listUnsettledWorkers(slug).length;
  const total = performance.now() - startedAt;
  return {
    step,
    applied,
    progressed,
    live,
    ms: { total, own: total - elsewhereMs },
    tokenErrors: tokens.errors,
  };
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
  while (results.length < maxSteps) {
    const r = await runStep(store, slug, options);
    results.push(r);
    options.onStep?.(r);
    if (r.progressed) continue;
    if (r.live === 0 && !awaitingTokens(store, slug, options)) return results;
    await wait(intervalMs);
  }
  throw new Error(`Mission ${slug} still had work after ${maxSteps} steps`);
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
