// Owner: you. Agents and Captain workers never edit this file; a slice that does escalates.
// gdp-wired model of one mission's spend on one meter (tokens or worker-minutes).
// Assumption, stated as min(used, obs): one observation adds at most `obs` to the meter.
// For minutes that bound is (step interval x live workers); for tokens it is whatever
// the live workers log between two steps, which nothing can cap in advance.
import { bool, min, nat, rule, when } from "gdp-wired";

export const name = "mission spend";

const build = (stopAtGrace: boolean) =>
  rule(stopAtGrace ? name : `${name} (mutant: never stops at grace)`)
    .params({ cap: nat, grace: nat, obs: nat })
    .inputs({ used: nat, start: bool, finish: bool })
    .state({ spent: 0, live: 0 })
    .step(({ cap, grace, obs, used, start, finish, spent, live }) => {
      const grown = when(live.gt(0), spent.plus(min(used, obs)), spent);
      const afterFinish = when(finish.and(live.gt(0)), live.minus(1), live);
      const afterStart = when(start.and(grown.lt(cap)), afterFinish.plus(1), afterFinish);
      const stop = grown.atLeast(cap.plus(grace));
      return { spent: grown, live: stopAtGrace ? when(stop, 0, afterStart) : afterStart };
    });

export const real = build(true);
/** Negative control: the same rule without the hard stop. It must be refuted. */
export const mutant = build(false);

export const lawsOf = (r: typeof real) => ({
  laws: [
    r.law("spend never passes cap + grace + one observation", ({ spent, cap, grace, obs }) =>
      spent.atMost(cap.plus(grace).plus(obs)),
    ),
    r.law("workers run only before grace runs out", ({ live, spent, cap, grace }) =>
      live.eq(0).or(spent.lt(cap.plus(grace))),
    ),
  ],
  stepLaws: [
    r.stepLaw("no worker starts at or past the cap", (before, after) =>
      after.live.gt(before.live).implies(after.spent.lt(before.cap)),
    ),
  ],
});
