import type { DatabaseSync } from "node:sqlite";
import { formatSpend } from "./caps.js";
import { rowToDecision, rowToMission, rowToSlice } from "./store-schema.js";
import type {
  CardAnswer,
  CardKind,
  CardOption,
  DecisionCard,
  EscalationTrigger,
  SliceBlock,
  SliceRecord,
} from "./types.js";

/** The options of each card kind (ADR 0007). */
export const CARD_OPTIONS: Record<CardKind, CardOption[]> = {
  slice: [
    { id: "retry", label: "Retry: back to pending, retry count reset" },
    { id: "drop", label: "Drop: the mission goes on without it" },
  ],
  "law-edit": [
    { id: "approve", label: "Approve this exact change to law files" },
    { id: "drop", label: "Drop: the mission goes on without it" },
  ],
  pause: [
    { id: "raise-caps", label: "Raise caps, then resume", takes: ["tokens", "minutes", "dollars"] },
    { id: "resume", label: "Resume without changing caps" },
    { id: "end", label: "End the mission early; its branches stay" },
  ],
  note: [{ id: "ack", label: "Acknowledge" }],
};

/** Why a slice blocked, in plain words, by what escalated it. */
const WHY: Record<EscalationTrigger | "unknown", string> = {
  failure: "It failed and the retry limit or the judge sent it to you",
  "worker-blocked": "Its builder stopped and asked for help",
  template: "A review it needs has no worker template installed",
  setup: "Captain could not set up or verify its worktree",
  merge: "Captain refused to merge it",
  revert: "Its post-merge check failed, so its merge was undone",
  rebase: "Its rebase onto the integration branch could not finish",
  "law-edit": "It edits law files (LAWS.bend, SPEC.bend or laws/*.laws.ts), which only you may approve",
  "dropped-dependency": "It depends on a slice you dropped",
  unknown: "It is blocked",
};

/** The id format of the service's own cards: `c1`, `c2`, ... Notes may never take one. */
export const SERVICE_CARD_ID = /^c\d+$/;

/** Missions whose cards are closed: no card opens and no answer is taken. */
const ENDED = new Set(["completed", "aborted"]);

/** What `captain.decision_record` gives for a note card. */
export type NoteInput = Pick<DecisionCard, "missionSlug" | "id" | "title" | "summary"> &
  Partial<
    Pick<
      DecisionCard,
      "sliceId" | "changesSummary" | "checksSummary" | "proofPaths" | "terminalAddress" | "fabricDecisionId"
    >
  >;

/** Who answers which card how; `values` are checked by the caller against the option. */
export type AnswerWrite = Omit<CardAnswer, "at">;

export type CardWrite = { ok: true; card: DecisionCard } | { ok: false; reason: string; card?: DecisionCard };

type RecordEvent = (missionSlug: string, kind: string, payload: unknown, sliceId?: string | null) => void;

const minutes = (seconds: number) => Math.floor(seconds / 60);

/** The `decisions` table: Accept Cards (ADR 0007), reached as `store.cards`. Call writes in a transaction. */
export class CardTable {
  constructor(
    private readonly db: DatabaseSync,
    private readonly recordEvent: RecordEvent,
  ) {}

  get(slug: string, id: string): DecisionCard | null {
    const row = this.db.prepare("SELECT * FROM decisions WHERE mission_slug = ? AND id = ?").get(slug, id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToDecision(row) : null;
  }

  /** Every card of a mission, newest first. */
  list(slug: string): DecisionCard[] {
    const rows = this.db
      .prepare("SELECT * FROM decisions WHERE mission_slug = ? ORDER BY created_at DESC, rowid DESC")
      .all(slug) as Record<string, unknown>[];
    return rows.map((r) => rowToDecision(r));
  }

  open(slug: string): DecisionCard[] {
    return this.list(slug).filter((c) => c.status === "open");
  }

  /** Answered cards the service has not applied yet, oldest answer first. */
  unapplied(slug: string): DecisionCard[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM decisions WHERE mission_slug = ? AND status = 'answered' AND applied_at IS NULL
         ORDER BY updated_at ASC, rowid ASC`,
      )
      .all(slug) as Record<string, unknown>[];
    return rows.map((r) => rowToDecision(r));
  }

  /** The open slice or law-edit card of a slice, or its answer waiting to apply. */
  forSlice(slug: string, sliceId: string): DecisionCard | null {
    const row = this.db
      .prepare(
        `SELECT * FROM decisions WHERE mission_slug = ? AND slice_id = ? AND kind IN ('slice', 'law-edit')
           AND (status = 'open' OR (status = 'answered' AND applied_at IS NULL))
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(slug, sliceId) as Record<string, unknown> | undefined;
    return row ? rowToDecision(row) : null;
  }

  /** The open pause card of a mission, or its answer waiting to apply. */
  forPause(slug: string): DecisionCard | null {
    const row = this.db
      .prepare(
        `SELECT * FROM decisions WHERE mission_slug = ? AND kind = 'pause'
           AND (status = 'open' OR (status = 'answered' AND applied_at IS NULL))
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(slug) as Record<string, unknown> | undefined;
    return row ? rowToDecision(row) : null;
  }

  /** Whether you approved this slice's law edits for exactly this patch-id, and the service applied it. */
  lawEditApproved(slug: string, sliceId: string, patchId: string): boolean {
    const rows = this.db
      .prepare(
        `SELECT answer FROM decisions WHERE mission_slug = ? AND slice_id = ? AND kind = 'law-edit'
           AND status = 'answered' AND applied_at IS NOT NULL AND patch_id = ?`,
      )
      .all(slug, sliceId, patchId) as { answer: string }[];
    return rows.some((r) => (JSON.parse(r.answer) as CardAnswer).option === "approve");
  }

  /** The next service id: one past the highest `c<N>` of the mission, so no gap or note can collide. */
  private nextId(slug: string): string {
    const rows = this.db
      .prepare("SELECT id FROM decisions WHERE mission_slug = ? AND id GLOB 'c[0-9]*'")
      .all(slug) as { id: string }[];
    const ns = rows.filter((r) => SERVICE_CARD_ID.test(r.id)).map((r) => Number(r.id.slice(1)));
    return `c${Math.max(0, ...ns) + 1}`;
  }

  /** Whether the mission is completed or aborted (or gone): its cards are closed. */
  private ended(slug: string): boolean {
    const row = this.db.prepare("SELECT status FROM missions WHERE slug = ?").get(slug) as
      | { status: string }
      | undefined;
    return !row || ENDED.has(row.status);
  }

  /** Inserts a card with the next id. Fields the caller leaves out get their empty values. */
  insert(
    card: Pick<DecisionCard, "missionSlug" | "kind" | "title" | "summary"> & Partial<DecisionCard>,
    at: number,
  ) {
    const id = card.id ?? this.nextId(card.missionSlug);
    this.db
      .prepare(
        `INSERT INTO decisions (
          id, mission_slug, slice_id, kind, title, summary, changes_summary, checks_summary, proof_paths,
          terminal_address, fabric_decision_id, patch_id, options, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(
        id,
        card.missionSlug,
        card.sliceId ?? null,
        card.kind,
        card.title,
        card.summary,
        card.changesSummary ?? "",
        card.checksSummary ?? "",
        JSON.stringify(card.proofPaths ?? []),
        card.terminalAddress ?? null,
        card.fabricDecisionId ?? null,
        card.patchId ?? null,
        JSON.stringify(card.options ?? CARD_OPTIONS[card.kind]),
        at,
        at,
      );
    this.recordEvent(
      card.missionSlug,
      "card.opened",
      { id, kind: card.kind, title: card.title },
      card.sliceId,
    );
    return this.get(card.missionSlug, id) as DecisionCard;
  }

  /**
   * Opens the card of a slice that just blocked (or was reverted), unless one is open or answered and
   * waiting: a slice never has two. A law edit gets a `law-edit` card bound to the verified patch-id.
   */
  openForSlice(slug: string, sliceId: string, block: SliceBlock, at: number): DecisionCard | null {
    const existing = this.forSlice(slug, sliceId);
    if (existing) return existing;
    if (this.ended(slug)) return null;
    const row = this.db
      .prepare("SELECT * FROM slices WHERE mission_slug = ? AND id = ?")
      .get(slug, sliceId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const slice = rowToSlice(row);
    const law = block.trigger === "law-edit";
    const receipt = slice.verifyReceipt;
    const lawPaths = receipt?.risk.lawPaths ?? [];
    const verb = slice.status === "reverted" ? "was reverted" : "is blocked";
    const title = law ? `Slice ${sliceId} edits law files` : `Slice ${sliceId} ${verb}`;
    const summary = [
      `${WHY[block.trigger]}.`,
      law ? "" : `Why: ${block.reason}.`,
      law
        ? `Approve covers only patch-id ${receipt?.patchId ?? "(none)"}; a later change needs a new card.`
        : "",
      this.facts(slug, slice),
    ]
      .filter(Boolean)
      .join(" ");
    return this.insert(
      {
        missionSlug: slug,
        sliceId,
        kind: law ? "law-edit" : "slice",
        title,
        summary,
        changesSummary: law ? `Law files: ${lawPaths.join(", ")}` : "",
        proofPaths: law ? lawPaths : [],
        terminalAddress: this.terminal(slug, sliceId),
        patchId: law ? (receipt?.patchId ?? null) : null,
      },
      at,
    );
  }

  /** Opens the card of a mission the service paused by itself, unless one is open or waiting. */
  openForPause(slug: string, reason: string, at: number): DecisionCard | null {
    const existing = this.forPause(slug);
    if (existing) return existing;
    if (this.ended(slug)) return null;
    const row = this.db.prepare("SELECT * FROM missions WHERE slug = ?").get(slug) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const mission = rowToMission(row);
    return this.insert(
      {
        missionSlug: slug,
        kind: "pause",
        title: `Mission ${slug} paused: ${reason}`,
        summary: `Spend: ${formatSpend(mission)}. Raise the caps, resume, or end the mission early (its branches stay).`,
      },
      at,
    );
  }

  /** Attempts, spend and the terminal of a slice, for a card's summary. */
  private facts(slug: string, slice: SliceRecord): string {
    const { n: runs } = this.db
      .prepare(
        "SELECT count(*) AS n FROM workers WHERE mission_slug = ? AND slice_id = ? AND role = 'builder'",
      )
      .get(slug, slice.id) as { n: number };
    const w = this.db
      .prepare(
        `SELECT coalesce(sum(m.seconds), 0) AS s, coalesce(sum(m.tokens), 0) AS t FROM worker_meter m
         JOIN workers w ON w.id = m.worker_id WHERE w.mission_slug = ? AND w.slice_id = ?`,
      )
      .get(slug, slice.id) as { s: number; t: number };
    const j = this.db
      .prepare(
        `SELECT coalesce(sum(MAX(0, (ended_at - started_at) / 1000)), 0) AS s, coalesce(sum(tokens), 0) AS t
         FROM judge_runs WHERE mission_slug = ? AND slice_id = ?`,
      )
      .get(slug, slice.id) as { s: number; t: number };
    const seconds = Number(w.s) + Number(j.s);
    const tokens = Number(w.t) + Number(j.t);
    const terminal = this.terminal(slug, slice.id);
    return [
      `Attempts: ${Number(runs)} builder run(s), ${slice.retryCount} retry(ies).`,
      `Spend on this slice: ${tokens} tokens, ${minutes(seconds)} worker-minutes.`,
      terminal ? `Terminal: ${terminal}.` : "",
    ]
      .filter(Boolean)
      .join(" ");
  }

  /** The slice's last worker terminal, its builder's first. */
  private terminal(slug: string, sliceId: string): string | null {
    const row = this.db
      .prepare(
        `SELECT terminal FROM workers WHERE mission_slug = ? AND slice_id = ? AND terminal IS NOT NULL
         ORDER BY role = 'builder' DESC, started_at DESC, rowid DESC LIMIT 1`,
      )
      .get(slug, sliceId) as { terminal: string } | undefined;
    return row?.terminal ?? null;
  }

  /** Records an answer on an open card: compare-and-swap, so the first answer wins. */
  answer(slug: string, id: string, answer: AnswerWrite, at: number): CardWrite {
    const full: CardAnswer = { ...answer, at };
    const res = this.db
      .prepare(
        "UPDATE decisions SET status = 'answered', answer = ?, updated_at = ? WHERE mission_slug = ? AND id = ? AND status = 'open'",
      )
      .run(JSON.stringify(full), at, slug, id);
    const card = this.get(slug, id);
    if (res.changes === 0) {
      if (!card) return { ok: false, reason: `No card ${id} in mission ${slug}` };
      return { ok: false, reason: `Card ${id} is ${card.status}, not open`, card };
    }
    this.recordEvent(slug, "card.answered", { id, ...full }, card?.sliceId);
    return { ok: true, card: card as DecisionCard };
  }

  /** Closes an open card that no longer asks anything. */
  cancel(slug: string, id: string, why: string, at: number): boolean {
    const res = this.db
      .prepare(
        "UPDATE decisions SET status = 'cancelled', result = ?, updated_at = ? WHERE mission_slug = ? AND id = ? AND status = 'open'",
      )
      .run(why, at, slug, id);
    if (res.changes > 0) this.recordEvent(slug, "card.cancelled", { id, why });
    return res.changes > 0;
  }

  /** Closes every open card of a mission, notes included; returns how many. */
  cancelAll(slug: string, why: string, at: number): number {
    return this.open(slug).filter((c) => this.cancel(slug, c.id, why, at)).length;
  }

  /** Marks an answer applied by the service, with what applying did. */
  markApplied(slug: string, id: string, result: string, at: number): boolean {
    const res = this.db
      .prepare(
        "UPDATE decisions SET applied_at = ?, result = ?, updated_at = ? WHERE mission_slug = ? AND id = ? AND status = 'answered' AND applied_at IS NULL",
      )
      .run(at, result, at, slug, id);
    if (res.changes > 0) this.recordEvent(slug, "card.applied", { id, result });
    return res.changes > 0;
  }

  /**
   * Opens a `note` card from Pi, updates an open note's text, or cancels it. Notes are information only:
   * the service's own cards are opened and closed by the service and answered with `answerCard`. A note
   * never takes an id in the service's `c<N>` format, so it can't take the id of a card not opened yet.
   */
  note(note: NoteInput, cancel: boolean, at: number): DecisionCard {
    const existing = this.get(note.missionSlug, note.id);
    if (existing && existing.kind !== "note") {
      throw new Error(
        `Card ${note.id} is a ${existing.kind} card from the Captain service; answer it with captain.card_answer`,
      );
    }
    if (SERVICE_CARD_ID.test(note.id))
      throw new Error(
        `Note id ${note.id} has the format of the Captain service's own cards (c<N>); pick another, such as n1`,
      );
    if (!existing) return this.insert({ ...note, kind: "note" }, at);
    if (cancel) this.cancel(note.missionSlug, note.id, "cancelled from Pi", at);
    else
      this.db
        .prepare(
          "UPDATE decisions SET title = ?, summary = ?, updated_at = ? WHERE mission_slug = ? AND id = ? AND status = 'open'",
        )
        .run(note.title, note.summary, at, note.missionSlug, note.id);
    return this.get(note.missionSlug, note.id) as DecisionCard;
  }

  /** Records a card event (notify results). */
  event(slug: string, kind: string, payload: unknown, sliceId?: string | null): void {
    this.recordEvent(slug, kind, payload, sliceId);
  }

  /** Marks that the notify command ran for a card, so it runs once. */
  markNotified(slug: string, id: string, at: number): void {
    this.db
      .prepare("UPDATE decisions SET notified_at = ? WHERE mission_slug = ? AND id = ?")
      .run(at, slug, id);
  }

  /** Open cards whose notify command has not run yet, oldest first. */
  unnotified(slug: string): DecisionCard[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM decisions WHERE mission_slug = ? AND status = 'open' AND notified_at IS NULL AND kind <> 'note'
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(slug) as Record<string, unknown>[];
    return rows.map((r) => rowToDecision(r));
  }
}
