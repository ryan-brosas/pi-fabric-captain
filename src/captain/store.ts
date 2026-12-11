import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SPAWN_FENCE_FILE } from "../herdr/spawn-fence.js";
import { resolveCaps, startRefusal, wholeNumber } from "./caps.js";
import { frozenReason, refuseFrozen } from "./frozen.js";
import { LENSES } from "./kernel.js";
import { doneSliceIds, findScopeConflicts } from "./scope.js";
import { CardTable, type NoteInput } from "./store-cards.js";
import { FailureTable } from "./store-failures.js";
import { type MergeHeads, MergeTable } from "./store-merges.js";
import { MeterTable } from "./store-meter.js";
import { type RebaseEnd, RebaseTable } from "./store-rebases.js";
import {
  checkBaseBranch,
  checkSliceId,
  openCaptainDb,
  rowToMission,
  rowToSlice,
  rowToWorker,
  sanitizeSlug,
  writeCapyDrive,
  writeMissionSnapshot,
} from "./store-schema.js";
import { type AddWorkerInput, type WorkerSettlement, WorkerTable } from "./store-workers.js";
import type {
  Caps,
  DecisionCard,
  MissionRecord,
  MissionSnapshot,
  RebaseRecord,
  ReviewVerdict,
  SliceKind,
  SliceRecord,
  SliceStatus,
  Spend,
  VerifyReceipt,
  WorkerRecord,
} from "./types.js";

export type { Charged, MissionPause, PauseCause } from "./store-meter.js";
export type { RebaseEnd } from "./store-rebases.js";
export type { AddWorkerInput, WorkerSettlement } from "./store-workers.js";

export interface InitMissionInput {
  slug: string;
  goal: string;
  baseBranch?: string;
  caps?: Partial<Caps>;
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

const FENCE_REASON =
  "Captain mission folder: only the Captain service (pi-fabric-captain@<repo>.service) starts workers here.\n";

export class CaptainStore {
  readonly repoRoot: string;
  readonly captainsRoot: string;
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly workers: WorkerTable;
  /** Retry, split, escalate and judge runs. Wrap writes in `transaction`, then `writeSnapshot`. */
  readonly failures: FailureTable;
  readonly meter: MeterTable; // worker metering and cap pauses (4.3)
  private readonly rebases: RebaseTable;
  /** Accept Cards (ADR 0007). Wrap writes in `transaction`, then `writeSnapshot`. */
  readonly cards: CardTable;
  readonly merges: MergeTable; // merges started and not yet recorded

  constructor(repoRoot: string, dbFileName = "captain.sqlite") {
    this.repoRoot = path.resolve(repoRoot);
    this.captainsRoot = path.join(this.repoRoot, ".pi", "captains");
    fs.mkdirSync(this.captainsRoot, { recursive: true });
    const fence = path.join(this.captainsRoot, SPAWN_FENCE_FILE);
    if (!fs.existsSync(fence)) fs.writeFileSync(fence, FENCE_REASON);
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
    this.workers = new WorkerTable(
      this.db,
      (slug, kind, payload, sliceId) => this.recordEvent(slug, kind, payload, sliceId),
      wholeNumber,
    );
    this.cards = new CardTable(this.db, this.recordEvent.bind(this));
    this.merges = new MergeTable(this.db, this.recordEvent.bind(this), (fn) => this.transaction(fn));
    this.failures = new FailureTable(this.db, this.recordEvent.bind(this), wholeNumber, {
      transaction: (fn) => this.transaction(fn),
      addSpend: (slug, spend) => this.addSpend(slug, spend),
      openSliceCard: (slug, id, block, at) => this.cards.openForSlice(slug, id, block, at),
    });
    this.meter = new MeterTable(this.db, {
      recordEvent: (slug, kind, payload, sliceId) => this.recordEvent(slug, kind, payload, sliceId),
      wholeNumber,
      transaction: (fn) => this.transaction(fn),
      addSpend: (slug, spend) => this.addSpend(slug, spend),
      writeSnapshot: (slug) => this.writeSnapshot(slug),
      toWorker: rowToWorker,
      openPauseCard: (slug, reason, at) => this.cards.openForPause(slug, reason, at),
      cancelPauseCard: (slug, why, at) => {
        const open = this.cards.forPause(slug);
        if (open?.status === "open") this.cards.cancel(slug, open.id, why, at);
      },
      cancelOpenCards: (slug, why, at) => this.cards.cancelAll(slug, why, at),
    });
    this.rebases = new RebaseTable(this.db, (slug, kind, payload, sliceId) =>
      this.recordEvent(slug, kind, payload, sliceId),
    );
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
    const baseBranch = checkBaseBranch(input.baseBranch ?? "main");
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
    checkSliceId(input.id);
    const mission = this.getMission(input.missionSlug);
    if (!mission) throw new Error(`Unknown mission: ${input.missionSlug}`);
    // An ended mission's slices never change (laws/slice.laws.ts), so it takes no new slice either.
    if (mission.status === "completed" || mission.status === "aborted")
      throw new Error(`Mission ${input.missionSlug} is ${mission.status}; it takes no new slices`);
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
    const doneIds = doneSliceIds(all);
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
      // Read in this transaction: a pause from Pi that lands after the step's snapshot still stops the claim.
      if (mission.status !== "active") {
        this.db.exec("ROLLBACK");
        return {
          ok: false,
          reason: `Mission ${missionSlug} is ${mission.status}, not active: no slice is claimed`,
        };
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
      const doneIds = doneSliceIds(all);
      const missingDeps = slice.dependsOn.filter((d) => !doneIds.has(d));
      if (missingDeps.length > 0) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: `Unmet dependencies: ${missingDeps.join(", ")}` };
      }

      const leased = this.scopeRefusal(slice, all);
      if (leased) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: leased };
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
    this.transaction(() => {
      refuseFrozen(this.db, missionSlug, sliceId);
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
    });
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
    const refused = this.transaction(() => {
      const current = this.getSlice(missionSlug, sliceId);
      if (!current) return `Unknown slice: ${sliceId}`;
      const frozen = frozenReason(this.db, missionSlug, sliceId);
      if (frozen) return frozen;
      // A stale step (two runs at once) must not undo a merge; only the refinery's revert leaves integrated.
      if (current.status === "integrated" && nextStatus !== "reverted")
        return `Slice ${sliceId} is already integrated`;
      this.db
        .prepare(
          "UPDATE slices SET status = ?, last_error = ?, updated_at = ? WHERE mission_slug = ? AND id = ?",
        )
        .run(nextStatus, reason, Date.now(), missionSlug, sliceId);
      this.recordEvent(missionSlug, "slice.released", { reason, nextStatus }, sliceId);
      this.merges.clear(missionSlug, sliceId);
      // A blocked slice always has an open card: opened in the same transaction, so no crash separates them.
      if (nextStatus === "blocked" || nextStatus === "reverted") {
        this.cards.openForSlice(missionSlug, sliceId, { trigger: "unknown", reason }, Date.now());
      }
      return null;
    });
    if (refused) return { ok: false, reason: refused };
    this.writeSnapshot(missionSlug);
    const updated = this.getSlice(missionSlug, sliceId);
    if (!updated) return { ok: false, reason: "Failed to reload slice" };
    return { ok: true, slice: updated };
  }

  markSliceIntegrated(slug: string, sliceId: string, mergeSha: string, heads: MergeHeads): SliceRecord {
    this.transaction(() => {
      refuseFrozen(this.db, slug, sliceId);
      this.merges.refuseLost(slug, sliceId, heads);
      this.db
        .prepare(
          "UPDATE slices SET status = 'integrated', head_sha = ?, last_error = NULL, updated_at = ? WHERE mission_slug = ? AND id = ?",
        )
        .run(mergeSha, Date.now(), slug, sliceId);
      this.recordEvent(slug, "slice.integrated", { mergeSha }, sliceId);
      this.merges.clear(slug, sliceId);
    });
    this.writeSnapshot(slug);
    const updated = this.getSlice(slug, sliceId);
    if (!updated) throw new Error(`Failed to reload slice ${sliceId}`);
    return updated;
  }

  /** Runs `fn` in one transaction, or inside the caller's transaction when one is open. */
  transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * Runs `fn` inside a SAVEPOINT of the open transaction: a throw undoes only `fn`'s writes and is rethrown,
   * so the caller can still record why in the same transaction. Needs an open transaction.
   */
  savepoint<T>(fn: () => T): T {
    if (!this.db.isTransaction) throw new Error("savepoint needs an open transaction");
    this.db.exec("SAVEPOINT captain_sp");
    try {
      const out = fn();
      this.db.exec("RELEASE captain_sp");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK TO captain_sp");
      this.db.exec("RELEASE captain_sp");
      throw err;
    }
  }

  /** Counts one more step of a mission and returns its number. */
  nextStep(slug: string): number {
    const row = this.db
      .prepare("UPDATE missions SET steps = steps + 1 WHERE slug = ? RETURNING steps")
      .get(slug) as { steps: number } | undefined;
    if (!row) throw new Error(`Unknown mission: ${slug}`);
    return Number(row.steps);
  }

  /** Records a builder or reviewer, before its host starts it. It stays unsettled until `settleWorker`. */
  addWorker(input: AddWorkerInput): WorkerRecord {
    if (!this.getSlice(input.missionSlug, input.sliceId)) {
      throw new Error(`Unknown slice: ${input.missionSlug}/${input.sliceId}`);
    }
    return this.transaction(() => this.workers.add(input));
  }

  getWorker(id: string): WorkerRecord | null {
    return this.workers.get(id);
  }

  /** Workers of a mission that have not settled, oldest first. */
  listUnsettledWorkers(missionSlug: string): WorkerRecord[] {
    return this.workers.list(missionSlug, "unsettled");
  }

  /** Settled workers of a mission whose result no step has acted on yet, oldest first. */
  listUnappliedWorkers(missionSlug: string): WorkerRecord[] {
    return this.workers.list(missionSlug, "unapplied");
  }

  /** Records the terminal a host started a worker in. A worker gets one terminal. */
  setWorkerTerminal(id: string, terminal: string): WorkerRecord {
    return this.transaction(() => this.workers.setTerminal(id, terminal));
  }

  /** Settles a worker once. Settling an unknown or settled worker throws. */
  settleWorker(id: string, settlement: WorkerSettlement): WorkerRecord {
    return this.transaction(() => this.workers.settle(id, settlement));
  }

  /** Marks a settled worker's result as acted on. Call it in the transaction that acts on it. */
  markWorkerApplied(id: string, at: number): WorkerRecord {
    return this.transaction(() => this.workers.markApplied(id, at));
  }

  getRebase(missionSlug: string, sliceId: string): RebaseRecord | null {
    return this.rebases.get(missionSlug, sliceId);
  }

  listRebases(missionSlug: string): RebaseRecord[] {
    return this.rebases.list(missionSlug);
  }

  /** Marks a slice rebase as started, before git runs. */
  beginRebase(missionSlug: string, sliceId: string): RebaseRecord {
    return this.transaction(() => this.rebases.begin(missionSlug, sliceId, Date.now()));
  }

  /** Clears the rebase mark; a clean rebase also drops the verify receipt, in the same transaction. */
  endRebase(missionSlug: string, sliceId: string, end: RebaseEnd): RebaseRecord {
    const r = this.transaction(() => this.rebases.end(missionSlug, sliceId, end, Date.now()));
    this.writeSnapshot(missionSlug);
    return r;
  }

  /** Why a slice can't take its scope lease: another in-progress slice holds an overlapping scope. */
  private scopeRefusal(slice: SliceRecord, all: SliceRecord[]): string | null {
    const active = all.filter((s) => s.status === "in_progress" && s.id !== slice.id);
    const conflicts = findScopeConflicts(slice.scopeGlobs, active);
    if (conflicts.length === 0) return null;
    return `Scope lease conflict with ${conflicts.map((c) => `${c.sliceId}(${c.overlap})`).join(", ")}`;
  }

  /**
   * Sends a completed slice back to a builder to resolve a conflicted rebase, and counts it. Takes the
   * scope lease like a claim: while another in-progress slice holds an overlapping scope, it refuses and
   * the slice waits, completed, for a later step.
   */
  reopenForRebuild(
    missionSlug: string,
    sliceId: string,
    reason: string,
  ): { ok: true } | { ok: false; reason: string } {
    const refused = this.transaction(() => {
      const slice = this.getSlice(missionSlug, sliceId);
      const leased = slice ? this.scopeRefusal(slice, this.listSlices(missionSlug)) : null;
      return leased ?? this.rebases.rebuild(missionSlug, sliceId, reason, Date.now());
    });
    if (refused) return { ok: false, reason: refused };
    this.writeSnapshot(missionSlug);
    return { ok: true };
  }

  /** Opens or updates a `note` card from Pi (`captain.decision_record`); see `CardTable.note`. */
  recordNote(note: NoteInput, cancel = false): DecisionCard {
    const card = this.transaction(() => this.cards.note(note, cancel, Date.now()));
    this.writeSnapshot(note.missionSlug);
    return card;
  }

  listDecisions(missionSlug: string): DecisionCard[] {
    return this.cards.list(missionSlug);
  }
}
