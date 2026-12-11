/**
 * Typed wrapper over the proven Captain kernel. `kernel/kernel.mjs` is compiled from
 * `kernel/main.bend`, and `kernel/PROOF.bend` proves it against `kernel/LAWS.bend`.
 * This file only converts values in and out: put every decision in `main.bend` and prove it there.
 */
import raw from "./kernel/kernel.mjs";

/**
 * The largest whole number the kernel handles (2^48 - 1): every input, and every intermediate such as
 * cap + grace or cap × percent. Past it a call throws a RangeError.
 */
export const MAX_NAT = 2 ** 48 - 1;

/** Review lenses, in the kernel's order. Each maps to exactly one template. */
export const LENSES = ["reviewer", "agy-reviewer", "security-reviewer", "law-guard", "bend-prover"] as const;
export type Lens = (typeof LENSES)[number];

/** A spend meter. `null` means the cap is not set: it never blocks a start or forces a stop. */
export type Meter = { spent: number; cap: number; grace: number } | null;

/** What a slice's diff touches. */
export interface Risk {
  lines: number;
  security: boolean;
  /** Formal or stateful-law paths that are not `.bend` files. */
  stateful: boolean;
  bend: boolean;
  /** Edits `SPEC.bend`, `LAWS.bend` or `laws/*.laws.ts`. */
  laws: boolean;
}

/** One review. `sameChange`: its patch-id equals the slice's current patch-id. */
export interface Review {
  lens: Lens;
  passed: boolean;
  sameChange: boolean;
}

/** A verify receipt. `sameCommit`: its SHA equals the slice's live head SHA. */
export interface VerifyFacts {
  passed: boolean;
  clean: boolean;
  sameCommit: boolean;
}

export type JudgeAnswer = "retry" | "split" | "escalate" | "malformed";
export type Next = "retry" | "split" | "escalate";
/** A git ref, classified before any write. */
export type RefKind = "main" | "integration" | "slice" | "other";
export type Rebase = "reverify" | "rebuild";
export type Landing = { kind: "landed" } | { kind: "discard"; confirmed: boolean } | { kind: "keep" };

/**
 * Why a slice failed. `work`: the build or verify failed, or the builder gave up.
 * `review`: a required review did not pass. A failed security-reviewer, law-guard or
 * bend-prover review always escalates, whatever the judge answers.
 */
export type FailureCause = { kind: "work" } | { kind: "review"; lens: Lens };

export interface FailureFacts {
  cause: FailureCause;
  judge: JudgeAnswer;
  retries: number;
  maxRetries: number;
  /** How many splits deep this slice is. */
  depth: number;
  maxDepth: number;
  /** Every cap still has room. */
  budgetLeft: boolean;
}

type Tagged = { $: string; [field: string]: unknown };
type KernelFn = (...args: unknown[]) => unknown;

const NAMES = [
  "caps_set",
  "may_start",
  "may_start_read",
  "blind_pause",
  "must_stop",
  "grace_for",
  "may_take_slot",
  "lease_expired",
  "may_write",
  "merge_target",
  "lens_required",
  "may_merge",
  "after_failure",
  "after_conflict",
  "may_clean_up",
] as const;

// Resolve every kernel function at import, so a stale kernel.mjs fails loudly and early. The compiled
// kernel throws bare strings, for example on a Nat past MAX_NAT in cap + grace: rethrow them as errors.
const k = Object.fromEntries(
  NAMES.map((name) => {
    const f = raw[name];
    if (typeof f !== "function") throw new Error(`kernel.mjs has no ${name}: run \`bun run build:kernel\``);
    const call: KernelFn = (...args) => {
      try {
        return f(...args);
      } catch (e) {
        throw e instanceof Error ? e : new RangeError(`kernel: ${name}: ${String(e)}`);
      }
    };
    return [name, call];
  }),
) as Record<(typeof NAMES)[number], KernelFn>;

const tag = (name: string, fields: Record<string, unknown> = {}): Tagged => ({ $: name, ...fields });

// Bend 2.0.38 renamed compiled constructors ("SPEC.Off" became "Off"). An input with a stale name
// falls silently into another match arm, so refuse to load a kernel.mjs that names them differently.
const sample = (k.merge_target() as Tagged | null)?.$;
if (sample !== "Integration" || k.caps_set(tag("Off"), tag("Off")) !== false) {
  throw new Error(`kernel.mjs names constructors differently from kernel.ts (got ${JSON.stringify(sample)})`);
}

function nat(what: string, n: number): number {
  if (!Number.isInteger(n) || n < 0 || n > MAX_NAT) {
    throw new RangeError(`kernel: ${what} must be a whole number from 0 to ${MAX_NAT}, got ${n}`);
  }
  return n;
}

function flag(what: string, b: boolean): boolean {
  if (typeof b !== "boolean") throw new TypeError(`kernel: ${what} must be a boolean, got ${String(b)}`);
  return b;
}

function pick<T extends string>(what: string, value: string, table: Record<T, string>): string {
  if (!Object.hasOwn(table, value)) throw new TypeError(`kernel: unknown ${what} ${String(value)}`);
  return table[value as T];
}

function result<T extends string>(what: string, v: unknown, table: Record<string, T>): T {
  const t = (v as Tagged | null)?.$;
  if (typeof t !== "string" || !Object.hasOwn(table, t)) {
    throw new Error(`kernel: unexpected ${what} result ${JSON.stringify(v)}`);
  }
  return table[t] as T;
}

function answer(what: string, v: unknown): boolean {
  if (typeof v !== "boolean") throw new Error(`kernel: ${what} returned ${JSON.stringify(v)}, not a boolean`);
  return v;
}

const LENS_TAGS: Record<Lens, string> = {
  reviewer: "Reviewer",
  "agy-reviewer": "AgyReviewer",
  "security-reviewer": "SecurityReviewer",
  "law-guard": "LawGuard",
  "bend-prover": "BendProver",
};
const JUDGE_TAGS: Record<JudgeAnswer, string> = {
  retry: "JudgeRetry",
  split: "JudgeSplit",
  escalate: "JudgeEscalate",
  malformed: "JudgeMalformed",
};
const REF_TAGS: Record<RefKind, string> = {
  main: "Main",
  integration: "Integration",
  slice: "SliceBranch",
  other: "Other",
};
const NEXT: Record<string, Next> = { Retry: "retry", Split: "split", Escalate: "escalate" };
const REBASE: Record<string, Rebase> = { Reverify: "reverify", Rebuild: "rebuild" };
const REF_KINDS: Record<string, RefKind> = Object.fromEntries(
  Object.entries(REF_TAGS).map(([kind, t]) => [t, kind as RefKind]),
);

const lens = (l: Lens): Tagged => tag(pick("lens", l, LENS_TAGS));

function meter(what: string, m: Meter): Tagged {
  if (m === null) return tag("Off");
  return tag("On", {
    spent: nat(`${what}.spent`, m.spent),
    cap: nat(`${what}.cap`, m.cap),
    grace: nat(`${what}.grace`, m.grace),
  });
}

const risk = (r: Risk): Tagged =>
  tag("Risk", {
    lines: nat("risk.lines", r.lines),
    security: flag("risk.security", r.security),
    stateful: flag("risk.stateful", r.stateful),
    bend: flag("risk.bend", r.bend),
    laws: flag("risk.laws", r.laws),
  });

const verify = (v: VerifyFacts): Tagged =>
  tag("Verify", {
    passed: flag("verify.passed", v.passed),
    clean: flag("verify.clean", v.clean),
    same_commit: flag("verify.sameCommit", v.sameCommit),
  });

const reviews = (rs: readonly Review[]): Tagged =>
  rs.reduceRight<Tagged>(
    (tail, r) => ({
      $: "Cons",
      head: tag("Review", {
        lens: lens(r.lens),
        passed: flag("review.passed", r.passed),
        same_change: flag("review.sameChange", r.sameChange),
      }),
      tail,
    }),
    { $: "Nil" },
  );

function cause(c: FailureCause): Tagged {
  if (c?.kind === "work") return tag("WorkFailed");
  if (c?.kind === "review") return tag("ReviewFailed", { lens: lens(c.lens) });
  throw new TypeError(`kernel: unknown failure cause ${JSON.stringify(c)}`);
}

function landing(a: Landing): Tagged {
  if (a.kind === "landed") return tag("Landed");
  if (a.kind === "discard") return tag("Discard", { confirmed: flag("landing.confirmed", a.confirmed) });
  if (a.kind === "keep") return tag("Keep");
  throw new TypeError(`kernel: unknown landing ${JSON.stringify(a)}`);
}

/** Pre-flight: the token cap and the minute cap are both set. */
export const capsSet = (tokens: Meter, minutes: Meter): boolean =>
  answer("caps_set", k.caps_set(meter("tokens", tokens), meter("minutes", minutes)));

/** A new builder, reviewer or judge may start: every meter is still under its cap. */
export const mayStart = (tokens: Meter, minutes: Meter, dollars: Meter): boolean =>
  answer(
    "may_start",
    k.may_start(meter("tokens", tokens), meter("minutes", minutes), meter("dollars", dollars)),
  );

/**
 * A worker may start this step: `mayStart`, and no token read failed this step while the mission has a
 * token cap (an unknown token spend). With no token cap a failed read never blocks a start.
 */
export const mayStartRead = (tokens: Meter, minutes: Meter, dollars: Meter, readFailed: boolean): boolean =>
  answer(
    "may_start_read",
    k.may_start_read(
      meter("tokens", tokens),
      meter("minutes", minutes),
      meter("dollars", dollars),
      flag("readFailed", readFailed),
    ),
  );

/** A worker blind past the failed-read limit pauses the mission: only when it has a token cap. */
export const blindPause = (tokens: Meter, blind: boolean): boolean =>
  answer("blind_pause", k.blind_pause(meter("tokens", tokens), flag("blind", blind)));

/** Running workers must be hard-stopped now: some meter reached cap plus grace. */
export const mustStop = (tokens: Meter, minutes: Meter, dollars: Meter): boolean =>
  answer(
    "must_stop",
    k.must_stop(meter("tokens", tokens), meter("minutes", minutes), meter("dollars", dollars)),
  );

/** The grace allowance for a cap: a whole percent of it, rounded down. */
export function graceFor(cap: number, percent: number): number {
  const g = k.grace_for(nat("cap", cap), nat("percent", percent));
  if (typeof g !== "number") throw new Error(`kernel: grace_for returned ${JSON.stringify(g)}`);
  return g;
}

/** A worker may lease a slot from the machine pool. */
export const mayTakeSlot = (live: number, cap: number): boolean =>
  answer("may_take_slot", k.may_take_slot(nat("live", live), nat("cap", cap)));

/** A slot or driver lease has expired: its last heartbeat is `ttl` or more before `now`. */
export const leaseExpired = (now: number, lastBeat: number, ttl: number): boolean =>
  answer("lease_expired", k.lease_expired(nat("now", now), nat("lastBeat", lastBeat), nat("ttl", ttl)));

/** Captain may write this git ref. */
export const mayWrite = (ref: RefKind): boolean =>
  answer("may_write", k.may_write(tag(pick("ref kind", ref, REF_TAGS))));

/** Where a passing slice merges. */
export const mergeTarget = (): RefKind => result("merge_target", k.merge_target(), REF_KINDS);

/** This diff needs this lens. */
export const lensRequired = (r: Risk, l: Lens): boolean =>
  answer("lens_required", k.lens_required(risk(r), lens(l)));

/** Every lens this diff needs, in kernel order. */
export const requiredLenses = (r: Risk): Lens[] => LENSES.filter((l) => lensRequired(r, l));

/**
 * The merge gate: verify passed clean at the live head, the diff is not too big, any law-file
 * edits are approved, and every required lens has a passing review on this exact change.
 */
export const mayMerge = (
  r: Risk,
  v: VerifyFacts,
  rs: readonly Review[],
  lawEditsApproved: boolean,
): boolean =>
  answer(
    "may_merge",
    k.may_merge(risk(r), verify(v), reviews(rs), flag("lawEditsApproved", lawEditsApproved)),
  );

/**
 * What happens to a failed slice. A failed security-reviewer, law-guard or bend-prover review
 * escalates; otherwise the judge proposes and the retry cap, split depth and budget decide.
 */
export const afterFailure = (f: FailureFacts): Next =>
  result(
    "after_failure",
    k.after_failure(
      cause(f.cause),
      tag(pick("judge answer", f.judge, JUDGE_TAGS)),
      nat("retries", f.retries),
      nat("maxRetries", f.maxRetries),
      nat("depth", f.depth),
      nat("maxDepth", f.maxDepth),
      flag("budgetLeft", f.budgetLeft),
    ),
    NEXT,
  );

/** What happens after a conflict with the integration branch. */
export const afterConflict = (cleanRebase: boolean): Rebase =>
  result("after_conflict", k.after_conflict(flag("cleanRebase", cleanRebase)), REBASE);

/** Captain may delete the mission's worktrees and branches. */
export const mayCleanUp = (a: Landing, mainContainsIntegration: boolean): boolean =>
  answer(
    "may_clean_up",
    k.may_clean_up(landing(a), flag("mainContainsIntegration", mainContainsIntegration)),
  );
