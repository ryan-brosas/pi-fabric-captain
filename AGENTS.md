# Project instructions

Read `README.md` for the goal and architecture of `pi-fabric-captain`.

## Build, check, and test commands

Run all commands from `/mnt/hdd2/projects/pi-fabric-captain`.

- Install dependencies: `bun install`
- Full check (typecheck, lint, format, line-limit guard, kernel proof gate, build; needs Bend 2.0.41 on `PATH`, and for `--verdict` the Lean 4.34.0 toolchain, `elan toolchain install leanprover/lean4:v4.34.0`): `bun run check`
- Kernel proof gate only (`--verdict`, `kernel.mjs` rebuild diff, broken-kernel mutants): `bun run check:kernel`
- Rebuild `src/captain/kernel/kernel.mjs` after editing `main.bend`: `bun run build:kernel`
- Typecheck only: `bun run typecheck`
- Lint and format check of `src`, `test`, `laws`, `scripts` and `herdr-mod` (warns above 650 lines per file): `bun run lint`
- Lint the GitHub workflow files (CI runs `rhysd/actionlint` 1.7.12, pinned by digest, with `shellcheck` inside the image): `actionlint`. Locally it checks `run:` steps only when `shellcheck` is on `PATH`.
- Build ESM output into `dist/`: `bun run build`
- Unit and offline git/SQLite tests: `bun run test`
- Live isolated `herdr-core` integration test (uses scratch `HC_SESSION` and `XDG_*`, never touches user terminals): `bun run test:herdr`
- Validate `herdr-app` GPUI mod: `herdr-app check ./herdr-mod/captain`

## Architecture rules

- `src/herdr/` and `src/herdr-runners.ts` own the `herdr-core` (`hc`) template runner bridge (`FabricHostedRunner`). Keep them decoupled from Captain state so `./herdr-runners` works for any `pi-fabric` workflow. They refuse to start a worker at or below a `.herdr-spawn-fence` file; Captain writes one in `.pi/captains/`.
- `src/captain/` owns the SQLite WAL store (`node:sqlite`), caps (`caps.ts`), scope and risk rules (`scope.ts`, `risk.ts`), the repo-agnostic git Refinery (`git-refinery.ts`), and the `captain.*` `FabricProvider` (`provider.ts`). Caps, review lenses, merges and ref writes go through `kernel.ts`; dependency order and file-scope leases stay in `store.ts` and `scope.ts`.
- `src/captain/kernel/` is the proven gate kernel. `SPEC.bend`, `LAWS.bend` and `laws/*.laws.ts` belong to the user: never edit or weaken them. Change a decision in `main.bend`, prove it in `PROOF.bend`, rebuild and commit `kernel.mjs`. `src/captain/kernel.ts` only converts values; keep decision logic out of it.
- Never modify user templates in `~/.config/herdr-core/templates/` automatically. Built-in templates in `templates/` install only missing files when requested.
- Never run `hc server stop`, `hc server restart`, or touch non-test terminals during tests. Always isolate `hc` tests under a temporary `HC_SESSION`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `XDG_RUNTIME_DIR`.
- Any change to slice transitions, leases, caps, or merge and revert gates goes through the kernel. Keep `bun run check` (proofs and broken kernels) and the `laws/*.laws.ts` tests passing before review.

## Conventions

- Target Node 24+ and Bun 1.4+ ESM with zero native C++ addons (`node:sqlite` built-in). The Refinery refuses git older than 2.41, whose patch-ids skip file modes.
- Keep every source file under 650 lines (enforced by `biome.json`).
- Keep secrets out of the repo; never commit `.env*` or `.pi/captains/` runtime databases.
