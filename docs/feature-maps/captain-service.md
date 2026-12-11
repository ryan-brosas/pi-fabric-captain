# docs/feature-maps/captain-service.md

Planned for v0.2 (see `.scratch/v0.2-unattended-captain.md`). Update this map as each milestone lands.

Landed: the kernel (`src/captain/kernel/`, `src/captain/kernel.ts`), the law files (`laws/*.laws.ts`), and the clean break. Pi sessions can't drive a mission, and the store and merge code call the kernel for caps, review lenses, merges and ref writes. The service itself (step 4) is not built yet.

Role: Runs every mission in one repo without you: slices are built and reviewed by workers, and passing slices merge into the mission's integration branch. It is the repo's only driver.

Interactions:
- Reads and writes `<repo>/.pi/captains/captain.sqlite` and git worktrees and branches under `captain/<slug>/*`. Never writes `main` or a remote.
- Starts builders and reviewers with `hc run --bg --keep`, and reads their `report.json` and terminal state.
- Starts judges with `pi-fabric -p --mode json`, and keeps pi-fabric's daemon alive.
- Leases slots in `~/.local/state/pi-fabric-captain/slots.sqlite`, shared with every other repo's service.
- Raises Accept Cards as pi-fabric decisions and runs the notify command.
- Writes `$XDG_RUNTIME_DIR/pi-fabric-captain/<repo>.status.json` for the Captain bar plugin.
- Blocks `slice_claim`, `integrate` and worker spawns from Pi sessions.
- Calls the Bend kernel (`kernel.mjs`) for every gate decision.
- Holds the repo's driver lock, `<repo>/.pi/captains/driver.lock` (`src/captain/service/driver-lock.ts`), from its first step until it exits (4.5d). The lock is an exclusive SQLite lock, and the OS drops it when the process dies, SIGKILL included. The holder writes `driver.json` (pid, unit or not, slug) beside it, and `driverHolder(repoRoot)` reads the holder from `/proc/locks`. A foreground `run` that finds it held exits 1 with `another Captain is driving this repo (pid N)`. The unit waits for it, and `start` and `captain.start` refuse while a foreground run holds it.

Verification:
- `bun run check`: typecheck, lint, line guard, `bun run check:kernel` (`bend PROOF.bend --verdict`, kernel rebuild diff, broken-kernel mutants), build.
- `bun run test` (including every `laws/*.laws.ts` rule proven and its mutant refuted), and `bun run test:herdr` for the isolated live run with fake workers in a transient `systemd-run --user` unit.
- `systemd-analyze --user verify` on the generated unit.
- Dogfood: one real mission on this repo, reviewed by you.

Non-code behavior:
- systemd user template unit `pi-fabric-captain@<repo>.service`, Linux only, running from a release snapshot in `~/.local/share/pi-fabric-captain/releases/`.
- Optional `~/.config/pi-fabric-captain/env`, maintained by you and never written by Captain.
- Omarchy: `omarchy-notification-send` (falls back to `notify-send`); the bar plugin is installed only by `/captain omarchy install`.
- pi-fabric's daemon exits after 120 s idle. `hc --keep` resumes only programs that advertise a resume command: `pi` does, `agy` probably doesn't.
- Provider rate limits through cliproxyapi; those models report $0 cost.
- A paused mission (by you or a cap) starts no worker, but Captain still merges passing slices and rebases a conflicted slice branch, as the merge did before.
