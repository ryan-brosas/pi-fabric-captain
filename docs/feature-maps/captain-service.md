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
- `start` checks the proofs once before it writes anything (Q49 B, 4.6b, `src/captain/service/proof-preflight.ts`). At `captain/<slug>/integration`, or the base branch when that doesn't exist yet, it pins bend, Lean, gdp-wired and the toolchain each law file's language needs (`LAW_TOOLCHAINS`: `go`, `cargo`/`rustc`, `python3`, ...) into the unit's `PATH` and probes them. It then runs `checkProofs` on every law file and `PROOF.bend` in a `git clone --shared` in a temp folder, with the unit's `PATH` and 4.6's limits. It also names laws gdp-wired 0.66.0 can't read where they sit (Go `_test.go`/`_spec.go`, nested Rust modules: move the law) and Python or Go law files that start with a UTF-8 BOM, which gdp-wired's reader can't parse (N10: save it without the BOM). Each problem is one line of the `start <slug> refused:` list (`tool-missing`, `proof-fails` with the failing check's log in `$TMPDIR/captain-proof-preflight-*/logs`, `law-unread`, `law-bom`), and nothing is written. A repo with neither skips it all. Other environment variables (`JAVA_HOME`, `GOFLAGS`, the env file's) come from the caller, not the unit, so they can still differ.
- Verify's `<drive>/proof-base/<slice>` checkouts (4.6) are swept when a crashed or killed driver left them (N4, `src/captain/proof-base.ts`). `start` sweeps its mission's folder in the same locked section as its worktree moves, and takes the lock for it when it has no moves. Every `run` sweeps every mission's folder right after it takes the lock. Nothing sweeps while another process holds the lock.
- Holds the repo's driver lock, `<repo>/.pi/captains/driver.lock` (`src/captain/service/driver-lock.ts`), from its first step until it exits (4.5d). The lock is an exclusive SQLite lock, and the OS drops it when the process dies, SIGKILL included. The holder writes `driver.json` (pid, unit or not, slug) beside it, and `driverHolder(repoRoot)` reads the holder from `/proc/locks`. A foreground `run` that finds it held exits 1 with `another Captain is driving this repo (pid N)`. `runMission` and `driveMissions` take the lock themselves when their process doesn't hold it, and throw that line when another process does. A second loop running at the same time in one process throws `a step loop in this process (pid N) is already driving this repo`. `runStep` is unlocked. The unit waits for the lock. `start` and `captain.start` go ahead beside a manual run (Q48): they mark the mission, start the unit, which waits, and print `the service will start driving <slug> when the manual run (pid N) ends.` While another process holds the lock, start moves no half-made worktree, because the holder owns them. Start holds the lock itself while it moves them, so a manual run started then is refused with start's pid. It releases the lock before systemctl. A `driver.json` that still lags reads as `another Captain (pid N)`, since it may be the unit. A card answer or resume starts the unit too (`systemdWake`). Its reason says who drives the mission: the manual run when it is the same mission, or else the service once that run ends. The note follows `serviceDrive`, the rule behind `unfinishedMissions`: a mission not started yet gets `run start <slug> to have the service drive it`, one whose slices are all done gets `every slice of <slug> is done, so the service has nothing left to drive`, and a completed or aborted one gets `mission <slug> has ended, so the service has nothing left to drive`. A throw after a take (a full disk while writing `driver.json`, say) releases the lock before it reaches the caller, so a failed `captain.start` never leaves Pi holding it. A driver.lock that can't be opened fails with `can't take the driver lock <file>: <cause>; make sure this user can read and write it and its folder`. When a manual run ends (finished, failed or Ctrl-C), a waiting unit also drives that run's mission if it is unfinished: its worker records count as started (4.5c). Pi passes a 50 ms settle (`PI_SETTLE_MS`) to `driverHolder`. `CAPTAIN_DEBUG_DRIVER_LOCK=1` logs the /proc/locks lines when `driverHolder` finds driver.lock with no holder.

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
