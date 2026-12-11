import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_CAPS, startRefusal } from "./caps.js";
import { LENSES, MAX_NAT } from "./kernel.js";
import { findScopeConflicts } from "./scope.js";
import {
  openCaptainDb,
  rowToDecision,
  rowToMission,
  rowToSlice,
  rowToWorker,
  sanitizeSlug,
  writeCapyDrive,
  writeMissionSnapshot,
} from "./store-schema.js";
import type {
  Caps,
  DecisionCard,
  MissionRecord,
  MissionSnapshot,
  ReviewVerdict,
  Role,
  SliceKind,
  SliceRecord,
  SliceStatus,
  Spend,
  VerifyReceipt,
  WorkerOutcome,
  WorkerRecord,
  WorkerVerdict,
} from "./types.js";

export interface InitMissionInput {
  slug: string;
  goal: string;
  baseBranch?: string;
  caps?: Partial<Caps>;
}

function wholeNumber(what: string, n: unknown): number {
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_NAT) {
    throw new RangeError(`${what} must be a whole number from 0 to ${MAX_NAT}, got ${String(n)}`);
  }
  return n;
}

function resolveCaps(input: Partial<Caps> = {}): Caps {
  const caps = { ...DEFAULT_CAPS };
  for (const key of Object.keys(DEFAULT_CAPS) as (keyof Caps)[]) {
    const v = input[key];
    if (v === undefined) continue;
    if (v === null && (key === "tokens" || key === "minutes" || key === "dollarCents")) caps[key] = null;
    else (caps as Record<keyof Caps, number | null>)[key] = wholeNumber(`caps.${key}`, v);
  }
  return caps;
}

export interface AddSliceInput {
  missionSlug: string;
  id: string;
  title: string;
  description?: string;
  kind?: SliceKind;
  seatRunner?: string;
  seatMachine?: string;
  scopeGlobs?: string[];
  dependsOn?: string[];
  parentSliceId?: string;
}

export interface AddWorkerInput {
  id: string;
  missionSlug: string;
  sliceId: string;
  role: Role;
  terminal: string;
  reportPath: string;
  patchId?: string | null;
  startedAt: number;
}

export interface WorkerSettlement {
  outcome: WorkerOutcome;
  verdict: WorkerVerdict | null;
  summary: string;
  endedAt: number;
}

const ROLES: readonly string[] = ["builder", ...LENSES];
const OUTCOMES: readonly string[] = ["completed", "failed", "blocked"];
const VERDICTS: readonly (string | null)[] = ["pass", "fail", null];

export class CaptainStore {
  readonly repoRoot: string;
  readonly captainsRoot: string;
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(repoRoot: string, dbFileName = "captain.sqlite") {
    this.repoRoot = path.resolve(repoRoot);
    this.captainsRoot = path.join(this.repoRoot, ".pi", "captains");
    fs.mkdirSync(this.captainsRoot, { recursive: true });
    this.dbPath = path.join(this.captainsRoot, dbFileName);
    this.db = new DatabaseSync(this.dbPath);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000;");
      openCaptainDb(this.db, this.dbPath);
      this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  private recordEvent(missionSlug: string, kind: string, payload: unknown, sliceId?: string | null): void {
    this.db
      .prepare(
        "INSERT INTO events (mission_slug, slice_id, kind, payload, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(missionSlug, sliceId ?? null, kind, JSON.stringify(payload), Date.now());
  }

  writeSnapshot(slug: string): MissionSnapshot | null {
    const mission = this.getMission(slug);
    if (!mission) return null;
    return writeMissionSnapshot(
      this.captainsRoot,
      mission,
      this.listSlices(slug),
      this.listDecisions(slug),
      this.listMissions(),
    );
  }

  initMission(input: InitMissionInput): MissionRecord {
    const slug = sanitizeSlug(input.slug);
    const existing = this.getMission(slug);
    if (existing) {
      writeCapyDrive(existing);
      this.writeSnapshot(slug);
      return existing;
    }

    const now = Date.now();
    const baseBranch = input.baseBranch ?? "main";
    const integrationBranch = `captain/${slug}/integration`;
    const driveDir = path.join(this.captainsRoot, slug);
    const integrationDir = path.join(driveDir, "integration");
    const caps = resolveCaps(input.caps);

    this.db
      .prepare(
        `INSERT INTO missions (
          slug, goal, repo_root, base_branch, integration_branch, drive_dir, integration_dir,
          token_cap, minute_cap, dollar_cap_cents, grace_percent, max_retries, max_split_depth,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        slug,
        input.goal,
        this.repoRoot,
        baseBranch,
        integrationBranch,
        driveDir,
        integrationDir,
        caps.tokens,
        caps.minutes,
        caps.dollarCents,
        caps.gracePercent,
        caps.maxRetries,
        caps.maxSplitDepth,
        now,
        now,
      );

    const mission = this.getMission(slug);
    if (!mission) throw new Error(`Failed to persist mission ${slug}`);
    writeCapyDrive(mission);
    this.recordEvent(slug, "mission.init", { goal: input.goal, caps });
    this.writeSnapshot(slug);
    return mission;
  }

  getMission(slug: string): MissionRecord | null {
    const row = this.db.prepare("SELECT * FROM missions WHERE slug = ?").get(slug) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToMission(row) : null;
  }

  listMissions(): MissionRecord[] {
    const rows = this.db.prepare("SELECT * FROM missions ORDER BY updated_at DESC").all() as Record<
      string,
      unknown
    >[];
    return rows.map((r) => rowToMission(r));
  }

  addSlice(input: AddSliceInput): SliceRecord {
    const mission = this.getMission(input.missionSlug);
    if (!mission) throw new Error(`Unknown mission: ${input.missionSlug}`);
    const now = Date.now();
    const defaultRunner = input.kind === "formal" ? "herdr.law-guard" : (input.seatRunner ?? "pi-durable");

    this.db
      .prepare(
        `INSERT INTO slices (
          mission_slug, id, title, description, status, kind, seat_runner, seat_machine,
          scope_globs, depends_on, parent_slice_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.missionSlug,
        input.id,
        input.title,
        input.description ?? "",
        input.kind ?? "parallel",
        defaultRunner,
        input.seatMachine ?? null,
        JSON.stringify(input.scopeGlobs ?? []),
        JSON.stringify(input.dependsOn ?? []),
        input.parentSliceId ?? null,
        now,
        now,
      );

    this.recordEvent(input.missionSlug, "slice.added", { id: input.id, title: input.title }, input.id);
    this.writeSnapshot(input.missionSlug);
    const slice = this.getSlice(input.missionSlug, input.id);
    if (!slice) throw new Error(`Failed to load slice ${input.id}`);
    return slice;
  }

  getSlice(missionSlug: string, id: string): SliceRecord | null {
    const row = this.db
      .prepare("SELECT * FROM slices WHERE mission_slug = ? AND id = ?")
      .get(missionSlug, id) as Record<string, unknown> | undefined;
    return row ? rowToSlice(row) : null;
  }

  listSlices(missionSlug: string): SliceRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM slices WHERE mission_slug = ? ORDER BY created_at ASC, id ASC")
      .all(missionSlug) as Record<string, unknown>[];
    return rows.map((r) => rowToSlice(r));
  }

  listReadySlices(missionSlug: string): SliceRecord[] {
    const all = this.listSlices(missionSlug);
    const doneIds = new Set(all.filter((s) => s.status === "integrated").map((s) => s.id));
    const activeSlices = all.filter((s) => s.status === "in_progress");
    return all.filter((slice) => {
      if (slice.status !== "pending") return false;
      if (!slice.dependsOn.every((dep) => doneIds.has(dep))) return false;
      return findScopeConflicts(slice.scopeGlobs, activeSlices).length === 0;
    });
  }

  /** Adds spend to a mission. Each amount must be a non-negative whole number. */
  addSpend(slug: string, spend: Partial<Spend>): MissionRecord {
    const add = {
      tokens: wholeNumber("spend.tokens", spend.tokens ?? 0),
      workerSeconds: wholeNumber("spend.workerSeconds", spend.workerSeconds ?? 0),
      dollarCents: wholeNumber("spend.dollarCents", spend.dollarCents ?? 0),
    };
    const res = this.db
      .prepare(
        `UPDATE missions
         SET spent_tokens = spent_tokens + ?, worker_seconds = worker_seconds + ?,
             spent_dollar_cents = spent_dollar_cents + ?, updated_at = ?
         WHERE slug = ?`,
      )
      .run(add.tokens, add.workerSeconds, add.dollarCents, Date.now(), slug);
    if (res.changes === 0) throw new Error(`Unknown mission: ${slug}`);
    this.recordEvent(slug, "mission.spend", add);
    this.writeSnapshot(slug);
    const mission = this.getMission(slug);
    if (!mission) throw new Error(`Failed to reload mission ${slug}`);
    return mission;
  }

  claimSlice(
    missionSlug: string,
    sliceId: string,
    options?: { seatRunner?: string; seatMachine?: string; terminalAddress?: string },
  ): { ok: true; slice: SliceRecord } | { ok: false; reason: string } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const mission = this.getMission(missionSlug);
      if (!mission) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: `Unknown mission: ${missionSlug}` };
      }
      const slice = this.getSlice(missionSlug, sliceId);
      if (!slice) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: `Unknown slice: ${sliceId}` };
      }
      if (slice.status !== "pending") {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: `Slice ${sliceId} is ${slice.status}, not pending` };
      }

      const all = this.listSlices(missionSlug);
      const doneIds = new Set(all.filter((s) => s.status === "integrated").map((s) => s.id));
      const missingDeps = slice.dependsOn.filter((d) => !doneIds.has(d));
      if (missingDeps.length > 0) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: `Unmet dependencies: ${missingDeps.join(", ")}` };
      }

      const activeSlices = all.filter((s) => s.status === "in_progress");
      const conflicts = findScopeConflicts(slice.scopeGlobs, activeSlices);
      if (conflicts.length > 0) {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          reason: `Scope lease conflict with ${conflicts.map((c) => `${c.sliceId}(${c.overlap})`).join(", ")}`,
        };
      }

      const refusal = startRefusal(mission);
      if (refusal) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: refusal };
      }

      this.db
        .prepare(
          `UPDATE slices
           SET status = 'in_progress',
               seat_runner = COALESCE(?, seat_runner),
               seat_machine = COALESCE(?, seat_machine),
               terminal_address = COALESCE(?, terminal_address),
               updated_at = ?
           WHERE mission_slug = ? AND id = ?`,
        )
        .run(
          options?.seatRunner ?? null,
          options?.seatMachine ?? null,
          options?.terminalAddress ?? null,
          Date.now(),
          missionSlug,
          sliceId,
        );
      this.recordEvent(missionSlug, "slice.claimed", { seatRunner: options?.seatRunner }, sliceId);
      this.db.exec("COMMIT");
      this.writeSnapshot(missionSlug);
      const updated = this.getSlice(missionSlug, sliceId);
      if (!updated) return { ok: false, reason: "Failed to reload claimed slice" };
      return { ok: true, slice: updated };
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  setSliceWorktree(
    missionSlug: string,
    sliceId: string,
    worktreePath: string | null,
    branchName: string | null,
  ): void {
    this.db
      .prepare(
        "UPDATE slices SET worktree_path = ?, branch_name = ?, updated_at = ? WHERE mission_slug = ? AND id = ?",
      )
      .run(worktreePath, branchName, Date.now(), missionSlug, sliceId);
    this.writeSnapshot(missionSlug);
  }

  markSliceCompleted(
    missionSlug: string,
    sliceId: string,
    options?: { headSha?: string; terminalAddress?: string },
  ): SliceRecord {
    const slice = this.getSlice(missionSlug, sliceId);
    if (!slice) throw new Error(`Unknown slice: ${sliceId}`);
    this.db
      .prepare(
        `UPDATE slices
         SET status = 'completed',
             head_sha = COALESCE(?, head_sha),
             terminal_address = COALESCE(?, terminal_address),
             updated_at = ?
         WHERE mission_slug = ? AND id = ?`,
      )
      .run(options?.headSha ?? null, options?.terminalAddress ?? null, Date.now(), missionSlug, sliceId);
    this.recordEvent(missionSlug, "slice.completed", { headSha: options?.headSha }, sliceId);
    this.writeSnapshot(missionSlug);
    const updated = this.getSlice(missionSlug, sliceId);
    if (!updated) throw new Error(`Failed to reload slice ${sliceId}`);
    return updated;
  }

  recordVerifyReceipt(missionSlug: string, sliceId: string, receipt: VerifyReceipt): SliceRecord {
    this.db
      .prepare(
        "UPDATE slices SET head_sha = ?, verify_receipt = ?, updated_at = ? WHERE mission_slug = ? AND id = ?",
      )
      .run(receipt.headSha, JSON.stringify(receipt), Date.now(), missionSlug, sliceId);
    this.recordEvent(
      missionSlug,
      "slice.verified",
      { headSha: receipt.headSha, passed: receipt.passed, risk: receipt.risk },
      sliceId,
    );
    this.writeSnapshot(missionSlug);
    const updated = this.getSlice(missionSlug, sliceId);
    if (!updated) throw new Error(`Failed to reload slice ${sliceId}`);
    return updated;
  }

  /** Appends a review. Each lens counts once it passes on the slice's current patch-id. */
  recordReview(missionSlug: string, sliceId: string, verdict: ReviewVerdict): SliceRecord {
    if (!(LENSES as readonly string[]).includes(verdict.lens)) {
      throw new TypeError(`Unknown review lens: ${String(verdict.lens)}`);
    }
    const slice = this.getSlice(missionSlug, sliceId);
    if (!slice) throw new Error(`Unknown slice: ${sliceId}`);
    this.db
      .prepare("UPDATE slices SET reviews = ?, updated_at = ? WHERE mission_slug = ? AND id = ?")
      .run(JSON.stringify([...slice.reviews, verdict]), Date.now(), missionSlug, sliceId);
    this.recordEvent(missionSlug, "slice.review", verdict, sliceId);
    this.writeSnapshot(missionSlug);
    const updated = this.getSlice(missionSlug, sliceId);
    if (!updated) throw new Error(`Failed to reload slice ${sliceId}`);
    return updated;
  }

  releaseSlice(
    missionSlug: string,
    sliceId: string,
    reason: string,
    nextStatus: SliceStatus,
  ): { ok: true; slice: SliceRecord } | { ok: false; reason: string } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const slice = this.getSlice(missionSlug, sliceId);
      if (!slice) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: `Unknown slice: ${sliceId}` };
      }
      this.db
        .prepare(
          "UPDATE slices SET status = ?, last_error = ?, updated_at = ? WHERE mission_slug = ? AND id = ?",
        )
        .run(nextStatus, reason, Date.now(), missionSlug, sliceId);
      this.recordEvent(missionSlug, "slice.released", { reason, nextStatus }, sliceId);
      this.db.exec("COMMIT");
      this.writeSnapshot(missionSlug);
      const updated = this.getSlice(missionSlug, sliceId);
      if (!updated) return { ok: false, reason: "Failed to reload slice" };
      return { ok: true, slice: updated };
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  markSliceIntegrated(missionSlug: string, sliceId: string, mergeSha: string): SliceRecord {
    this.db
      .prepare(
        "UPDATE slices SET status = 'integrated', head_sha = ?, last_error = NULL, updated_at = ? WHERE mission_slug = ? AND id = ?",
      )
      .run(mergeSha, Date.now(), missionSlug, sliceId);
    this.recordEvent(missionSlug, "slice.integrated", { mergeSha }, sliceId);
    this.writeSnapshot(missionSlug);
    const updated = this.getSlice(missionSlug, sliceId);
    if (!updated) throw new Error(`Failed to reload slice ${sliceId}`);
    return updated;
  }

  /** Records a started builder or reviewer. It stays unsettled until `settleWorker`. */
  addWorker(input: AddWorkerInput): WorkerRecord {
    if (!ROLES.includes(input.role)) throw new TypeError(`Unknown worker role: ${String(input.role)}`);
    if (!this.getSlice(input.missionSlug, input.sliceId)) {
      throw new Error(`Unknown slice: ${input.missionSlug}/${input.sliceId}`);
    }
    this.db
      .prepare(
        `INSERT INTO workers (
          id, mission_slug, slice_id, role, terminal, report_path, patch_id, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.missionSlug,
        input.sliceId,
        input.role,
        input.terminal,
        input.reportPath,
        input.patchId ?? null,
        wholeNumber("worker.startedAt", input.startedAt),
      );
    this.recordEvent(
      input.missionSlug,
      "worker.started",
      { id: input.id, role: input.role, terminal: input.terminal, patchId: input.patchId ?? null },
      input.sliceId,
    );
    const worker = this.getWorker(input.id);
    if (!worker) throw new Error(`Failed to load worker ${input.id}`);
    return worker;
  }

  getWorker(id: string): WorkerRecord | null {
    const row = this.db.prepare("SELECT * FROM workers WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToWorker(row) : null;
  }

  /** Workers of a mission that have not settled, oldest first. */
  listUnsettledWorkers(missionSlug: string): WorkerRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM workers WHERE mission_slug = ? AND ended_at IS NULL ORDER BY started_at ASC, rowid ASC",
      )
      .all(missionSlug) as Record<string, unknown>[];
    return rows.map((r) => rowToWorker(r));
  }

  /** Settles a worker once. Settling an unknown or settled worker throws. */
  settleWorker(id: string, settlement: WorkerSettlement): WorkerRecord {
    if (!OUTCOMES.includes(settlement.outcome)) {
      throw new TypeError(`Unknown worker outcome: ${String(settlement.outcome)}`);
    }
    if (!VERDICTS.includes(settlement.verdict)) {
      throw new TypeError(`Unknown worker verdict: ${String(settlement.verdict)}`);
    }
    const res = this.db
      .prepare(
        "UPDATE workers SET ended_at = ?, outcome = ?, verdict = ?, summary = ? WHERE id = ? AND ended_at IS NULL",
      )
      .run(
        wholeNumber("worker.endedAt", settlement.endedAt),
        settlement.outcome,
        settlement.verdict,
        settlement.summary,
        id,
      );
    const worker = this.getWorker(id);
    if (!worker) throw new Error(`Unknown worker: ${id}`);
    if (res.changes === 0) throw new Error(`Worker ${id} already settled`);
    this.recordEvent(worker.missionSlug, "worker.settled", { id, ...settlement }, worker.sliceId);
    return worker;
  }

  upsertDecision(card: DecisionCard): void {
    this.db
      .prepare(
        `INSERT INTO decisions (
          id, mission_slug, slice_id, title, summary, changes_summary, checks_summary,
          proof_paths, terminal_address, fabric_decision_id, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          summary = excluded.summary,
          changes_summary = excluded.changes_summary,
          checks_summary = excluded.checks_summary,
          proof_paths = excluded.proof_paths,
          terminal_address = excluded.terminal_address,
          fabric_decision_id = excluded.fabric_decision_id,
          status = excluded.status,
          updated_at = excluded.updated_at`,
      )
      .run(
        card.id,
        card.missionSlug,
        card.sliceId,
        card.title,
        card.summary,
        card.changesSummary,
        card.checksSummary,
        JSON.stringify(card.proofPaths),
        card.terminalAddress,
        card.fabricDecisionId,
        card.status,
        card.createdAt,
        card.updatedAt,
      );
    this.recordEvent(
      card.missionSlug,
      "decision.upserted",
      { id: card.id, status: card.status },
      card.sliceId,
    );
    this.writeSnapshot(card.missionSlug);
  }

  listDecisions(missionSlug: string): DecisionCard[] {
    const rows = this.db
      .prepare("SELECT * FROM decisions WHERE mission_slug = ? ORDER BY updated_at DESC")
      .all(missionSlug) as Record<string, unknown>[];
    return rows.map((r) => rowToDecision(r));
  }
}
