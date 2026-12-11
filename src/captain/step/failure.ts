import { afterFailure, type FailureFacts, type JudgeAnswer } from "../kernel.js";
import type { SlotPool } from "../slots.js";
import type { CaptainStore } from "../store.js";
import type { MissionRecord, SliceRecord, SliceStatus, Spend } from "../types.js";
import { JUDGE_FORMAT, type JudgeHost, type JudgeReply } from "./judge.js";
import { type StartGate, startGate } from "./meter.js";
import { freeLease, leaseHolder, leaseSlot } from "./slot.js";
import type { Effect, EffectResult } from "./types.js";

export type FailEffect = Extract<Effect, { kind: "fail" }>;
export type EscalateEffect = Extract<Effect, { kind: "escalate" }>;

const ACTIVE: readonly SliceStatus[] = ["in_progress", "completed"];

/** The most characters of any one text, written by a worker, planner or judge, that go into a judge prompt. */
export const MAX_PROMPT_TEXT = 8 * 1024;

/** The end of `text`, at most `MAX_PROMPT_TEXT` characters, saying how much was cut. */
export const clip = (text: string): string =>
  text.length <= MAX_PROMPT_TEXT
    ? text
    : `[${text.length - MAX_PROMPT_TEXT} characters cut] ${text.slice(-MAX_PROMPT_TEXT)}`;

/** How many splits deep a slice is: 0 for a planned slice, 1 for a part of one, and so on. */
export function splitDepth(slices: readonly SliceRecord[], slice: SliceRecord): number {
  const byId = new Map(slices.map((s) => [s.id, s]));
  let depth = 0;
  for (let at = slice.parentSliceId; at !== null && depth <= slices.length; depth += 1) {
    at = byId.get(at)?.parentSliceId ?? null;
  }
  return depth;
}

function judgePrompt(
  mission: MissionRecord,
  slice: SliceRecord,
  effect: FailEffect,
  facts: Omit<FailureFacts, "judge">,
): string {
  const cause =
    effect.cause.kind === "work"
      ? "the build or its verify failed"
      : `the ${effect.cause.lens} review failed`;
  return [
    `You judge one failed slice of Captain mission ${mission.slug} (goal: ${clip(mission.goal)}).`,
    `Slice ${slice.id}: ${slice.title}`,
    clip(slice.description),
    `Scope: ${clip(slice.scopeGlobs.join(", ")) || "(none)"}`,
    "A split part's scopeGlobs must sit inside this scope; leave them out to keep the whole scope.",
    `It failed because ${cause}: ${clip(effect.reason)}`,
    `Retries used: ${facts.retries} of ${facts.maxRetries}. Split depth: ${facts.depth} of ${facts.maxDepth}.`,
    "Read the worktree if it helps; do not change anything. Answer retry when another attempt can fix it,",
    "split when the slice is too big for one attempt, and escalate when a human must decide.",
    JUDGE_FORMAT,
  ]
    .filter(Boolean)
    .join("\n");
}

export interface FailureCtx {
  store: CaptainStore;
  mission: MissionRecord;
  judge: JudgeHost | undefined;
  now: () => number;
  newId: () => string;
  /** The step's start gate from the meter phase. Absent: the gate on the mission's stored spend alone. */
  gate?: StartGate;
  /** The machine slot pool: a judge leases a slot before it starts and frees it when it returns. */
  slots?: SlotPool;
}

/**
 * Whether a judge may start: the step's gate (caps on this step's metered spend, failed token reads, a
 * paused mission), then the same gate on that spend plus what the store gained since the step's snapshot:
 * judge runs earlier in this step. A meter effect applied before this one counts twice, which only
 * refuses sooner.
 */
function judgeGate(ctx: FailureCtx, mission: MissionRecord): StartGate {
  if (ctx.gate && !ctx.gate.canStart) return ctx.gate;
  const base = ctx.gate?.spend ?? ctx.mission.spend;
  const since = (k: keyof Spend): number => Math.max(0, mission.spend[k] - ctx.mission.spend[k]);
  const spend: Spend = {
    tokens: base.tokens + since("tokens"),
    workerSeconds: base.workerSeconds + since("workerSeconds"),
    dollarCents: base.dollarCents + since("dollarCents"),
  };
  return startGate(mission, spend);
}

/** Asks the judge as run `id`, whose slot lease (if any) is already taken; frees that lease when it returns. */
async function askJudge(
  ctx: FailureCtx,
  slice: SliceRecord,
  prompt: string,
  id: string,
): Promise<JudgeReply> {
  try {
    return await askJudgeLeased(ctx, slice, prompt, id);
  } finally {
    freeLease(ctx.store, ctx.mission, ctx.slots, id, ctx.now());
  }
}

async function askJudgeLeased(
  ctx: FailureCtx,
  slice: SliceRecord,
  prompt: string,
  id: string,
): Promise<JudgeReply> {
  if (!ctx.judge) return { answer: "malformed", reason: "", parts: [], tokens: 0, error: "No judge host" };
  const startedAt = ctx.now();
  let reply: JudgeReply;
  try {
    reply = await ctx.judge.ask({
      missionSlug: ctx.mission.slug,
      sliceId: slice.id,
      cwd: slice.worktreePath ?? ctx.mission.repoRoot,
      prompt,
    });
  } catch (err) {
    const error = `Judge failed: ${err instanceof Error ? err.message : String(err)}`;
    reply = { answer: "malformed", reason: "", parts: [], tokens: 0, error };
  }
  ctx.store.failures.recordJudgeRun({
    id,
    missionSlug: ctx.mission.slug,
    sliceId: slice.id,
    startedAt,
    endedAt: Math.max(startedAt, ctx.now()),
    answer: reply.answer,
    tokens: reply.tokens,
    error: reply.error,
  });
  return reply;
}

/** Blocks a slice for a human, with the reason an Accept Card shows. */
export function escalate(
  ctx: Pick<FailureCtx, "store" | "mission" | "now">,
  e: EscalateEffect,
): EffectResult {
  const { trigger, reason, status = "blocked" } = e;
  const input = { trigger, reason, cause: e.cause ?? null, judge: e.judge ?? null, status };
  const r = ctx.store.failures.escalate(ctx.mission.slug, e.sliceId, input, ctx.now());
  return r.ok ? { ok: true, status } : { ok: false, reason: r.reason };
}

/**
 * Resolves a failure: asks the judge only when its answer can change the kernel's decision, records the
 * judge run, then returns the write for `kernel.afterFailure`'s answer: retry, split or escalate. The
 * caller applies the write in the transaction that marks the failed worker's result applied.
 */
export async function resolveFailure(ctx: FailureCtx, effect: FailEffect): Promise<() => EffectResult> {
  const { store } = ctx;
  const slug = ctx.mission.slug;
  const slices = store.listSlices(slug);
  const slice = slices.find((s) => s.id === effect.sliceId);
  if (!slice || !ACTIVE.includes(slice.status)) {
    const reason = `Slice ${effect.sliceId} is ${slice?.status ?? "gone"}, not in progress or completed`;
    return () => ({ ok: false, reason });
  }
  const mission = store.getMission(slug) ?? ctx.mission;
  const gate = judgeGate(ctx, mission);
  const facts: Omit<FailureFacts, "judge"> = {
    cause: effect.cause,
    retries: slice.retryCount,
    maxRetries: mission.caps.maxRetries,
    depth: splitDepth(slices, slice),
    maxDepth: mission.caps.maxSplitDepth,
    budgetLeft: gate.canStart,
  };
  // Past the gate budgetLeft is false, so no judge answer changes the kernel's decision and none starts.
  const judgeCounts = (["retry", "split"] as const).some(
    (judge) => afterFailure({ ...facts, judge }) !== "escalate",
  );
  let reply: JudgeReply | null = null;
  if (judgeCounts) {
    // The judge leases a slot first; with none free the failure waits, unresolved, for a later step.
    const id = ctx.newId();
    const wait = leaseSlot(ctx.slots, id, leaseHolder(ctx.mission), "judge", ctx.now());
    if (wait) return () => wait;
    reply = await askJudge(ctx, slice, judgePrompt(mission, slice, effect, facts), id);
  }
  const judge: JudgeAnswer = reply?.answer ?? "escalate";
  const next = afterFailure({ ...facts, judge });
  const at = ctx.now();
  const noJudge = gate.canStart
    ? ""
    : ` (no judge: ${gate.startRefusal ?? `mission ${slug} is ${mission.status}`})`;
  const verdict = { next, judge, ...(reply?.error ? { judgeError: reply.error } : {}) };
  return () => {
    if (next === "retry") {
      const r = store.failures.retry(slug, slice.id, effect.reason, at);
      return r.ok ? { ok: true, ...verdict } : { ok: false, reason: r.reason };
    }
    if (next === "split") {
      const r = store.failures.split(slug, slice.id, reply?.parts ?? [], effect.reason, at);
      if (r.ok) return { ok: true, ...verdict, parts: r.value };
      const reason = `${effect.reason} (split refused: ${r.reason})`;
      const e = escalate(ctx, { ...effect, kind: "escalate", trigger: "failure", reason, judge });
      return e.ok ? { ok: true, ...verdict, next: "escalate" } : e;
    }
    const reason = `${effect.reason}${noJudge}`;
    const e = escalate(ctx, { ...effect, kind: "escalate", trigger: "failure", reason, judge });
    return e.ok ? { ok: true, ...verdict } : e;
  };
}
