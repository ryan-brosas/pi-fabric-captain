import type { FailureCause, JudgeAnswer, Lens } from "../kernel.js";
import type { EscalationTrigger } from "../store-failures.js";
import type {
  MissionRecord,
  Role,
  SliceRecord,
  WorkerOutcome,
  WorkerRecord,
  WorkerVerdict,
} from "../types.js";

/** What the runner asks a worker host to start. */
export interface WorkerStartRequest {
  missionSlug: string;
  sliceId: string;
  role: Role;
  /** A template from `LENS_TEMPLATES`, or `builder`. */
  template: string;
  /** The slice worktree. */
  cwd: string;
  prompt: string;
  reportPath: string;
  /** `worker` is the worker's id. A host finds a worker with no recorded terminal by these labels. */
  labels: { mission: string; slice: string; role: Role; worker: string };
  /** Reviewers may not change the worktree. */
  readOnly: boolean;
  /** The worker's secret token, already in `prompt`. A host may keep it in memory only, to redact it. */
  token?: string;
}

/** One unsettled worker as its host sees it now. */
export type Observation =
  | {
      workerId: string;
      state: "running";
      /** The terminal the host found by labels for a worker recorded without one. */
      terminal?: string;
    }
  | {
      workerId: string;
      state: "settled";
      outcome: WorkerOutcome;
      verdict: WorkerVerdict | null;
      summary: string;
    };

/** Runs builders and reviewers. `hc` in production (4.1b), a fake in tests. */
export interface WorkerHost {
  /** Starts a worker. A throw fails only this start: the next observe finds it by label or settles it failed. */
  start(request: WorkerStartRequest): Promise<{ terminal: string }>;
  /**
   * Reports each worker's state. A worker with a null terminal was recorded but may not have started:
   * find it by its labels and report it running with its terminal, or settled `failed` if none exists.
   */
  observe(workers: readonly WorkerRecord[]): Promise<Observation[]>;
  /** Stops a worker. A throw leaves it live, and the next step tries again. */
  stop(terminal: string): Promise<void>;
  /** The templates this host can start. Without it, every template counts as present. */
  templates?(): Promise<string[]>;
}

/** Everything `decide` reads. Built fresh for each step. */
export interface Snapshot {
  mission: MissionRecord;
  slices: SliceRecord[];
  /** Unsettled workers. */
  workers: WorkerRecord[];
  /** Settled workers whose result no step has acted on yet. */
  settled: WorkerRecord[];
  observations: Observation[];
  /** The host's templates; null or absent when unknown. A required lens without one escalates. */
  templates?: string[] | null;
  now: number;
}

/**
 * `recordReview`, `complete`, `discard` and `block` with a `workerId` act on that settled worker's
 * result; the runner marks the worker applied in the same transaction, so each result is acted on once.
 */
export type Effect =
  | {
      kind: "settle";
      workerId: string;
      sliceId: string;
      role: Role;
      outcome: WorkerOutcome;
      verdict: WorkerVerdict | null;
      summary: string;
      endedAt: number;
    }
  /** Records the terminal a host found for a worker recorded without one. */
  | { kind: "attach"; sliceId: string; workerId: string; terminal: string }
  /** Stops a live worker whose slice is no longer in progress or completed, and settles it blocked. */
  | { kind: "stopWorker"; sliceId: string; workerId: string; terminal: string; reason: string }
  | {
      kind: "recordReview";
      sliceId: string;
      workerId: string;
      lens: Lens;
      passed: boolean;
      /** The patch-id the reviewer read, not the slice's current one. */
      patchId: string;
      findings: string;
      reportPath: string;
      recordedAt: number;
    }
  | { kind: "claim"; sliceId: string }
  /** Creates the slice worktree, or records an existing one. */
  | { kind: "prepare"; sliceId: string }
  | { kind: "startWorker"; sliceId: string; role: Role; patchId: string | null }
  | { kind: "complete"; sliceId: string; workerId: string }
  | { kind: "verify"; sliceId: string }
  | { kind: "merge"; sliceId: string }
  /** The tracer's stand-in for failure handling; 4.2 replaces it with the judge and an Accept Card. */
  | { kind: "block"; sliceId: string; reason: string; workerId?: string }
  /** A failure the judge and `kernel.afterFailure` resolve: back to pending, split, or escalate. */
  | { kind: "fail"; sliceId: string; cause: FailureCause; reason: string; workerId?: string }
  /** Blocks the slice (a reverted one stays reverted) and records why, for an Accept Card. */
  | {
      kind: "escalate";
      sliceId: string;
      trigger: EscalationTrigger;
      reason: string;
      workerId?: string;
      status?: "blocked" | "reverted";
      cause?: FailureCause;
      judge?: JudgeAnswer;
    }
  /** Acts on a builder result that has nothing left to do: its slice is no longer in progress. */
  | { kind: "discard"; sliceId: string; workerId: string; reason: string };

/** What applying one effect did. */
export type EffectResult =
  | { ok: true; [detail: string]: unknown }
  | { ok: false; reason: string; [detail: string]: unknown };

export interface AppliedEffect {
  effect: Effect;
  result: EffectResult;
}
