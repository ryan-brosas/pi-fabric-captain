---
name: captain
description: Plan Captain missions from Pi with typed captain.* actions (init, slice_add, status), record Accept Cards, and bring herdr-core workers into view. The Captain service, not Pi, drives the mission loop.
---

# Captain (`pi-fabric-captain`)

Captain runs a repo's missions in code. Workers build and review slices, and passing slices merge into the mission's integration branch, `captain/<slug>/integration`. You land that branch into `main` yourself.

The Captain service is the only driver of a repo. From Pi you plan and steer; the service claims slices, starts workers, verifies and merges. Until the service ships, missions can be planned but not run.

## Actions inside `fabric_exec`

- `captain.init({ slug, goal, baseBranch?, tokenCap?, minuteCap?, dollarCap?, gracePercent?, maxRetries?, maxSplitDepth? })` sets the caps. `dollarCap` is in dollars and off unless set; `gracePercent` defaults to 10, `maxRetries` and `maxSplitDepth` to 2.
- `captain.slice_add({ slug, id, title, description?, kind?, scopeGlobs?, dependsOn?, parentSliceId? })`
- `captain.status({ slug? })`
- `captain.decision_record({ slug, id, title, summary, status, sliceId?, ... })` records or answers an Accept Card.
- `captain.herdr_templates({ installMissing? })`, `captain.herdr_keep({ terminal, place? })`, `captain.herdr_park({ terminal })` and `captain.herdr_peek({ terminal })` list templates and move worker terminals in and out of view.

Pi sessions can't call `captain.slice_claim`, `slice_update`, `verify` or `integrate`, or start a `herdr.*` worker inside a mission worktree. Captain writes a `.herdr-spawn-fence` file in `.pi/captains/`, and `herdr.*` runners refuse any cwd at or below a fence, symlinks resolved. The error names the service. Captain's Pi controls and the CLI's `pi-fabric-captain start` and `run` refuse the same cwds.

One process drives a repo at a time. A second `pi-fabric-captain run` exits 1 with `another Captain is driving this repo (pid N)`. While a manual `run` drives the repo, `captain.start` and `/captain start` are refused and don't start the service. `captain.resume` says the manual run picks the change up, or, for another mission, to start it once that run ends. Don't kill the other driver to get around this.

## Rules

1. Give every slice a file scope (`scopeGlobs`), and list its dependencies in `dependsOn`.
2. Never run `hc send --force` on a blocked worker. Answer its Accept Card, or bring the terminal into view with `captain.herdr_keep`.
