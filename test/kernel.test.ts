import { describe, expect, test } from "bun:test";
import {
  afterConflict,
  afterFailure,
  capsSet,
  graceFor,
  LENSES,
  type Lens,
  leaseExpired,
  MAX_NAT,
  mayCleanUp,
  mayMerge,
  blindPause,
  mayStart,
  mayStartRead,
  mayTakeSlot,
  mayWrite,
  mergeTarget,
  mustStop,
  type Review,
  type Risk,
  requiredLenses,
} from "../src/captain/kernel.js";

// Concrete cases for the compiled kernel. The laws are proven in src/captain/kernel/PROOF.bend;
// these check that kernel.mjs and the wrapper carry the agreed decisions across to TypeScript.

const risk = (lines: number, o: Partial<Risk> = {}): Risk => ({
  lines,
  security: false,
  stateful: false,
  bend: false,
  laws: false,
  ...o,
});
const rv = (lens: Lens, passed = true, sameChange = true): Review => ({ lens, passed, sameChange });
const ok = { passed: true, clean: true, sameCommit: true };
const on = (spent: number, cap: number, grace: number) => ({ spent, cap, grace });
const retry = {
  cause: { kind: "work" },
  judge: "retry",
  retries: 0,
  maxRetries: 2,
  depth: 0,
  maxDepth: 2,
  budgetLeft: true,
} as const;
const reviewFailed = (lens: Lens) => ({ kind: "review", lens }) as const;

describe("kernel: caps", () => {
  test("pre-flight needs both the token and the minute cap", () => {
    expect(capsSet(on(0, 10, 1), on(0, 10, 1))).toBe(true);
    expect(capsSet(on(0, 10, 1), null)).toBe(false);
    expect(capsSet(null, on(0, 10, 1))).toBe(false);
  });

  test("nothing starts at or past any cap; an unset meter never blocks", () => {
    expect(mayStart(on(9, 10, 1), on(0, 60, 6), null)).toBe(true);
    expect(mayStart(on(10, 10, 1), on(0, 60, 6), null)).toBe(false);
    expect(mayStart(on(0, 10, 1), on(60, 60, 6), null)).toBe(false);
    expect(mayStart(on(0, 10, 1), on(0, 60, 6), on(5, 5, 0))).toBe(false);
  });

  test("mayStartRead and blindPause match their spec on a grid of meters", () => {
    // Spec (PROOF.bend: may_start_read_eq, blind_pause_eq): an unknown token spend blocks a start and a
    // blind worker pauses only with a token cap; otherwise mayStartRead is mayStart.
    const grid = [null, on(0, 10, 1), on(9, 10, 1), on(10, 10, 1), on(11, 10, 1), on(0, 0, 0)];
    let cases = 0;
    for (const t of grid)
      for (const m of grid)
        for (const d of [null, on(0, 5, 0), on(5, 5, 0)])
          for (const rf of [false, true]) {
            expect(mayStartRead(t, m, d, rf)).toBe(mayStart(t, m, d) && !(rf && t !== null));
            cases++;
          }
    for (const t of grid)
      for (const b of [false, true]) expect(blindPause(t, b)).toBe(b && t !== null);
    expect(cases).toBe(216);
    expect(mayStartRead(on(0, 10, 1), null, null, true)).toBe(false);
    expect(mayStartRead(null, null, null, true)).toBe(true);
    expect(blindPause(null, true)).toBe(false);
  });

  test("workers stop only at cap plus grace", () => {
    expect(mustStop(on(10, 10, 1), on(0, 60, 6), null)).toBe(false);
    expect(mustStop(on(11, 10, 1), on(0, 60, 6), null)).toBe(true);
    expect(mustStop(on(0, 10, 1), on(66, 60, 6), null)).toBe(true);
  });

  test("grace is a whole percent of the cap, rounded down", () => {
    expect(graceFor(1000, 10)).toBe(100);
    expect(graceFor(999, 10)).toBe(99);
    expect(graceFor(0, 10)).toBe(0);
  });
});

describe("kernel: slots, leases and refs", () => {
  test("a slot is free only below the pool cap", () => {
    expect(mayTakeSlot(7, 8)).toBe(true);
    expect(mayTakeSlot(8, 8)).toBe(false);
  });

  test("a lease expires ttl after its last heartbeat", () => {
    expect(leaseExpired(99, 70, 30)).toBe(false);
    expect(leaseExpired(100, 70, 30)).toBe(true);
  });

  test("Captain writes only its own refs, and merges into the integration branch", () => {
    expect([mayWrite("main"), mayWrite("integration"), mayWrite("slice"), mayWrite("other")]).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect(mergeTarget()).toBe("integration");
  });
});

describe("kernel: lens table and merge gate", () => {
  test("lens table", () => {
    expect(requiredLenses(risk(80))).toEqual(["reviewer"]);
    expect(requiredLenses(risk(81))).toEqual(["reviewer", "agy-reviewer"]);
    expect(requiredLenses(risk(10, { security: true, stateful: true, bend: true }))).toEqual([
      "reviewer",
      "security-reviewer",
      "law-guard",
      "bend-prover",
    ]);
  });

  test("merges a small, verified, reviewed slice", () => {
    expect(mayMerge(risk(40), ok, [rv("reviewer")], false)).toBe(true);
    expect(mayMerge(risk(120), ok, [rv("reviewer"), rv("agy-reviewer")], false)).toBe(true);
  });

  test("refuses stale, failed or missing reviews", () => {
    expect(mayMerge(risk(40), ok, [rv("reviewer", true, false)], false)).toBe(false);
    expect(mayMerge(risk(40), ok, [rv("reviewer", false)], false)).toBe(false);
    expect(mayMerge(risk(40), ok, [], false)).toBe(false);
    expect(mayMerge(risk(120), ok, [rv("reviewer"), rv("reviewer")], false)).toBe(false);
  });

  test("refuses a bad verify, an oversized diff, or unapproved law edits", () => {
    const all = LENSES.map((l) => rv(l));
    expect(mayMerge(risk(40), { ...ok, sameCommit: false }, all, true)).toBe(false);
    expect(mayMerge(risk(40), { ...ok, clean: false }, all, true)).toBe(false);
    expect(mayMerge(risk(40), { ...ok, passed: false }, all, true)).toBe(false);
    expect(mayMerge(risk(301), ok, all, true)).toBe(false);
    expect(mayMerge(risk(40, { laws: true }), ok, all, false)).toBe(false);
    expect(mayMerge(risk(40, { laws: true }), ok, all, true)).toBe(true);
  });
});

describe("kernel: failures, conflicts and cleanup", () => {
  test("the judge proposes and the limits decide", () => {
    expect(afterFailure({ ...retry, retries: 1 })).toBe("retry");
    expect(afterFailure({ ...retry, retries: 2 })).toBe("escalate");
    expect(afterFailure({ ...retry, budgetLeft: false })).toBe("escalate");
    expect(afterFailure({ ...retry, judge: "split", depth: 1 })).toBe("split");
    expect(afterFailure({ ...retry, judge: "split", depth: 2 })).toBe("escalate");
    expect(afterFailure({ ...retry, judge: "escalate" })).toBe("escalate");
    expect(afterFailure({ ...retry, judge: "malformed" })).toBe("escalate");
  });

  test("a failed reviewer or agy-reviewer review goes to the judge", () => {
    expect(afterFailure({ ...retry, cause: reviewFailed("reviewer") })).toBe("retry");
    expect(afterFailure({ ...retry, cause: reviewFailed("agy-reviewer"), judge: "split" })).toBe("split");
  });

  test("a failed security, law-guard or bend-prover review always escalates", () => {
    for (const lens of ["security-reviewer", "law-guard", "bend-prover"] as const) {
      expect(afterFailure({ ...retry, cause: reviewFailed(lens) })).toBe("escalate");
      expect(afterFailure({ ...retry, cause: reviewFailed(lens), judge: "split" })).toBe("escalate");
    }
  });

  test("a clean rebase re-verifies; a conflicted one rebuilds", () => {
    expect(afterConflict(true)).toBe("reverify");
    expect(afterConflict(false)).toBe("rebuild");
  });

  test("cleanup only after main has the work, or a confirmed discard", () => {
    expect(mayCleanUp({ kind: "landed" }, false)).toBe(false);
    expect(mayCleanUp({ kind: "landed" }, true)).toBe(true);
    expect(mayCleanUp({ kind: "discard", confirmed: false }, true)).toBe(false);
    expect(mayCleanUp({ kind: "discard", confirmed: true }, false)).toBe(true);
    expect(mayCleanUp({ kind: "keep" }, true)).toBe(false);
  });
});

describe("kernel: input checks fail closed", () => {
  test("rejects numbers the kernel cannot represent", () => {
    expect(() => mayTakeSlot(-1, 8)).toThrow(RangeError);
    expect(() => mayTakeSlot(1.5, 8)).toThrow(RangeError);
    expect(() => mayTakeSlot(MAX_NAT + 1, 8)).toThrow(RangeError);
    expect(mayTakeSlot(MAX_NAT - 1, MAX_NAT)).toBe(true);
    // Intermediates count too: cap × percent and cap + grace.
    expect(() => graceFor(MAX_NAT, 10)).toThrow(RangeError);
    expect(() => mustStop({ spent: 0, cap: MAX_NAT, grace: 1 }, null, null)).toThrow(RangeError);
  });

  test("rejects unknown lenses, refs and judge answers", () => {
    expect(() => mayMerge(risk(10), ok, [rv("pi-fabric:review" as Lens)], false)).toThrow(TypeError);
    expect(() => mayWrite("refs/heads/main" as "main")).toThrow(TypeError);
    expect(() => afterFailure({ ...retry, judge: "ship-it" as "retry" })).toThrow(TypeError);
    expect(() =>
      afterFailure({ ...retry, cause: { kind: "flaky" } as unknown as typeof retry.cause }),
    ).toThrow(TypeError);
    expect(() => afterFailure({ ...retry, cause: reviewFailed("pi-fabric:review" as Lens) })).toThrow(
      TypeError,
    );
  });
});
