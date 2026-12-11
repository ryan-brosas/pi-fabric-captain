// Owner: you. Agents and Captain workers never edit this file; a slice that does escalates.
// gdp-wired model of one slice across steps. `ok` is the kernel's answer for the event:
// may_start and a free slot for dispatch, may_merge for merge, the budget for judge answers.
// `verdict` is the judge's parsed answer on `fail`, and your answer on `answer` (retry = resume).
import { bool, choose, nat, no, oneOf, rule, when, yes } from "gdp-wired";

export const name = "slice lifecycle";

const Status = oneOf("pending", "active", "done", "merged", "blocked", "split", "dropped");

const build = (cardOnEscalate: boolean) =>
  rule(cardOnEscalate ? name : `${name} (mutant: escalates without a card)`)
    .params({ maxRetries: nat })
    .inputs({
      event: oneOf("dispatch", "finish", "fail", "merge", "answer"),
      verdict: oneOf("retry", "split", "escalate", "malformed"),
      ok: bool,
    })
    .state({ status: Status.from("pending"), card: bool.from(false), retries: 0 })
    .step(({ maxRetries, event, verdict, ok, status, card, retries }) => {
      const dispatch = event.is("dispatch").and(status.is("pending"), ok);
      const finish = event.is("finish").and(status.is("active"));
      const merge = event.is("merge").and(status.is("done"), ok);
      const failing = event.is("fail").and(status.is("active").or(status.is("done")));
      const retry = failing.and(verdict.is("retry"), retries.lt(maxRetries), ok);
      const split = failing.and(verdict.is("split"), ok);
      const escalate = failing.and(retry.not(), split.not());
      const answer = event.is("answer").and(status.is("blocked"));
      const resume = answer.and(verdict.is("retry"));
      const drop = answer.and(verdict.is("retry").not());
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
                when(escalate, "blocked", when(resume, "pending", when(drop, "dropped", status))),
              ),
            ),
          ),
        ),
      );
      return {
        status: next,
        card: cardOnEscalate ? choose(escalate, yes, choose(answer, no, card)) : choose(answer, no, card),
        retries: when(retry, retries.plus(1), when(resume, 0, retries)),
      };
    });

export const real = build(true);
/** Negative control: escalation blocks the slice but opens no Accept Card. It must be refuted. */
export const mutant = build(false);

export const lawsOf = (r: typeof real) => ({
  laws: [
    r.law("a blocked slice always has an open Accept Card", ({ status, card }) =>
      status.is("blocked").implies(card),
    ),
    r.law("an open Accept Card always belongs to a blocked slice", ({ status, card }) =>
      card.implies(status.is("blocked")),
    ),
    r.law("retries never pass the cap", ({ retries, maxRetries }) => retries.atMost(maxRetries)),
  ],
  stepLaws: [
    r.stepLaw("a slice merges only from done with a passing gate", (before, after) =>
      after.status
        .is("merged")
        .and(before.status.is("merged").not())
        .implies(before.status.is("done").and(before.ok)),
    ),
  ],
});
