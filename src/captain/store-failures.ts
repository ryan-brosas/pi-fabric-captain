import type { DatabaseSync } from "node:sqlite";
import { secondsRun } from "./caps.js";
import { frozenReason } from "./frozen.js";
import type { FailureCause, JudgeAnswer } from "./kernel.js";
import { partScopeRefusal } from "./scope.js";
import { checkSliceId, rowToSlice } from "./store-schema.js";
import type { EscalationTrigger, SliceBlock, SliceRecord, SliceStatus, Spend } from "./types.js";

/** An escalated slice waiting for a human: what 4.2b's card phase opens an Accept Card for. */
export interface Escalation {
  sliceId: string;
  trigger: EscalationTrigger;
  reason: string;
  cause: FailureCause | null;
  judge: JudgeAnswer | null;
  /** The slice's status: `blocked`, or `reverted` after a failed post-merge check. */
  status: "blocked" | "reverted";
  at: number;
}

export type EscalationInput = Omit<Escalation, "sliceId" | "at">;

/** One part of a split slice, as the judge proposed it. Empty `scopeGlobs` inherit the parent's; others must sit inside them. */
export interface SplitPart {
  title: string;
  description: string;
  scopeGlobs: string[];
}

/** One judge run. Its whole seconds and its tokens are charged to the mission's spend when it is recorded. */
export interface JudgeRunRecord {
  id: string;
  missionSlug: string;
  sliceId: string;
  startedAt: number;
  endedAt: number;
  answer: JudgeAnswer;
  tokens: number;
  error: string | null;
}

export type FailureWrite<T> = { ok: true; value: T } | { ok: false; reason: string };

type RecordEvent = (missionSlug: string, kind: string, payload: unknown, sliceId: string) => void;
type WholeNumber = (what: string, n: unknown) => number;

/** What `FailureTable` needs from `CaptainStore`: charge a judge run, open a blocked slice's card. */
export interface FailureStore {
  transaction<T>(fn: () => T): T;
  addSpend(missionSlug: string, spend: Partial<Spend>): unknown;
  openSliceCard(missionSlug: string, sliceId: string, block: SliceBlock, at: number): unknown;
}

const ACTIVE: readonly SliceStatus[] = ["in_progress", "completed"];
const ANSWERS: readonly string[] = ["retry", "split", "escalate", "malformed"];

/** Where a failed slice goes: back to pending, into parts, or blocked for a human. Call these in a `CaptainStore` transaction. */
export class FailureTable {
  constructor(
    private readonly db: DatabaseSync,
    private readonly recordEvent: RecordEvent,
    private readonly wholeNumber: WholeNumber,
    private readonly store: FailureStore,
  ) {}

  private slice(slug: string, id: string): SliceRecord | null {
    const row = this.db.prepare("SELECT * FROM slices WHERE mission_slug = ? AND id = ?").get(slug, id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToSlice(row) : null;
  }

  private active(slug: string, id: string): SliceRecord | string {
    const slice = this.slice(slug, id);
    if (!slice) return `Unknown slice: ${id}`;
    if (!ACTIVE.includes(slice.status)) return `Slice ${id} is ${slice.status}, not in progress or completed`;
    return slice;
  }

  /** Sends an active slice back to pending with one more retry. Its verify receipt goes; reviews stay bound to their patch-id. */
  retry(slug: string, id: string, reason: string, at: number): FailureWrite<SliceRecord> {
    const slice = this.active(slug, id);
    if (typeof slice === "string") return { ok: false, reason: slice };
    this.db
      .prepare(
        `UPDATE slices SET status = 'pending', retry_count = retry_count + 1, verify_receipt = NULL,
         last_error = ?, updated_at = ? WHERE mission_slug = ? AND id = ?`,
      )
      .run(reason, at, slug, id);
    this.recordEvent(slug, "slice.retried", { reason, retries: slice.retryCount + 1 }, id);
    return { ok: true, value: this.slice(slug, id) as SliceRecord };
  }

  /**
   * Splits an active slice into parts `<id>.1`, `<id>.2`, ...: each depends on what the parent depended
   * on, and every slice that depended on the parent now depends on all parts. The parent ends `split`.
   */
  split(
    slug: string,
    id: string,
    parts: readonly SplitPart[],
    reason: string,
    at: number,
  ): FailureWrite<string[]> {
    const parent = this.active(slug, id);
    if (typeof parent === "string") return { ok: false, reason: parent };
    if (parts.length < 2) return { ok: false, reason: "A split needs at least two parts" };
    for (const part of parts) {
      const refused = partScopeRefusal(parent.scopeGlobs, part.scopeGlobs);
      if (refused) return { ok: false, reason: refused };
    }
    const ids = parts.map((_, i) => `${id}.${i + 1}`);
    for (const child of ids) {
      checkSliceId(child);
      if (this.slice(slug, child)) return { ok: false, reason: `Slice ${child} already exists` };
    }
    const insert = this.db.prepare(
      `INSERT INTO slices (
        mission_slug, id, title, description, status, kind, seat_runner, seat_machine,
        scope_globs, depends_on, parent_slice_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    parts.forEach((part, i) => {
      const scope = part.scopeGlobs.length > 0 ? part.scopeGlobs : parent.scopeGlobs;
      insert.run(
        slug,
        ids[i] as string,
        part.title,
        part.description,
        parent.kind,
        parent.seatRunner,
        parent.seatMachine,
        JSON.stringify(scope),
        JSON.stringify(parent.dependsOn),
        id,
        at + i,
        at,
      );
      this.recordEvent(slug, "slice.added", { id: ids[i], title: part.title, parent: id }, ids[i] as string);
    });
    const rows = this.db.prepare("SELECT * FROM slices WHERE mission_slug = ?").all(slug) as Record<
      string,
      unknown
    >[];
    for (const dependent of rows.map((r) => rowToSlice(r))) {
      if (!dependent.dependsOn.includes(id)) continue;
      const deps = dependent.dependsOn.flatMap((d) => (d === id ? ids : [d]));
      this.db
        .prepare("UPDATE slices SET depends_on = ?, updated_at = ? WHERE mission_slug = ? AND id = ?")
        .run(JSON.stringify(deps), at, slug, dependent.id);
    }
    this.db
      .prepare(
        "UPDATE slices SET status = 'split', last_error = ?, updated_at = ? WHERE mission_slug = ? AND id = ?",
      )
      .run(reason, at, slug, id);
    this.recordEvent(slug, "slice.split", { reason, parts: ids }, id);
    return { ok: true, value: ids };
  }

  /**
   * Blocks a slice (or leaves a reverted one reverted), records why, and opens its Accept Card in the same
   * transaction, so no crash leaves a blocked slice without one. A merged slice stays merged.
   */
  escalate(slug: string, id: string, e: EscalationInput, at: number): FailureWrite<SliceRecord> {
    return this.store.transaction(() => this.escalateIn(slug, id, e, at));
  }

  /** `escalate`'s body, in its transaction: a dropped slice or an ended mission's slice is refused. */
  private escalateIn(slug: string, id: string, e: EscalationInput, at: number): FailureWrite<SliceRecord> {
    const slice = this.slice(slug, id);
    if (!slice) return { ok: false, reason: `Unknown slice: ${id}` };
    if (slice.status === "integrated") return { ok: false, reason: `Slice ${id} is already integrated` };
    const frozen = frozenReason(this.db, slug, id);
    if (frozen) return { ok: false, reason: frozen };
    this.store.transaction(() => {
      this.db
        .prepare(
          "UPDATE slices SET status = ?, last_error = ?, updated_at = ? WHERE mission_slug = ? AND id = ?",
        )
        .run(e.status, e.reason, at, slug, id);
      this.recordEvent(slug, "slice.escalated", { ...e, at }, id);
      this.store.openSliceCard(slug, id, { trigger: e.trigger, reason: e.reason }, at);
    });
    return { ok: true, value: this.slice(slug, id) as SliceRecord };
  }

  /**
   * Applies a card's answer to a blocked or reverted slice: `retry` sends it back to pending with its retry
   * count and rebuild count reset, so the normal retry rules apply again; `drop` drops it; `approve` sends
   * a law-edit slice back to completed, where the merge gate reads the approval. Returns what it did.
   */
  answerSlice(
    slug: string,
    id: string,
    option: "retry" | "drop" | "approve",
    note: string,
    at: number,
  ): string {
    const slice = this.slice(slug, id);
    if (!slice) return `slice ${id} is gone; nothing applied`;
    if (slice.status !== "blocked" && slice.status !== "reverted")
      return `slice ${id} is ${slice.status}, not blocked; nothing applied`;
    if (option === "retry") {
      this.db
        .prepare(
          `UPDATE slices SET status = 'pending', retry_count = 0, verify_receipt = NULL, last_error = ?,
           updated_at = ? WHERE mission_slug = ? AND id = ?`,
        )
        .run(note, at, slug, id);
      this.db
        .prepare(
          "UPDATE rebases SET rebuilds = 0, conflict_onto = NULL, updated_at = ? WHERE mission_slug = ? AND slice_id = ?",
        )
        .run(at, slug, id);
      this.recordEvent(slug, "slice.retried", { reason: note, retries: 0, fromCard: true }, id);
      return `slice ${id} back to pending, retries reset`;
    }
    if (option === "approve" && slice.status !== "blocked")
      return `slice ${id} is ${slice.status}; nothing approved`;
    const next = option === "drop" ? "dropped" : "completed";
    this.db
      .prepare(
        "UPDATE slices SET status = ?, last_error = ?, updated_at = ? WHERE mission_slug = ? AND id = ?",
      )
      .run(next, option === "drop" ? note : null, at, slug, id);
    this.recordEvent(slug, option === "drop" ? "slice.dropped" : "slice.law_edit_approved", { note }, id);
    return `slice ${id} ${next}`;
  }

  /** The latest escalation of each slice that is still blocked or reverted. */
  escalations(slug: string): Escalation[] {
    const rows = this.db
      .prepare(
        `SELECT e.slice_id, e.payload FROM events e
         JOIN slices s ON s.mission_slug = e.mission_slug AND s.id = e.slice_id
         WHERE e.mission_slug = ? AND e.kind = 'slice.escalated' AND s.status IN ('blocked', 'reverted')
           AND e.seq = (SELECT max(seq) FROM events WHERE mission_slug = e.mission_slug
                        AND slice_id = e.slice_id AND kind = 'slice.escalated')
         ORDER BY e.seq ASC`,
      )
      .all(slug) as { slice_id: string; payload: string }[];
    return rows.map((r) => ({
      sliceId: r.slice_id,
      ...(JSON.parse(r.payload) as Omit<Escalation, "sliceId">),
    }));
  }

  /**
   * Records a judge run and charges it to the mission's spend in one transaction: whole seconds from
   * `startedAt` to `endedAt`, rounded down like `secondsRun`, and its tokens. The run id is the primary
   * key, so a run is charged once; a crash before the commit leaves neither the run nor its charge.
   * A judge cut off by that crash spent for nothing that is ever charged: at most one judge per crash.
   */
  recordJudgeRun(run: JudgeRunRecord): JudgeRunRecord {
    if (!ANSWERS.includes(run.answer)) throw new TypeError(`Unknown judge answer: ${String(run.answer)}`);
    return this.store.transaction(() => {
      this.insertJudgeRun(run);
      const workerSeconds = secondsRun(run, run.endedAt);
      if (workerSeconds > 0 || run.tokens > 0) {
        this.store.addSpend(run.missionSlug, { workerSeconds, tokens: run.tokens });
      }
      return run;
    });
  }

  private insertJudgeRun(run: JudgeRunRecord): void {
    this.db
      .prepare(
        `INSERT INTO judge_runs (id, mission_slug, slice_id, started_at, ended_at, answer, tokens, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.missionSlug,
        run.sliceId,
        this.wholeNumber("judge.startedAt", run.startedAt),
        this.wholeNumber("judge.endedAt", run.endedAt),
        run.answer,
        this.wholeNumber("judge.tokens", run.tokens),
        run.error,
      );
    this.recordEvent(
      run.missionSlug,
      "judge.ran",
      { id: run.id, answer: run.answer, tokens: run.tokens },
      run.sliceId,
    );
  }

  judgeRuns(slug: string): JudgeRunRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM judge_runs WHERE mission_slug = ? ORDER BY started_at ASC, rowid ASC")
      .all(slug) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      missionSlug: String(r.mission_slug),
      sliceId: String(r.slice_id),
      startedAt: Number(r.started_at),
      endedAt: Number(r.ended_at),
      answer: String(r.answer) as JudgeAnswer,
      tokens: Number(r.tokens),
      error: typeof r.error === "string" ? r.error : null,
    }));
  }
}
