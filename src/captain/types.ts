import type { Lens, Risk } from "./kernel.js";

export type SliceKind = "parallel" | "stacked" | "research" | "formal";
/** `split`: the judge split it into child slices, which replace it. */
export type SliceStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "integrated"
  | "reverted"
  | "blocked"
  | "split";

/** Per-mission caps. A null cap is off: it never blocks a start. */
export interface Caps {
  tokens: number | null;
  minutes: number | null;
  dollarCents: number | null;
  /** Running workers may go this whole percent past a cap before a hard stop. */
  gracePercent: number;
  maxRetries: number;
  maxSplitDepth: number;
}

/** Spend recorded against the caps, all workers combined. */
export interface Spend {
  tokens: number;
  workerSeconds: number;
  dollarCents: number;
}

export interface MissionRecord {
  slug: string;
  goal: string;
  repoRoot: string;
  baseBranch: string;
  /** Always `captain/<slug>/integration`. */
  integrationBranch: string;
  driveDir: string;
  integrationDir: string;
  caps: Caps;
  spend: Spend;
  status: "active" | "completed" | "paused" | "aborted";
  createdAt: number;
  updatedAt: number;
}

/** The kernel risk facts for a diff, the paths behind each, and the lenses it requires. */
export interface RiskClassification extends Risk {
  changedFiles: string[];
  securityPaths: string[];
  statefulPaths: string[];
  bendPaths: string[];
  lawPaths: string[];
  lenses: Lens[];
}

export interface CommandReceipt {
  cmd: string;
  exitCode: number;
  logPath: string;
  durationMs: number;
}

export interface VerifyReceipt {
  headSha: string;
  /** `git patch-id --stable` of the slice's diff from its merge-base with the integration branch. */
  patchId: string;
  dirty: boolean;
  risk: RiskClassification;
  commands: CommandReceipt[];
  passed: boolean;
  verifiedAt: number;
}

export interface ReviewVerdict {
  lens: Lens;
  runner: string;
  passed: boolean;
  /** The patch-id of the change this review read. */
  patchId: string;
  findings: string;
  artifactPath?: string;
  recordedAt: number;
}

/** Who a worker is: the slice's builder, or a reviewer for one lens. */
export type Role = "builder" | Lens;
export type WorkerOutcome = "completed" | "failed" | "blocked";
export type WorkerVerdict = "pass" | "fail";

/** One builder or reviewer run. It is unsettled until `endedAt` is set. */
export interface WorkerRecord {
  id: string;
  missionSlug: string;
  sliceId: string;
  role: Role;
  /** Null from when the worker is recorded until its host reports the terminal it started. */
  terminal: string | null;
  reportPath: string;
  /** SHA-256 (hex) of the secret token the worker must copy into report.json. Never the token itself. */
  tokenHash: string | null;
  /** Reviewers: the patch-id of the change they review. Builders: null. */
  patchId: string | null;
  startedAt: number;
  endedAt: number | null;
  outcome: WorkerOutcome | null;
  verdict: WorkerVerdict | null;
  summary: string | null;
  /** When a step acted on the settled result; null until then. */
  appliedAt: number | null;
}

export interface SliceRecord {
  missionSlug: string;
  id: string;
  title: string;
  description: string;
  status: SliceStatus;
  kind: SliceKind;
  seatRunner: string;
  seatMachine: string | null;
  scopeGlobs: string[];
  dependsOn: string[];
  parentSliceId: string | null;
  worktreePath: string | null;
  branchName: string | null;
  headSha: string | null;
  terminalAddress: string | null;
  retryCount: number;
  verifyReceipt: VerifyReceipt | null;
  reviews: ReviewVerdict[];
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DecisionCard {
  id: string;
  missionSlug: string;
  sliceId: string | null;
  title: string;
  summary: string;
  changesSummary: string;
  checksSummary: string;
  proofPaths: string[];
  terminalAddress: string | null;
  fabricDecisionId: string | null;
  status: "open" | "approved" | "rejected" | "expired";
  createdAt: number;
  updatedAt: number;
}

export interface IntegrateResult {
  ok: boolean;
  reverted: boolean;
  mergeSha?: string;
  reason?: string;
  postMergeReceipts: CommandReceipt[];
}

export interface MissionSnapshot {
  version: 2;
  updatedAt: number;
  mission: MissionRecord;
  slices: SliceRecord[];
  decisions: DecisionCard[];
}
