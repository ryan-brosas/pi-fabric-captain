import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { LENSES } from "./kernel.js";
import { MERGE_SCHEMA } from "./store-merges.js";
import { METER_SCHEMA } from "./store-meter.js";
import type {
  DecisionCard,
  MissionRecord,
  MissionSnapshot,
  ReviewVerdict,
  SliceKind,
  SliceRecord,
  SliceStatus,
  VerifyReceipt,
  WorkerRecord,
} from "./types.js";

/** Bump on every schema change: nothing migrates while v0.2 is a pre-release (guard: test/captain-schema.test.ts). */
export const SCHEMA_VERSION = 7;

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
    .replace(/^[-.]+|[-.]+$/g, "");
  if (!safeSegment(clean)) throw new Error(`Invalid mission slug: ${JSON.stringify(slug)}`);
  return clean;
}

/** A segment safe in a git ref and a path: letters, digits, `.`, `_`, `-`; no leading `.` or `-`, no `..`, no `.lock` end. */
function safeSegment(s: string): boolean {
  return (
    /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(s) && !s.includes("..") && !s.endsWith(".") && !s.endsWith(".lock")
  );
}

/** Slice ids name a branch (`captain/<slug>/slice/<id>`) and a worktree folder, so they must be one safe segment. */
export function checkSliceId(id: string): string {
  if (!safeSegment(id)) {
    throw new Error(`Invalid slice id: ${JSON.stringify(id)}; use letters, digits, ".", "_" and "-"`);
  }
  return id;
}

/** The base branch reaches git argv, so each of its segments must be safe and none may start with `-`. */
export function checkBaseBranch(name: string): string {
  if (!name.split("/").every(safeSegment)) throw new Error(`Invalid base branch: ${JSON.stringify(name)}`);
  return name;
}

function refuseSchema(dbPath: string, version: number): Error {
  const writer =
    version === 0 ? "was written by Captain v0.1" : `has schema version ${version}, not ${SCHEMA_VERSION}`;
  return new Error(
    `${dbPath} ${writer}. Captain v0.2 can't open it, and nothing migrates. Move it aside to start fresh.`,
  );
}

/** Creates the schema on an empty database; refuses any database with another schema version. */
export function openCaptainDb(db: DatabaseSync, dbPath: string): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (version === SCHEMA_VERSION) {
      db.exec("COMMIT");
      return;
    }
    const { n: tables } = db
      .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'")
      .get() as {
      n: number;
    };
    if (version !== 0 || tables > 0) throw refuseSchema(dbPath, version);
    createSchema(db);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function createSchema(db: DatabaseSync): void {
  const roles = ["builder", ...LENSES].map((r) => `'${r}'`).join(", ");
  db.exec(`
    CREATE TABLE missions (
      slug TEXT PRIMARY KEY,
      goal TEXT NOT NULL,
      repo_root TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      integration_branch TEXT NOT NULL,
      drive_dir TEXT NOT NULL,
      integration_dir TEXT NOT NULL,
      token_cap INTEGER,
      minute_cap INTEGER,
      dollar_cap_cents INTEGER,
      grace_percent INTEGER NOT NULL,
      max_retries INTEGER NOT NULL,
      max_split_depth INTEGER NOT NULL,
      spent_tokens INTEGER NOT NULL DEFAULT 0,
      worker_seconds INTEGER NOT NULL DEFAULT 0,
      spent_dollar_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      steps INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE slices (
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
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (mission_slug, id)
    );

    CREATE TABLE decisions (
      id TEXT NOT NULL,
      mission_slug TEXT NOT NULL REFERENCES missions(slug) ON DELETE CASCADE,
      slice_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('slice', 'law-edit', 'pause', 'note')),
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      changes_summary TEXT NOT NULL DEFAULT '',
      checks_summary TEXT NOT NULL DEFAULT '',
      proof_paths TEXT NOT NULL DEFAULT '[]',
      terminal_address TEXT,
      fabric_decision_id TEXT,
      patch_id TEXT,
      options TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'cancelled')),
      answer TEXT,
      applied_at INTEGER,
      result TEXT,
      notified_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (mission_slug, id),
      CHECK ((status = 'answered') = (answer IS NOT NULL)),
      CHECK (applied_at IS NULL OR status = 'answered')
    );
    CREATE UNIQUE INDEX decisions_open_slice ON decisions (mission_slug, slice_id)
      WHERE status = 'open' AND kind IN ('slice', 'law-edit');
    CREATE UNIQUE INDEX decisions_open_pause ON decisions (mission_slug)
      WHERE status = 'open' AND kind = 'pause';

    CREATE TABLE workers (
      id TEXT PRIMARY KEY,
      mission_slug TEXT NOT NULL REFERENCES missions(slug) ON DELETE CASCADE,
      slice_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN (${roles})),
      terminal TEXT,
      report_path TEXT NOT NULL,
      token_hash TEXT,
      patch_id TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      outcome TEXT CHECK (outcome IN ('completed', 'failed', 'blocked')),
      verdict TEXT CHECK (verdict IN ('pass', 'fail')),
      summary TEXT,
      applied_at INTEGER,
      CHECK ((ended_at IS NULL) = (outcome IS NULL)),
      CHECK (applied_at IS NULL OR ended_at IS NOT NULL),
      FOREIGN KEY (mission_slug, slice_id) REFERENCES slices (mission_slug, id) ON DELETE CASCADE
    );
    CREATE INDEX workers_open ON workers (mission_slug, ended_at, applied_at);

    CREATE TABLE judge_runs (
      id TEXT PRIMARY KEY,
      mission_slug TEXT NOT NULL REFERENCES missions(slug) ON DELETE CASCADE,
      slice_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER NOT NULL,
      answer TEXT NOT NULL CHECK (answer IN ('retry', 'split', 'escalate', 'malformed')),
      tokens INTEGER NOT NULL DEFAULT 0,
      error TEXT
    );

    CREATE TABLE rebases (
      mission_slug TEXT NOT NULL,
      slice_id TEXT NOT NULL,
      rebasing INTEGER NOT NULL DEFAULT 0 CHECK (rebasing IN (0, 1)),
      rebuilds INTEGER NOT NULL DEFAULT 0,
      conflict_files TEXT NOT NULL DEFAULT '[]',
      conflict_onto TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (mission_slug, slice_id),
      FOREIGN KEY (mission_slug, slice_id) REFERENCES slices (mission_slug, id) ON DELETE CASCADE
    );

    ${MERGE_SCHEMA}
    ${METER_SCHEMA}
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      mission_slug TEXT NOT NULL,
      slice_id TEXT,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
}

const optNum = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export function rowToMission(row: Record<string, unknown>): MissionRecord {
  return {
    slug: String(row.slug),
    goal: String(row.goal),
    repoRoot: String(row.repo_root),
    baseBranch: String(row.base_branch),
    integrationBranch: String(row.integration_branch),
    driveDir: String(row.drive_dir),
    integrationDir: String(row.integration_dir),
    caps: {
      tokens: optNum(row.token_cap),
      minutes: optNum(row.minute_cap),
      dollarCents: optNum(row.dollar_cap_cents),
      gracePercent: Number(row.grace_percent),
      maxRetries: Number(row.max_retries),
      maxSplitDepth: Number(row.max_split_depth),
    },
    spend: {
      tokens: Number(row.spent_tokens),
      workerSeconds: Number(row.worker_seconds),
      dollarCents: Number(row.spent_dollar_cents),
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
    lastError: typeof row.last_error === "string" ? row.last_error : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

const optStr = (v: unknown): string | null => (typeof v === "string" ? v : null);

export function rowToWorker(row: Record<string, unknown>): WorkerRecord {
  return {
    id: String(row.id),
    missionSlug: String(row.mission_slug),
    sliceId: String(row.slice_id),
    role: String(row.role) as WorkerRecord["role"],
    terminal: optStr(row.terminal),
    reportPath: String(row.report_path),
    tokenHash: optStr(row.token_hash),
    patchId: optStr(row.patch_id),
    startedAt: Number(row.started_at),
    endedAt: optNum(row.ended_at),
    outcome: optStr(row.outcome) as WorkerRecord["outcome"],
    verdict: optStr(row.verdict) as WorkerRecord["verdict"],
    summary: optStr(row.summary),
    appliedAt: optNum(row.applied_at),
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
    kind: String(row.kind) as DecisionCard["kind"],
    patchId: optStr(row.patch_id),
    options: parseJson<DecisionCard["options"]>(row.options, []),
    status: String(row.status) as DecisionCard["status"],
    answer: parseJson<DecisionCard["answer"]>(row.answer, null),
    appliedAt: optNum(row.applied_at),
    result: optStr(row.result),
    notifiedAt: optNum(row.notified_at),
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
      `# Captain policy (${mission.slug})\n\nGoal: ${mission.goal}\nBase branch: ${mission.baseBranch}\nIntegration branch: ${mission.integrationBranch}\n`,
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
    version: 2,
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
