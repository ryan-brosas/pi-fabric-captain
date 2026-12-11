import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  AutonomyMode,
  BudgetPolicy,
  DecisionCard,
  MissionRecord,
  MissionSnapshot,
  ReviewVerdict,
  SliceKind,
  SliceRecord,
  SliceStatus,
  VerifyReceipt,
} from "./types.js";

export const DEFAULT_BUDGET: BudgetPolicy = {
  maxDispatches: 24,
  maxConcurrent: 3,
  maxRetries: 6,
  maxCostUsd: 25,
};

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function sanitizeSlug(slug: string): string {
  const clean = slug
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!clean) throw new Error(`Invalid mission slug: ${JSON.stringify(slug)}`);
  return clean;
}

export function migrateCaptainDb(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS missions (
      slug TEXT PRIMARY KEY,
      goal TEXT NOT NULL,
      repo_root TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      target_branch TEXT NOT NULL,
      autonomy TEXT NOT NULL,
      drive_dir TEXT NOT NULL,
      integration_dir TEXT NOT NULL,
      max_dispatches INTEGER NOT NULL,
      max_concurrent INTEGER NOT NULL,
      max_retries INTEGER NOT NULL,
      max_cost_usd REAL NOT NULL,
      dispatches INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 0,
      retries INTEGER NOT NULL DEFAULT 0,
      integrated INTEGER NOT NULL DEFAULT 0,
      spent_usd REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS slices (
      mission_slug TEXT NOT NULL REFERENCES missions(slug) ON DELETE CASCADE,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      kind TEXT NOT NULL DEFAULT 'parallel',
      seat_runner TEXT NOT NULL DEFAULT 'pi-durable',
      seat_machine TEXT,
      scope_globs TEXT NOT NULL DEFAULT '[]',
      depends_on TEXT NOT NULL DEFAULT '[]',
      parent_slice_id TEXT,
      worktree_path TEXT,
      branch_name TEXT,
      head_sha TEXT,
      terminal_address TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      verify_receipt TEXT,
      reviews TEXT NOT NULL DEFAULT '[]',
      security_review TEXT,
      formal_review TEXT,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (mission_slug, id)
    );

    CREATE TABLE IF NOT EXISTS decisions (
      id TEXT PRIMARY KEY,
      mission_slug TEXT NOT NULL REFERENCES missions(slug) ON DELETE CASCADE,
      slice_id TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      changes_summary TEXT NOT NULL DEFAULT '',
      checks_summary TEXT NOT NULL DEFAULT '',
      proof_paths TEXT NOT NULL DEFAULT '[]',
      terminal_address TEXT,
      fabric_decision_id TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      mission_slug TEXT NOT NULL,
      slice_id TEXT,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
}

export function rowToMission(row: Record<string, unknown>): MissionRecord {
  return {
    slug: String(row.slug),
    goal: String(row.goal),
    repoRoot: String(row.repo_root),
    baseBranch: String(row.base_branch),
    targetBranch: String(row.target_branch),
    autonomy: String(row.autonomy) as AutonomyMode,
    driveDir: String(row.drive_dir),
    integrationDir: String(row.integration_dir),
    budget: {
      maxDispatches: Number(row.max_dispatches),
      maxConcurrent: Number(row.max_concurrent),
      maxRetries: Number(row.max_retries),
      maxCostUsd: Number(row.max_cost_usd),
    },
    counters: {
      dispatches: Number(row.dispatches),
      active: Number(row.active),
      retries: Number(row.retries),
      integrated: Number(row.integrated),
      spentUsd: Number(row.spent_usd),
    },
    status: String(row.status) as MissionRecord["status"],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function rowToSlice(row: Record<string, unknown>): SliceRecord {
  return {
    missionSlug: String(row.mission_slug),
    id: String(row.id),
    title: String(row.title),
    description: String(row.description),
    status: String(row.status) as SliceStatus,
    kind: String(row.kind) as SliceKind,
    seatRunner: String(row.seat_runner),
    seatMachine: typeof row.seat_machine === "string" ? row.seat_machine : null,
    scopeGlobs: parseJson<string[]>(row.scope_globs, []),
    dependsOn: parseJson<string[]>(row.depends_on, []),
    parentSliceId: typeof row.parent_slice_id === "string" ? row.parent_slice_id : null,
    worktreePath: typeof row.worktree_path === "string" ? row.worktree_path : null,
    branchName: typeof row.branch_name === "string" ? row.branch_name : null,
    headSha: typeof row.head_sha === "string" ? row.head_sha : null,
    terminalAddress: typeof row.terminal_address === "string" ? row.terminal_address : null,
    retryCount: Number(row.retry_count),
    verifyReceipt: parseJson<VerifyReceipt | null>(row.verify_receipt, null),
    reviews: parseJson<ReviewVerdict[]>(row.reviews, []),
    securityReview: parseJson<ReviewVerdict | null>(row.security_review, null),
    formalReview: parseJson<ReviewVerdict | null>(row.formal_review, null),
    lastError: typeof row.last_error === "string" ? row.last_error : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function rowToDecision(row: Record<string, unknown>): DecisionCard {
  return {
    id: String(row.id),
    missionSlug: String(row.mission_slug),
    sliceId: typeof row.slice_id === "string" ? row.slice_id : null,
    title: String(row.title),
    summary: String(row.summary),
    changesSummary: String(row.changes_summary),
    checksSummary: String(row.checks_summary),
    proofPaths: parseJson<string[]>(row.proof_paths, []),
    terminalAddress: typeof row.terminal_address === "string" ? row.terminal_address : null,
    fabricDecisionId: typeof row.fabric_decision_id === "string" ? row.fabric_decision_id : null,
    status: String(row.status) as DecisionCard["status"],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function writeCapyDrive(mission: MissionRecord): void {
  fs.mkdirSync(mission.driveDir, { recursive: true });
  fs.mkdirSync(path.join(mission.driveDir, "artifacts"), { recursive: true });

  const files: Array<[string, string]> = [
    [
      "AGENTS.md",
      `# Captain policy (${mission.slug})\n\nGoal: ${mission.goal}\nAutonomy: ${mission.autonomy}\nBase branch: ${mission.baseBranch}\nTarget branch: ${mission.targetBranch}\n`,
    ],
    [
      "CREW.md",
      `# Crew rules (${mission.slug})\n\n- Work only inside your assigned worktree and slice scope.\n- Run real tests and checks before reporting done.\n- Never weaken assertions or touch unrelated files.\n`,
    ],
    ["NOTES.md", `# Mission notes (${mission.slug})\n\nRecorded learnings across slices:\n`],
    [
      "WORKFLOW.md",
      `# Workflow checks (${mission.slug})\n\nAdd one shell check command per line under \`## checks\` to override auto-detection.\n\n## checks\n`,
    ],
  ];

  for (const [name, content] of files) {
    const target = path.join(mission.driveDir, name);
    if (!fs.existsSync(target)) {
      fs.writeFileSync(target, content, "utf8");
    }
  }
}

export function writeMissionSnapshot(
  captainsRoot: string,
  mission: MissionRecord,
  slices: SliceRecord[],
  decisions: DecisionCard[],
  allMissions: MissionRecord[],
): MissionSnapshot {
  const snapshot: MissionSnapshot = {
    version: 1,
    updatedAt: Date.now(),
    mission,
    slices,
    decisions,
  };
  fs.mkdirSync(mission.driveDir, { recursive: true });
  const tmpPath = path.join(mission.driveDir, "snapshot.json.tmp");
  const finalPath = path.join(mission.driveDir, "snapshot.json");
  fs.writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), "utf8");
  fs.renameSync(tmpPath, finalPath);

  const indexPath = path.join(captainsRoot, "index.json");
  const indexTmp = `${indexPath}.tmp`;
  const summary = allMissions.map((m) => ({
    slug: m.slug,
    goal: m.goal,
    status: m.status,
    snapshotPath: path.join(m.driveDir, "snapshot.json"),
    updatedAt: m.updatedAt,
  }));
  fs.writeFileSync(indexTmp, JSON.stringify({ version: 1, missions: summary }, null, 2), "utf8");
  fs.renameSync(indexTmp, indexPath);
  return snapshot;
}
