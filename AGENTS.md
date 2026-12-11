# Project instructions

Read `README.md` for the goal and architecture of `pi-fabric-captain`.

## Build, check, and test commands

Run all commands from `/mnt/hdd2/projects/pi-fabric-captain`.

- Install dependencies: `bun install`
- Full check (typecheck, lint, format, line-limit guard, build): `bun run check`
- Typecheck only: `bun run typecheck`
- Lint and format check (warns above 650 lines per file): `bun run lint`
- Build ESM output into `dist/`: `bun run build`
- Unit and offline git/SQLite tests: `bun run test`
- Live isolated `herdr-core` integration test (uses scratch `HC_SESSION` and `XDG_*`, never touches user terminals): `bun run test:herdr`
- Validate `herdr-app` GPUI mod: `herdr-app check ./herdr-mod/captain`

## Architecture rules

- `src/herdr/` and `src/herdr-runners.ts` own the `herdr-core` (`hc`) template runner bridge (`FabricHostedRunner`). Keep them decoupled from Captain state so `./herdr-runners` works for any `pi-fabric` workflow.
- `src/captain/` owns the SQLite WAL store (`node:sqlite`), pure law-proven gate transitions (`gate-laws.ts`), repo-agnostic git Refinery (`git-refinery.ts`), and `captain.*` `FabricProvider` (`provider.ts`).
- Never modify user templates in `~/.config/herdr-core/templates/` automatically. Built-in templates in `templates/` install only missing files when requested.
- Never run `hc server stop`, `hc server restart`, or touch non-test terminals during tests. Always isolate `hc` tests under a temporary `HC_SESSION`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `XDG_RUNTIME_DIR`.
- Any change to slice state transitions, lease locking, budget ceilings, or merge/revert gates in `src/captain/gate-laws.ts` must keep its `mcp__gdp_wired` laws verified before review.

## Conventions

- Target Node 24+ and Bun 1.4+ ESM with zero native C++ addons (`node:sqlite` built-in).
- Keep every source file under 650 lines (enforced by `biome.json`).
- Keep secrets out of the repo; never commit `.env*` or `.pi/captains/` runtime databases.
