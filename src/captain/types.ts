import type { Lens, Risk } from "./kernel.js";

export type SliceKind = "parallel" | "stacked" | "research" | "formal";
/** `split`: the judge split it into child slices, which replace it. `dropped`: you dropped it from a card. */
export type SliceStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "integrated"
  | "reverted"
  | "blocked"
  | "split"
  | "dropped";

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
  /** Its exit code; 1 when Captain stopped it, it never started, or a signal ended it (`reason` says why). */
  exitCode: number;
  /** Why it failed without an exit code: a timeout, too much output, a failed start, or `killed by <SIGNAL>`. Absent or null when it exited. */
  reason?: string | null;
  logPath: string;
  durationMs: number;
}

/** The tools of the proof checks Captain runs itself, and the lens whose failure each one's failure is. */
export type ProofTool = "bend" | "gdp-wired";
export type ProofLens = Extract<Lens, "bend-prover" | "law-guard">;

/** One proof check Captain ran on a slice's verified commit: `bend <PROOF.bend> --verdict` or `gdp-wired check`. */
export interface ProofReceipt {
  tool: ProofTool;
  lens: ProofLens;
  /** Relative to the worktree: the `PROOF.bend`, or every file holding a law line (`proof-check.planProofs`). */
  files: string[];
  /** What ran, the tool as an absolute path; null when the tool was not found. */
  argv: string[] | null;
  passed: boolean;
  exitCode: number | null;
  /** Why it failed: a missing tool, a timeout, too much output, the exit code, or no `ALL PROOFS CHECK`. */
  reason: string | null;
  logPath: string;
  durationMs: number;
}

export interface VerifyReceipt {
  headSha: string;
  /** `git patch-id --verbatim` of the slice's diff from its merge-base with the integration branch (ADR 0006). */
  patchId: string;
  dirty: boolean;
  risk: RiskClassification;
  commands: CommandReceipt[];
  /**
   * The proof checks of this commit. Absent on a receipt written before Captain ran them: the merge gate
   * counts that as not passed.
   */
  proofs?: ProofReceipt[];
  /** Clean, not empty, every command exited 0, and every proof check passed. */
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

/**
 * Captain's rebase state for one slice branch (spec Q25, ADR 0006). One row per slice that has had a
 * conflict with the integration branch.
 */
export interface RebaseRecord {
  missionSlug: string;
  sliceId: string;
  /** Set before Captain runs `git rebase` and cleared when it ends; still set after a crash mid-rebase. */
  rebasing: boolean;
  /** Builders sent to resolve a conflicted rebase. */
  rebuilds: number;
  /** The files of the last conflicted rebase. */
  conflictFiles: string[];
  /** The integration head the last rebase conflicted on; null when the last rebase did not end in conflict. */
  conflictOnto: string | null;
  updatedAt: number;
}

/**
 * Why a slice escalated. `failure`: the kernel's `afterFailure` said escalate. `rebase`: the rebase path
 * blocked it. `law-edit`: its change edits law files. `dropped-dependency`: it depends on a dropped slice.
 */
export type EscalationTrigger =
  | "failure"
  | "worker-blocked"
  | "template"
  | "setup"
  | "merge"
  | "revert"
  | "rebase"
  | "law-edit"
  | "dropped-dependency";

/** What opens a slice card: the escalation's trigger and reason. */
export interface SliceBlock {
  trigger: EscalationTrigger | "unknown";
  reason: string;
}

/**
 * What an Accept Card asks (ADR 0007). `slice`: a blocked or reverted slice (retry, drop). `law-edit`: a
 * change to law files, bound to one patch-id (approve, drop). `pause`: the service paused the mission by
 * itself (raise-caps, resume, end). `note`: a record Pi wrote with `captain.decision_record` (ack).
 */
export type CardKind = "slice" | "law-edit" | "pause" | "note";
export type CardOptionId = "retry" | "drop" | "approve" | "raise-caps" | "resume" | "end" | "ack";
export type CardStatus = "open" | "answered" | "cancelled";
/** Where an answer came from. */
export type CardVia = "cli" | "pi" | "captain-ui" | "herdr-app" | "fabric-decisions";
/** The values an option takes: `raise-caps` takes new caps. */
export type CardValueName = "tokens" | "minutes" | "dollars";

export interface CardOption {
  id: CardOptionId;
  label: string;
  takes?: CardValueName[];
}

/** New caps for `raise-caps`: tokens, worker-minutes and whole cents. */
export interface CardValues {
  tokens?: number;
  minutes?: number;
  dollarCents?: number;
}

export interface CardAnswer {
  option: CardOptionId;
  values: CardValues;
  answeredBy: string;
  via: CardVia;
  at: number;
}

export interface DecisionCard {
  id: string;
  missionSlug: string;
  sliceId: string | null;
  kind: CardKind;
  title: string;
  summary: string;
  changesSummary: string;
  checksSummary: string;
  proofPaths: string[];
  terminalAddress: string | null;
  fabricDecisionId: string | null;
  /** `law-edit`: the patch-id an approval covers. Null otherwise. */
  patchId: string | null;
  options: CardOption[];
  status: CardStatus;
  answer: CardAnswer | null;
  /** When the service applied the answer; null until then. */
  appliedAt: number | null;
  /** What applying the answer did. */
  result: string | null;
  /** When the notify command ran for this card (once); null until then. */
  notifiedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface IntegrateResult {
  ok: boolean;
  reverted: boolean;
  mergeSha?: string;
  reason?: string;
  /** Set when the merge would conflict with the integration branch: the conflicted files. Nothing was merged. */
  conflictFiles?: string[];
  postMergeReceipts: CommandReceipt[];
}

export interface MissionSnapshot {
  version: 2;
  updatedAt: number;
  mission: MissionRecord;
  slices: SliceRecord[];
  decisions: DecisionCard[];
}
