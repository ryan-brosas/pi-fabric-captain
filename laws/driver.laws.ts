// Owner: you. Agents and Captain workers never edit this file; a slice that does escalates.
// gdp-wired model of the one-driver lease per repo. `who` 0 is a Pi session, which never drives.
// `claim` true claims or renews; false releases a lease the caller holds.
import { bool, max, nat, rule, when } from "gdp-wired";

export const name = "repo driver";

const build = (checked: boolean) =>
  rule(checked ? name : `${name} (mutant: ignores live leases)`)
    .params({ ttl: nat })
    .inputs({ who: nat, now: nat, claim: bool })
    .state({ holder: 0, until: 0, clock: 0 })
    .step(({ ttl, who, now, claim, holder, until, clock }) => {
      const t = max(clock, now);
      const free = checked ? holder.eq(0).or(holder.eq(who), t.atLeast(until)) : holder.eq(holder);
      const take = claim.and(who.gt(0), free);
      const release = claim.not().and(holder.eq(who));
      return {
        clock: t,
        holder: when(take, who, when(release, 0, holder)),
        until: when(take, t.plus(ttl), when(release, 0, until)),
      };
    });

export const real = build(true);
/** Negative control: claims succeed even over another driver's live lease. It must be refuted. */
export const mutant = build(false);

export const lawsOf = (r: typeof real) => ({
  laws: [
    r.law("a lease never reaches past ttl from now", ({ until, clock, ttl }) =>
      until.atMost(clock.plus(ttl)),
    ),
  ],
  stepLaws: [
    r.stepLaw("nobody takes a live lease from another driver", (before, after) =>
      after.holder
        .eq(before.holder)
        .or(before.holder.eq(0), after.holder.eq(0), after.clock.atLeast(before.until)),
    ),
  ],
});
