# Contributing to pi-fabric-captain

## Development setup

Linux only. `bun run check` needs Bend 2.0.41 and Lean 4.34.0 for the kernel proofs; `.github/actions/setup-bend` installs both in CI.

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
- Gate decisions live in `src/captain/kernel/`. Change one in `main.bend`, prove it in `PROOF.bend`, and rebuild `kernel.mjs`. `kernel.ts` only converts values. Never edit `SPEC.bend`, `LAWS.bend` or `laws/*.laws.ts` without the maintainer's approval.
- Never overwrite user files in `~/.config/herdr-core/templates/`.
- Keep all tests hermetic so `bun run test` passes without external daemons or global git config.
