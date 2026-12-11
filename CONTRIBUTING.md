# Contributing to pi-fabric-captain

## Development setup

```bash
bun install
bun run check
bun run test
bun run test:node
```

If you have `herdr-core` (`hc`) installed locally, also run the isolated live integration test:

```bash
bun run test:herdr
```

If you edit `herdr-mod/captain/`, validate the mod with `herdr-app`:

```bash
herdr-app check ./herdr-mod/captain
```

## Guardrails

- Keep `src/**/*.ts` files modular and under 650 lines (`bun run check:lines`).
- Keep `src/captain/gate-laws.ts` pure and prove any state-transition changes with `gdp-wired`.
- Never overwrite user files in `~/.config/herdr-core/templates/`.
- Keep all tests hermetic so `bun run test` passes without external daemons or global git config.
