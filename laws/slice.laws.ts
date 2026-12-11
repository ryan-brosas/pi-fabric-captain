// Owner: you. Agents and Captain workers never edit this file; a slice that does escalates.
// gdp-wired model of one slice across steps. `ok` is the kernel's answer for the event:
// may_start and a free slot for dispatch, may_merge for merge, the budget for judge answers.
// `verdict` is the judge's parsed answer on `fail`, and your answer on `answer` (retry = resume).
// On `answer` with `approve`, `ok` says the slice's verified patch-id is still the one on its card.
// `blocked` here covers the store's `blocked` and `reverted`: both wait on an open slice card.
// `lawCard` marks that the open card is a law-edit card, whose options are approve and drop.
import { bool, choose, nat, no, oneOf, rule, when, yes } from "gdp-wired";

export const name = "slice lifecycle";

const Status = oneOf("pending", "active", "done", "merged", "blocked", "split", "dropped");

/** The broken variants each law must catch. `none` is the real rule. */
type Flaw =
  | "none"
  | "escalate-without-card"
  | "revert-without-card"
  | "drop-keeps-law-card"
  | "approve-any-patch"
  | "revert-to-pending";

const build = (flaw: Flaw) =>
  rule(flaw === "none" ? name : `${name} (mutant: ${flaw})`)
    .params({ maxRetries: nat })
    .inputs({
      event: oneOf("dispatch", "finish", "fail", "merge", "answer", "lawEdit", "revert"),
      verdict: oneOf("retry", "split", "escalate", "malformed", "approve"),
      ok: bool,
    })
    .state({ status: Status.from("pending"), card: bool.from(false), lawCard: bool.from(false), retries: 0 })
    .step(({ maxRetries, event, verdict, ok, status, card, lawCard, retries }) => {
      const dispatch = event.is("dispatch").and(status.is("pending"), ok);
      const finish = event.is("finish").and(status.is("active"));
      const merge = event.is("merge").and(status.is("done"), ok);
      const failing = event.is("fail").and(status.is("active").or(status.is("done")));
      const retry = failing.and(verdict.is("retry"), retries.lt(maxRetries), ok);
      const split = failing.and(verdict.is("split"), ok);
      const escalate = failing.and(retry.not(), split.not());
      // A done slice whose change edits law files, with every lens passed, waits on a law-edit card.
      const lawEdit = event.is("lawEdit").and(status.is("done"));
      // A merged slice whose post-merge check fails is reverted and waits on a slice card.
      const revert = event.is("revert").and(status.is("merged"));
      // An answer must be one of its card's options: retry only on a slice card, approve only on a law-edit card.
      const misfit = lawCard.and(verdict.is("retry")).or(lawCard.not().and(verdict.is("approve")));
      const answer = event.is("answer").and(status.is("blocked"), misfit.not());
      const resume = answer.and(verdict.is("retry"));
      const approve = answer.and(verdict.is("approve"));
      // Approve covers one patch-id: a change that moved on approves nothing and a new law-edit card opens.
      const approved = flaw === "approve-any-patch" ? approve : approve.and(ok);
      const stale = approve.and(approved.not());
      const drop = answer.and(resume.not(), approve.not());
      const revertBlocks = flaw === "revert-to-pending" ? no : revert;
      const revertPends = flaw === "revert-to-pending" ? revert : no;
      const clearsLawCard =
        flaw === "drop-keeps-law-card" ? answer.and(stale.not(), drop.not()) : answer.and(stale.not());
      const next = when(
        dispatch,
        "active",
        when(
          finish,
          "done",
          when(
            merge,
            "merged",
            when(
              retry,
              "pending",
              when(
                split,
                "split",
                when(
                  escalate.or(lawEdit, revertBlocks),
                  "blocked",
                  when(
                    resume.or(revertPends),
                    "pending",
                    when(approved, "done", when(drop, "dropped", status)),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      const opens = (flaw === "escalate-without-card" ? no : escalate)
        .or(lawEdit, stale)
        .or(flaw === "revert-without-card" ? no : revertBlocks);
      return {
        status: next,
        card: choose(opens, yes, choose(answer, no, card)),
        lawCard: choose(lawEdit, yes, choose(escalate.or(revert), no, choose(clearsLawCard, no, lawCard))),
        retries: when(retry, retries.plus(1), when(resume, 0, retries)),
      };
    });

export const real = build("none");
/** Negative control: escalation blocks the slice but opens no Accept Card. It must be refuted. */
export const mutant = build("escalate-without-card");
/** Every negative control, with the one law that alone must refute it. `test/laws.test.ts` checks both. */
export const mutants = [
  { rule: mutant, refutedBy: "a blocked slice always has an open Accept Card" },
  { rule: build("revert-without-card"), refutedBy: "a blocked slice always has an open Accept Card" },
  { rule: build("drop-keeps-law-card"), refutedBy: "a law-edit card is always an open card" },
  {
    rule: build("approve-any-patch"),
    refutedBy: "a blocked slice goes to done only when you approve the patch-id on its law-edit card",
  },
  {
    rule: build("revert-to-pending"),
    refutedBy: "a merged slice leaves merged only by a revert, which blocks it",
  },
];

export const lawsOf = (r: typeof real) => ({
  laws: [
    r.law("a blocked slice always has an open Accept Card", ({ status, card }) =>
      status.is("blocked").implies(card),
    ),
    r.law("an open Accept Card always belongs to a blocked slice", ({ status, card }) =>
      card.implies(status.is("blocked")),
    ),
    r.law("retries never pass the cap", ({ retries, maxRetries }) => retries.atMost(maxRetries)),
    r.law("a law-edit card is always an open card", ({ card, lawCard }) => lawCard.implies(card)),
  ],
  stepLaws: [
    r.stepLaw("a slice merges only from done with a passing gate", (before, after) =>
      after.status
        .is("merged")
        .and(before.status.is("merged").not())
        .implies(before.status.is("done").and(before.ok)),
    ),
    r.stepLaw(
      "a blocked slice goes to done only when you approve the patch-id on its law-edit card",
      (before, after) =>
        before.status
          .is("blocked")
          .and(after.status.is("done"))
          .implies(before.lawCard.and(before.event.is("answer"), before.verdict.is("approve"), before.ok)),
    ),
    r.stepLaw("a merged slice leaves merged only by a revert, which blocks it", (before, after) =>
      before.status
        .is("merged")
        .and(after.status.is("merged").not())
        .implies(before.event.is("revert").and(after.status.is("blocked"))),
    ),
  ],
});
