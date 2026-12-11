// Owner: you. Agents and Captain workers never edit this file; a slice that does escalates.
// gdp-wired model of the machine-wide slot pool shared by every repo's Captain service.
// Steps are serialized by one SQLite write transaction; an expired lease is a `give`.
import { bool, nat, rule, when } from "gdp-wired";

export const name = "slot pool";

const build = (checked: boolean) =>
  rule(checked ? name : `${name} (mutant: takes without checking)`)
    .params({ cap: nat })
    .inputs({ take: bool, give: bool })
    .state({ live: 0 })
    .step(({ cap, take, give, live }) => {
      const freed = when(give.and(live.gt(0)), live.minus(1), live);
      const room = checked ? freed.lt(cap) : freed.lt(freed.plus(1));
      return { live: when(take.and(room), freed.plus(1), freed) };
    });

export const real = build(true);
/** Negative control: the same pool without the free-slot check. It must be refuted. */
export const mutant = build(false);

export const lawsOf = (r: typeof real) => ({
  laws: [r.law("live workers never pass the slot cap", ({ live, cap }) => live.atMost(cap))],
  stepLaws: [],
});
