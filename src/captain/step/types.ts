import type { Lens } from "../kernel.js";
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
  labels: { mission: string; slice: string; role: Role };
  /** Reviewers may not change the worktree. */
  readOnly: boolean;
}

/** One unsettled worker as its host sees it now. */
export type Observation =
  | { workerId: string; state: "running" }
  | {
      workerId: string;
      state: "settled";
      outcome: WorkerOutcome;
      verdict: WorkerVerdict | null;
      summary: string;
    };

/** Runs builders and reviewers. `hc` in production (4.1b), a fake in tests. */
export interface WorkerHost {
  start(request: WorkerStartRequest): Promise<{ terminal: string }>;
  observe(workers: readonly WorkerRecord[]): Promise<Observation[]>;
  stop(terminal: string): Promise<void>;
}

/** Everything `decide` reads. Built fresh for each step. */
export interface Snapshot {
  mission: MissionRecord;
  slices: SliceRecord[];
  /** Unsettled workers only. */
  workers: WorkerRecord[];
  observations: Observation[];
  now: number;
}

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
  | { kind: "startWorker"; sliceId: string; role: Role; patchId: string | null }
  | { kind: "complete"; sliceId: string }
  | { kind: "verify"; sliceId: string }
  | { kind: "merge"; sliceId: string }
  /** The tracer's stand-in for failure handling; 4.2 replaces it with the judge and an Accept Card. */
  | { kind: "block"; sliceId: string; reason: string };

/** What applying one effect did. */
export type EffectResult =
  | { ok: true; [detail: string]: unknown }
  | { ok: false; reason: string; [detail: string]: unknown };

export interface AppliedEffect {
  effect: Effect;
  result: EffectResult;
}
