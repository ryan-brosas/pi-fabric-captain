import type { FailureCause, JudgeAnswer, Lens } from "../kernel.js";
import type { Charged, PauseCause } from "../store-meter.js";
import type {
  EscalationTrigger,
  MissionRecord,
  RebaseRecord,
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
  /**
   * `worker` is the worker's id. A host finds a worker with no recorded terminal by these labels.
   * `repo` (`repoLabel`) names the repo, so the unit's one `hc events` child wakes on any of its missions.
   */
  labels: { mission: string; slice: string; role: Role; worker: string; repo: string };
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
  /** Rebase state of slices that have had a conflict. Missing means none. */
  rebases?: RebaseRecord[];
  /** The integration branch's head, read only when a rebase record has a conflict. */
  integrationHead?: string | null;
  now: number;
  /** What each worker has been charged so far, by worker id (4.3). Absent: nothing yet. */
  charged?: Record<string, Charged>;
  /** Tokens each read worker has used since it started, from the token sources (4.3). */
  usage?: Record<string, number>;
  /** Settled workers whose tokens are not final yet: a step reads them again until a read succeeds. */
  pending?: WorkerRecord[];
  /** Settled workers charged fewer whole seconds than they ran, `endedAt` minus `startedAt` (4.3). */
  unmetered?: WorkerRecord[];
  /**
   * There is a token source and every read this step succeeded. Only then do a settled worker's tokens
   * become final. With no source, nothing is pending and no worker is marked final.
   */
  tokensReadOk?: boolean;
  /** Sources whose read failed this step (4.3). */
  tokenErrors?: readonly { source: string; error?: string }[];
  /** Failed token reads in a row of each worker, running or settled, by worker id (4.3). */
  tokenFailures?: Record<string, number>;
  /** Patch-ids whose law edits you approved on a card, by slice id. Absent: none. */
  lawApproved?: Record<string, string[]>;
  /** Live workers whose slot lease was reclaimed and found no free slot (4.3b): they run unleased. */
  leasesLost?: readonly string[];
  /** The step only watches the mission (`StepOptions.watch`, Q50): settle, meter and caps, nothing else. */
  watch?: boolean;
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
  /**
   * Stops a live worker and settles it blocked, its result acted on. With `outcome: "failed"` (a lost slot lease)
   * it settles failed and its result is left for the failure path: retry and the judge.
   */
  | {
      kind: "stopWorker";
      sliceId: string;
      workerId: string;
      terminal: string;
      reason: string;
      outcome?: "failed";
    }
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
  /** Rebases a completed slice's branch onto the integration head; recovers a rebase a crash left first. */
  | { kind: "rebase"; sliceId: string }
  /** Aborts a rebase left in a reopened slice's worktree and clears its mark, before any builder starts. */
  | { kind: "recover"; sliceId: string }
  /** Sends a completed slice back to a builder to resolve a conflicted rebase. */
  | { kind: "rebuild"; sliceId: string; reason: string }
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
  | { kind: "discard"; sliceId: string; workerId: string; reason: string }
  /** Raises a worker's charged totals to these; the runner adds the difference to the mission's spend. */
  | {
      kind: "meter";
      sliceId: string;
      workerId: string;
      seconds: number;
      tokens: number;
      final?: true;
      /** The worker's token reads failed this many times in a row, as this step saw it (for the trace). */
      failedReads?: number;
      /**
       * This step read the worker's tokens: `failed` adds one to its stored count, `ok` resets it to 0.
       * The store does the arithmetic, so overlapping steps add up instead of overwriting each other.
       */
      tokenRead?: "ok" | "failed";
    }
  /** Pauses the active mission: no worker starts until it resumes. */
  | { kind: "pause"; cause: PauseCause; reason: string };

/** What applying one effect did. */
export type EffectResult =
  | { ok: true; [detail: string]: unknown }
  | { ok: false; reason: string; [detail: string]: unknown };

/**
 * What the card phase does outside `decide`'s effect list: apply an answer recorded since the last step
 * (first thing in a step), and run the notify command for a newly opened card (last thing).
 */
export type CardEffect =
  | { kind: "applyAnswer"; cardId: string; option: string; sliceId?: string }
  | { kind: "notify"; cardId: string; sliceId?: string };

export interface AppliedEffect {
  effect: Effect | CardEffect;
  result: EffectResult;
}
