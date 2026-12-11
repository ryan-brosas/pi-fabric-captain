import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildHerdrTaskPrompt } from "../../herdr/settlement.js";
import { integrateSlice, prepareSliceWorktree, verifySlice } from "../git-refinery.js";
import { LENS_TEMPLATES } from "../risk.js";
import type { CaptainStore } from "../store.js";
import type { MissionRecord, Role, SliceRecord } from "../types.js";
import { decide, followUp } from "./decide.js";
import type { AppliedEffect, Effect, EffectResult, Snapshot, WorkerHost } from "./types.js";

export interface StepOptions {
  host: WorkerHost;
  now?: () => number;
  /** Makes worker ids; each worker's report sits at `<driveDir>/workers/<id>/report.json`. */
  newId?: () => string;
  /** Verify commands; default: detected from the repo or WORKFLOW.md. */
  verifyCommands?: string[];
  /** Post-merge commands; default: detected from the repo or WORKFLOW.md. */
  postMergeCommands?: string[];
}

export interface StepResult {
  step: number;
  applied: AppliedEffect[];
  /** Unsettled workers after the step. */
  live: number;
}

export interface MissionRunOptions extends StepOptions {
  wait?: (ms: number) => Promise<void>;
  /** Wait between steps while workers run. Default 60 s. */
  intervalMs?: number;
  /** Throws past this many steps. Default: no limit. */
  maxSteps?: number;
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

function nextStepNumber(file: string): number {
  if (!fs.existsSync(file)) return 1;
  const last = fs.readFileSync(file, "utf8").trimEnd().split("\n").pop();
  if (!last) return 1;
  const step = (JSON.parse(last) as { step?: unknown }).step;
  return typeof step === "number" ? step + 1 : 1;
}

function workerPrompt(
  mission: MissionRecord,
  slice: SliceRecord,
  role: Role,
  patchId: string | null,
  reportPath: string,
): string {
  if (role === "builder") {
    const task = [
      `Build slice ${slice.id}: ${slice.title}`,
      slice.description,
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

async function startWorker(
  ctx: Ctx,
  effect: Extract<Effect, { kind: "startWorker" }>,
): Promise<EffectResult> {
  const { store, mission } = ctx;
  const slice = store.getSlice(mission.slug, effect.sliceId);
  if (!slice?.worktreePath) return { ok: false, reason: `Slice ${effect.sliceId} has no worktree` };
  const id = (ctx.options.newId ?? randomUUID)();
  const reportPath = path.join(mission.driveDir, "workers", id, "report.json");
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  const { role } = effect;
  const { terminal } = await ctx.options.host.start({
    missionSlug: mission.slug,
    sliceId: slice.id,
    role,
    template: role === "builder" ? "builder" : LENS_TEMPLATES[role].template,
    cwd: slice.worktreePath,
    prompt: workerPrompt(mission, slice, role, effect.patchId, reportPath),
    reportPath,
    labels: { mission: mission.slug, slice: slice.id, role },
    readOnly: role !== "builder",
  });
  store.addWorker({
    id,
    missionSlug: mission.slug,
    sliceId: slice.id,
    role,
    terminal,
    reportPath,
    patchId: effect.patchId,
    startedAt: ctx.now(),
  });
  return { ok: true, workerId: id, terminal };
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
    case "recordReview":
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
    case "claim": {
      const claim = store.claimSlice(slug, effect.sliceId);
      if (!claim.ok) return { ok: false, reason: claim.reason };
      const wt = prepareSliceWorktree(store, slug, effect.sliceId);
      return { ok: true, worktreePath: wt.worktreePath, branchName: wt.branchName };
    }
    case "startWorker":
      return startWorker(ctx, effect);
    case "complete":
      store.markSliceCompleted(slug, effect.sliceId);
      return { ok: true };
    case "verify": {
      const r = verifySlice(store, slug, effect.sliceId, { commands: options.verifyCommands });
      return { ok: true, passed: r.passed, headSha: r.headSha, patchId: r.patchId };
    }
    case "merge": {
      const r = integrateSlice(store, slug, effect.sliceId, { postMergeCommands: options.postMergeCommands });
      return r.ok
        ? { ok: true, mergeSha: r.mergeSha }
        : { ok: false, reason: r.reason ?? "Merge refused", reverted: r.reverted };
    }
    case "block": {
      const r = store.releaseSlice(slug, effect.sliceId, effect.reason, "blocked");
      return r.ok ? { ok: true } : { ok: false, reason: r.reason };
    }
  }
}

/**
 * One step: build the snapshot, decide, then apply each effect in order through the store, the
 * refinery and the host, appending one trace line per applied effect. A refused claim skips the
 * rest of that slice's effects in this step.
 */
export async function runStep(store: CaptainStore, slug: string, options: StepOptions): Promise<StepResult> {
  const now = options.now ?? Date.now;
  const mission = store.getMission(slug);
  if (!mission) throw new Error(`Unknown mission: ${slug}`);
  const workers = store.listUnsettledWorkers(slug);
  const snapshot: Snapshot = {
    mission,
    slices: store.listSlices(slug),
    workers,
    observations: await options.host.observe(workers),
    now: now(),
  };
  const trace = tracePath(mission);
  const step = nextStepNumber(trace);
  const ctx: Ctx = { store, mission, options, now };
  const queue = decide(snapshot);
  const refused = new Set<string>();
  const applied: AppliedEffect[] = [];
  for (let i = 0; i < queue.length; i += 1) {
    const effect = queue[i] as Effect;
    let result: EffectResult;
    try {
      result = refused.has(effect.sliceId)
        ? { ok: false, reason: `Skipped: the claim on ${effect.sliceId} was refused` }
        : await apply(ctx, effect);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      fs.appendFileSync(
        trace,
        `${JSON.stringify({ at: now(), step, effect, result: { ok: false, reason } })}\n`,
      );
      throw err;
    }
    if (effect.kind === "claim" && !result.ok) refused.add(effect.sliceId);
    fs.appendFileSync(trace, `${JSON.stringify({ at: now(), step, effect, result })}\n`);
    applied.push({ effect, result });
    queue.splice(i + 1, 0, ...followUp(effect, result));
  }
  return { step, applied, live: store.listUnsettledWorkers(slug).length };
}

/**
 * Runs steps until one does nothing and no worker is live. Steps again at once after a step that
 * did something; waits `intervalMs` after an idle step while workers run.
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
    if (r.applied.length > 0) continue;
    if (r.live === 0) return results;
    await wait(intervalMs);
  }
  throw new Error(`Mission ${slug} still had work after ${maxSteps} steps`);
}
