# pi-fabric-captain

[![CI](https://github.com/ryan-brosas/pi-fabric-captain/actions/workflows/ci.yml/badge.svg)](https://github.com/ryan-brosas/pi-fabric-captain/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ryan-brosas/pi-fabric-captain?include_prereleases&sort=semver)](https://github.com/ryan-brosas/pi-fabric-captain/releases)

Captain extension for [`pi-fabric`](https://github.com/fabric-runtime/pi-fabric) combining code-enforced multi-slice delivery gates with [`herdr-core`](https://github.com/herdrdev/herdr-core) template hosted runners and an optional [`herdr-app`](https://github.com/herdrdev/herdr-app) GPUI mod.

**Status:** v0.2 is in progress and supports Linux only. Pi sessions plan missions. The Captain service that runs them lands next, so until then a mission can be planned but not run.

## First usable outcome

1. **Every `herdr-core` template becomes a native `pi-fabric` runner.** Drop any `.md` template in `~/.config/herdr-core/templates/` (`builder`, `reviewer`, `agy`, `agy-reviewer`, `security-reviewer`, `bend-prover`, `law-guard`, or custom roles) and dispatch it through `pi-fabric` as `runner: "herdr.<template>"`, with durable re-attach, OSC 7501 event streaming, dual-condition settlement, read-only write guards, and live `herdr-app` Keep/Park takeover.
2. **Code owns Captain state and merge safety.** A `node:sqlite` WAL store holds Capy Drive (`AGENTS.md`, `CREW.md`, `NOTES.md`, `WORKFLOW.md`), slice DAGs, file-scope leases, token and worker-minute caps, test receipts bound to the commit SHA, and reviews bound to `git patch-id`. A proven Bend kernel decides whether a slice fits its caps, which review lenses a diff needs, whether it may merge, and which refs Captain may write. Dependency order and file-scope leases stay in the store. Merges go only into `captain/<slug>/integration`; you land that branch yourself. A failed post-merge check resets the integration branch by one commit.
3. **One mission view across Pi and Herdr.** Inspect and act on missions from `/captain` in Pi or from the `herdr-mod/captain` GPUI panel in `herdr-app`.

## Quick start

`bun run check` needs Bend 2.0.41 and Lean 4.34.0 to check the kernel proofs. `.github/actions/setup-bend` shows how CI installs them.

```sh
bun install
bun run check
bun run test
bun run test:herdr
herdr-app check ./herdr-mod/captain
```

### Wire into Pi and `pi-fabric`

Install as a local Pi package or point `~/.pi/agent/settings.json` at this folder, and add the hosted runner module to `~/.pi/agent/fabric.json` so durable actors and the shared daemon preload `herdr.*` runners:

```json
{
  "runnerModules": [
    "/mnt/hdd2/projects/pi-fabric-captain/dist/herdr-runners.js"
  ]
}
```

## Layout

- `src/herdr/` and `src/herdr-runners.ts` — `herdr-core` template discovery, `hc` client, dual-condition settlement, and `FabricHostedRunner` factory.
- `src/captain/` — `node:sqlite` WAL store, caps, scope and risk rules, git Refinery, and `captain.*` `FabricProvider`.
- `src/captain/kernel/` and `src/captain/kernel.ts` — the Bend gate kernel (`SPEC.bend`, `LAWS.bend`, `main.bend`, `PROOF.bend`), compiled to the committed `kernel.mjs`.
- `laws/` — `gdp-wired` law files that check rules across steps.
- `src/tui/` and `src/index.ts` — Pi extension entrypoint and `/captain` TUI command/widget.
- `skills/captain/` — thin Captain skill for planning missions from Pi.
- `templates/` — starter `herdr-core` templates (installed only when missing; never overwrites existing user templates).
- `herdr-mod/captain/` — `herdr-app` GPUI panel with Accept Cards and Keep/Park terminal actions.
