export type AutonomyMode = "integration" | "main" | "manual";
export type SliceKind = "parallel" | "stacked" | "research" | "formal";
export type SliceStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "integrated"
  | "reverted"
  | "failed"
  | "blocked";

export interface BudgetPolicy {
  maxDispatches: number;
  maxConcurrent: number;
  maxRetries: number;
  maxCostUsd: number;
}

export interface BudgetCounters {
  dispatches: number;
  active: number;
  retries: number;
  integrated: number;
  spentUsd: number;
}

export interface MissionRecord {
  slug: string;
  goal: string;
  repoRoot: string;
  baseBranch: string;
  targetBranch: string;
  autonomy: AutonomyMode;
  driveDir: string;
  integrationDir: string;
  budget: BudgetPolicy;
  counters: BudgetCounters;
  status: "active" | "completed" | "paused" | "aborted";
  createdAt: number;
  updatedAt: number;
}

export interface RiskClassification {
  diffLines: number;
  changedFiles: string[];
  reviewLenses: 1 | 2 | 3;
  securitySensitive: boolean;
  securityPaths: string[];
  formalSensitive: boolean;
  formalPaths: string[];
  recommendedReviewers: string[];
}

export interface CommandReceipt {
  cmd: string;
  exitCode: number;
  logPath: string;
  durationMs: number;
}

export interface VerifyReceipt {
  headSha: string;
  dirty: boolean;
  risk: RiskClassification;
  commands: CommandReceipt[];
  passed: boolean;
  verifiedAt: number;
}

export interface ReviewVerdict {
  reviewer: string;
  runner: string;
  passed: boolean;
  findings: string;
  artifactPath?: string;
  recordedAt: number;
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
  securityReview: ReviewVerdict | null;
  formalReview: ReviewVerdict | null;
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
  version: 1;
  updatedAt: number;
  mission: MissionRecord;
  slices: SliceRecord[];
  decisions: DecisionCard[];
}
