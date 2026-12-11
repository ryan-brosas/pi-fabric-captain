---
name: captain
description: Plan Captain missions from Pi with typed captain.* actions (init, slice_add, status), answer Accept Cards, write notes, and bring herdr-core workers into view. The Captain service, not Pi, drives the mission loop.
---

# Captain (`pi-fabric-captain`)

Captain runs a repo's missions in code. Workers build and review slices, and passing slices merge into the mission's integration branch, `captain/<slug>/integration`. You land that branch into `main` yourself.

The Captain service is the only driver of a repo. From Pi you plan and steer; the service claims slices, starts workers, verifies and merges. Until the service ships, missions can be planned but not run.

## Actions inside `fabric_exec`

- `captain.init({ slug, goal, baseBranch?, tokenCap?, minuteCap?, dollarCap?, gracePercent?, maxRetries?, maxSplitDepth? })` sets the caps. `dollarCap` is in dollars and off unless set; `gracePercent` defaults to 10, `maxRetries` and `maxSplitDepth` to 2.
- `captain.slice_add({ slug, id, title, description?, kind?, scopeGlobs?, dependsOn?, parentSliceId? })`
- `captain.status({ slug? })`
- `captain.card_answer({ slug, cardId, option, tokenCap?, minuteCap?, dollarCap? })` answers an open Accept Card of the Captain service. `option` must be one of the card's: `retry` or `drop` (blocked slice), `approve` or `drop` (law edit, bound to one patch-id), `raise-caps`, `resume` or `end` (pause; only `raise-caps` takes caps). The first answer wins. The service applies it at its next step, and the call starts the repo's service if it had exited. `end` drops every slice not merged or split and closes the mission's cards in one transaction; after that no slice of the mission changes, and its branches stay.
- `captain.decision_record({ slug, id, title, summary, status, sliceId?, ... })` writes a note card: information only, `status` is `open` or `cancelled`. It can't answer or change a service card, and `id` may not have the service's `c<N>` format (use `n1`, `n2`, ...).
- From a shell: `pi-fabric-captain cards list <repo> [<slug>] [--json]` and `pi-fabric-captain cards answer <repo> <slug> <card-id> --option <id> [--tokens N] [--minutes N] [--dollars N] [--answered-by <name>] [--json]`. Exit 0 ok, 1 refused, 2 usage error.
- `captain.herdr_templates({ installMissing? })`, `captain.herdr_keep({ terminal, place? })`, `captain.herdr_park({ terminal })` and `captain.herdr_peek({ terminal })` list templates and move worker terminals in and out of view.

Pi sessions can't call `captain.slice_claim`, `slice_update`, `verify` or `integrate`, or start a `herdr.*` worker inside a mission worktree. Captain writes a `.herdr-spawn-fence` file in `.pi/captains/`, and `herdr.*` runners refuse any cwd at or below a fence, symlinks resolved. The error names the service. The controls (`start`, `pause`, `resume`, `set_caps`, `card_answer`, `decision_record`), `pi-fabric-captain cards answer`, and the CLI's `pi-fabric-captain start` and `run` refuse a caller whose cwd is at or below a fence too, so a worker can't answer its own card.

One process drives a repo at a time. A second `pi-fabric-captain run` exits 1 with `another Captain is driving this repo (pid N)`. While a manual `run` drives the repo, `captain.start` and `/captain start` still go ahead. They start the service, which waits, and say `the service will start driving <slug> when the manual run (pid N) ends.` Answering a card and `captain.resume` start the service too, and say who drives the mission: the manual run if it runs that mission, or else the service once the manual run ends. For a mission nobody started yet, they say `run start <slug> to have the service drive it`. For one whose slices are all done, they say `every slice of <slug> is done, so the service has nothing left to drive`, and for a completed or aborted one, `mission <slug> has ended, so the service has nothing left to drive`. A mission you run by hand stays yours until you `start` it: when the manual run ends, the service only settles, meters and caps the workers it left running, and starts or merges nothing for it. It watches them only while its unit is running or waiting for the driver lock; an installed unit that has stopped watches nothing until something starts it, and with no unit, nothing meters or caps them until a unit runs. Card answers and resume say `run start <slug> to have the service drive it`. A manual run of a mission the service already drives leaves it the service's, which drives it on when the run ends. Don't kill the other driver to get around this.

Before `start` (and `captain.start`) writes anything, it checks the repo's proofs once at the integration branch, or at the base branch when no integration branch exists yet. That means `bend PROOF.bend --verdict` for every `PROOF.bend` and `gdp-wired check` on every law file, run with the service's own `PATH` and toolchains. If anything is wrong, start refuses and changes nothing. It prints `start <slug> refused:` and one line per problem:
- `tool-missing` (for example `go is not on PATH, but gdp-wired check runs it for pkg/lim.go`)
- `proof-fails` (the failing law or proof, then `fix it on <base>, then start again (log: ...)`; at the integration branch `fix it on captain/<slug>/integration (checked out at <integration worktree>; commit the fix there, or merge it from <base>), then start again (log: ...)`)
- `law-unread` (a law in a Go test file or a nested Rust module: move the law)
- `law-bom` (a Python or Go law file with a byte order mark: save it without the BOM)

Fix each one and run start again. There is no override: a mission can't be started to fix a law that already fails; fix it by hand on the branch the refusal names first, then start. On the base branch, fix it there. On `captain/<slug>/integration` (once it exists), commit the fix in its worktree, `.pi/captains/<slug>/integration`, where it is checked out (a checkout elsewhere fails), or merge the fix from the base into it there, since a fix on the base doesn't reach it by itself. The check runs in the service's environment, read from systemd itself (a transient unit with `~/.config/pi-fabric-captain/env` and the unit's `PATH` runs `env -0`), not your shell's, so put variables a law toolchain needs (`GOPROXY`, `JAVA_HOME`, ...) in that env file. `captain.resume` and `/captain resume` (which first prints `checking tools for <slug> ...`) re-run the quick tool part (find each tool on the unit's `PATH` and probe it, no proof check) and print `resume <slug> refused:` with the same lines when one is missing or fails; then nothing changes, and a missing tool says to run start again. Card answers don't re-check. A repo with no `PROOF.bend` and no law skips this check. The toolchains start pins are the ones for the law languages at the base; a slice that adds a law in a new language needs its toolchain at verify, so run `start` again to pin it.

## Rules

1. Give every slice a file scope (`scopeGlobs`), and list its dependencies in `dependsOn`.
2. Never run `hc send --force` on a blocked worker. Answer its Accept Card, or bring the terminal into view with `captain.herdr_keep`.
