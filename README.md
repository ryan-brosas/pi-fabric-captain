# pi-fabric-captain

[![CI](https://github.com/ryan-brosas/pi-fabric-captain/actions/workflows/ci.yml/badge.svg)](https://github.com/ryan-brosas/pi-fabric-captain/actions/workflows/ci.yml)

Captain extension for [`pi-fabric`](https://github.com/fabric-runtime/pi-fabric) combining code-enforced multi-slice delivery gates with [`herdr-core`](https://github.com/herdrdev/herdr-core) template hosted runners and an optional [`herdr-app`](https://github.com/herdrdev/herdr-app) GPUI mod.

## First usable outcome

1. **Every `herdr-core` template becomes a native `pi-fabric` runner.** Drop any `.md` template in `~/.config/herdr-core/templates/` (`builder`, `reviewer`, `agy`, `agy-reviewer`, `bend-prover`, `law-guard`, or custom roles) and dispatch it through `pi-fabric` as `runner: "herdr.<template>"`, with durable re-attach, OSC 7501 event streaming, dual-condition settlement, read-only write guards, and live `herdr-app` Keep/Park takeover.
2. **Code owns Captain state and merge safety.** A typed `captain.*` FabricProvider backed by Node's built-in `node:sqlite` WAL store owns Capy Drive (`AGENTS.md`, `CREW.md`, `NOTES.md`, `WORKFLOW.md`), slice DAGs, file-scope leases, hard dispatch/cost budgets, repo-agnostic test receipts, security + formal-law risk routing, and SHA-pinned `--no-ff` merges with automatic `HEAD~1` revert on post-merge test failure.
3. **One mission view across Pi and Herdr.** Inspect and act on missions from `/captain` in Pi or from the `herdr-mod/captain` GPUI panel in `herdr-app`.

## Quick start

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
- `src/captain/` — `gdp-wired`-verified slice/gate laws, `node:sqlite` WAL store, git Refinery, and `captain.*` `FabricProvider`.
- `src/tui/` and `src/index.ts` — Pi extension entrypoint and `/captain` TUI command/widget.
- `skills/captain/` — thin Captain skill and durable actor protocol.
- `templates/` — starter `herdr-core` templates (installed only when missing; never overwrites existing user templates).
- `herdr-mod/captain/` — `herdr-app` GPUI panel with Accept Cards and Keep/Park terminal actions.
