import type { DatabaseSync } from "node:sqlite";
import { LENSES } from "./kernel.js";
import { rowToWorker } from "./store-schema.js";
import type { Role, WorkerOutcome, WorkerRecord, WorkerVerdict } from "./types.js";

export interface AddWorkerInput {
  id: string;
  missionSlug: string;
  sliceId: string;
  role: Role;
  /** Leave null to record the worker before its host starts it. */
  terminal?: string | null;
  reportPath: string;
  /** SHA-256 (hex) of the worker's report token. */
  tokenHash?: string | null;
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

type RecordEvent = (missionSlug: string, kind: string, payload: unknown, sliceId: string) => void;
type WholeNumber = (what: string, n: unknown) => number;

/** The `workers` table. `CaptainStore` wraps each write in a transaction. */
export class WorkerTable {
  constructor(
    private readonly db: DatabaseSync,
    private readonly recordEvent: RecordEvent,
    private readonly wholeNumber: WholeNumber,
  ) {}

  add(input: AddWorkerInput): WorkerRecord {
    if (!ROLES.includes(input.role)) throw new TypeError(`Unknown worker role: ${String(input.role)}`);
    this.db
      .prepare(
        `INSERT INTO workers (
          id, mission_slug, slice_id, role, terminal, report_path, token_hash, patch_id, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.missionSlug,
        input.sliceId,
        input.role,
        input.terminal ?? null,
        input.reportPath,
        input.tokenHash ?? null,
        input.patchId ?? null,
        this.wholeNumber("worker.startedAt", input.startedAt),
      );
    this.recordEvent(
      input.missionSlug,
      "worker.started",
      { id: input.id, role: input.role, terminal: input.terminal ?? null, patchId: input.patchId ?? null },
      input.sliceId,
    );
    return this.load(input.id);
  }

  get(id: string): WorkerRecord | null {
    const row = this.db.prepare("SELECT * FROM workers WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToWorker(row) : null;
  }

  /** `unsettled`: not settled yet. `unapplied`: settled, but no step has acted on the result. Oldest first. */
  list(missionSlug: string, which: "unsettled" | "unapplied"): WorkerRecord[] {
    const where = which === "unsettled" ? "ended_at IS NULL" : "ended_at IS NOT NULL AND applied_at IS NULL";
    const rows = this.db
      .prepare(`SELECT * FROM workers WHERE mission_slug = ? AND ${where} ORDER BY started_at ASC, rowid ASC`)
      .all(missionSlug) as Record<string, unknown>[];
    return rows.map((r) => rowToWorker(r));
  }

  setTerminal(id: string, terminal: string): WorkerRecord {
    const res = this.db
      .prepare("UPDATE workers SET terminal = ? WHERE id = ? AND terminal IS NULL")
      .run(terminal, id);
    const worker = this.load(id);
    if (res.changes === 0) throw new Error(`Worker ${id} already has terminal ${worker.terminal}`);
    this.recordEvent(worker.missionSlug, "worker.terminal", { id, terminal }, worker.sliceId);
    return worker;
  }

  settle(id: string, settlement: WorkerSettlement): WorkerRecord {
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
        this.wholeNumber("worker.endedAt", settlement.endedAt),
        settlement.outcome,
        settlement.verdict,
        settlement.summary,
        id,
      );
    const worker = this.load(id);
    if (res.changes === 0) throw new Error(`Worker ${id} already settled`);
    this.recordEvent(worker.missionSlug, "worker.settled", { id, ...settlement }, worker.sliceId);
    return worker;
  }

  markApplied(id: string, at: number): WorkerRecord {
    const res = this.db
      .prepare(
        "UPDATE workers SET applied_at = ? WHERE id = ? AND ended_at IS NOT NULL AND applied_at IS NULL",
      )
      .run(this.wholeNumber("worker.appliedAt", at), id);
    const worker = this.load(id);
    if (res.changes === 0) {
      throw new Error(
        worker.endedAt === null ? `Worker ${id} has not settled` : `Worker ${id} was already applied`,
      );
    }
    this.recordEvent(worker.missionSlug, "worker.applied", { id, at }, worker.sliceId);
    return worker;
  }

  private load(id: string): WorkerRecord {
    const worker = this.get(id);
    if (!worker) throw new Error(`Unknown worker: ${id}`);
    return worker;
  }
}
