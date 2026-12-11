---
name: captain
description: Multi-slice delivery control plane for pi-fabric using typed captain.* actions, SQLite WAL state, proven budget/lease gates, herdr-core template hosted runners, and herdr-app Keep/Park controls.
---

# Captain (`pi-fabric-captain`)

Captain turns `pi-fabric` plus your `herdr-core` templates into a code-enforced delivery engine.

## Primitives exposed inside `fabric_exec`

- **`captain.*` provider** (typed global backed by `.pi/captains/captain.sqlite`):
  - `captain.init({ slug, goal, autonomy?, maxDispatches?, maxConcurrent?, maxRetries? })`
  - `captain.status({ slug? })`
  - `captain.slice_add({ slug, id, title, kind?, seatRunner?, scopeGlobs?, dependsOn?, parentSliceId? })`
  - `captain.slice_claim({ slug, sliceId, seatRunner?, seatMachine? })`
  - `captain.slice_update({ slug, sliceId, action, verdict?, reason?, headSha?, terminalAddress? })`
  - `captain.verify({ slug, sliceId, commands? })`
  - `captain.integrate({ slug, sliceId, postMergeCommands?, cleanup? })`
  - `captain.decision_record({ slug, id, title, summary, status, ... })`
  - `captain.herdr_templates({ installMissing? })`
  - `captain.herdr_keep({ terminal, place? })` / `captain.herdr_park({ terminal })` / `captain.herdr_peek({ terminal })`
- **`herdr.<template>` hosted runners** (registered via `pi-fabric/runners` from `~/.config/herdr-core/templates/*.md`):
  - `herdr.builder`, `herdr.reviewer`, `herdr.agy`, `herdr.agy-reviewer`, `herdr.bend-prover`, `herdr.law-guard`, plus any custom template in `~/.config/herdr-core/templates/`.
  - Dispatch through standard `agents.spawn({ runner: "herdr.<template>", cwd, residency: "durable", task })`.

## Operating rules

1. Always verify slices through `captain.verify` before blind review and before `captain.integrate`.
2. Respect risk routing: security-sensitive diffs require a passing `security` review; `.bend` or stateful-law diffs require a passing `formal` review (`herdr.bend-prover` or `herdr.law-guard`).
3. Never run `hc send --force` on a blocked worker; let `reporter.question` / `decisions.raise` route it to the human, or pull the terminal into view with `captain.herdr_keep`.
4. Read [references/actor-protocol.md](references/actor-protocol.md) when running as a durable Captain actor.
