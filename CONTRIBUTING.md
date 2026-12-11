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

## Releases

- A merge to `main` makes a pre-release once CI passes (`.github/workflows/publish-next.yml`). A merge is skipped when a newer commit already has a release; notes add up, so its PRs show in the next one. The version is the minor after `package.json`'s, with a counter: `0.1.0` gives `v0.2.0-next.1`, `v0.2.0-next.2`, and so on. CI sets it only in the packed tarball, so nothing is committed to `main`.
- Each release attaches the npm tarball, lists the PRs merged since the last one, and posts in Discussions under Announcements.
- Release notes group PRs by label: `enhancement`, `bug`, `documentation`, everything else. Label each PR. `skip-changelog` leaves a PR out.
- A stable release is manual: bump `version` in `package.json` in a PR, merge it, then push the tag `vX.Y.Z` right away (`.github/workflows/release.yml`). Its notes start at the last stable release. Pre-releases then move to the next minor.
- Nothing is published to npm yet.
