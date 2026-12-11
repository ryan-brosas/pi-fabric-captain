# Step 4: the Captain service (plan)

Goal: ship v0.2, an unattended Captain service that is the only driver of a repo's missions (spec: `.scratch/v0.2-unattended-captain.md`, build order step 4).
Status: plan, awaiting go. Untracked; delete when step 6 passes.

## What changes

A code-driven step runs each mission: it claims ready slices, starts `hc` workers, settles them, verifies, runs the required review lenses, merges into `captain/<slug>/integration` through the kernel, and opens an Accept Card whenever it stops. A systemd user unit per repo runs it unattended.

## PRs in landing order

```
main
 └─ #2 step 3 clean break (v0.2/m3-clean-break)
     └─ 4.1 tracer: one mission end to end, foreground
         ├─ 4.2 failures, judge, Accept Cards, notifications   (parallel)
         ├─ 4.3 caps metering and the machine slot pool        (parallel)
         ├─ 4.4 rebase path and mission end                    (parallel)
         └─ 4.5 systemd service, pre-flight, start from Pi     (parallel)
             └─ step 5 live test (needs 4.2-4.5)
                 └─ step 6 dogfood (HITL)
```

Each PR branches from the one it waits on, builds in its own `git worktree`, gets a fresh read-only review, Codex review, and merges with a merge commit after your go.

## Durable calls (hold across PRs)

- The step is a pure function from a snapshot (mission, slices, live workers, receipts, reviews, spend, now) to a list of effects (claim, start worker, stop worker, verify, record review, merge, open card, release, record spend). A thin runner executes effects. Every decision inside comes from `kernel.ts`.
- The step runs fixed phases in order: settle workers, handle failures, meter, claim, review, merge, end. Each phase is its own module, so 4.2-4.4 touch different files and one small phase list.
- Each step appends one JSONL line per effect to `.pi/captains/<slug>/trace.jsonl`. `gdp-wired/trace` checks the law files against it (step 5).
- Worker hosts sit behind one interface: `hc` for builders and reviewers, `pi-fabric -p --mode json` for judges. Tests use fakes.
- Captain never writes outside `captain/<slug>/*`, never pushes, never touches `main`.

## 4.1 Tracer: one mission end to end (AFK)

Shape pick (two shapes sketched): **A**, a pure `decide(snapshot) -> effects` plus a thin runner, over **B**, an async step that calls the store and hosts directly. A lets `rule.compare` check the step against the law files, makes offline tests table tests, and matches the kernel (pure). B is shorter but untestable without fakes for every call.

Data shapes (names may change in code; meanings hold):

- `Role = "builder" | Lens`.
- `WorkerRecord` (new `workers` table in the unreleased schema v2): `id`, `missionSlug`, `sliceId`, `role`, `terminal`, `reportPath`, `patchId` (reviewers: the change they review), `startedAt`, `endedAt`, `outcome` (`completed | failed | blocked | null`), `verdict` (`pass | fail | null`), `summary`.
- `Observation`: per unsettled worker, either still running or settled with `outcome`, `verdict`, `summary`. Built from `report.json` plus terminal state by the existing dual-condition rule.
- `Snapshot`: `mission`, `slices`, unsettled `workers`, their `observations`, `now`.
- `Effect`: `settle`, `claim`, `startWorker`, `verify`, `merge`, `block`. `block` is the tracer's stand-in for failure handling; 4.2 replaces it with the judge and an Accept Card.
- Phases inside `decide`, in order: settle, (failures: 4.2), (meter: 4.3), claim, review, merge, (end: 4.4).
- Review receipts: `report.json` gains `verdict: "pass" | "fail"`. A reviewer passes only with `status: "completed"` and `verdict: "pass"`; anything else is a fail (fail closed).
- Trace: one JSONL line per applied effect in `<driveDir>/trace.jsonl`: `at`, `step`, `effect`, `result`.

PR #2 adds a generic spawn fence: `herdr.*` runners refuse any cwd at or below a `.herdr-spawn-fence` file, and Captain writes one in `.pi/captains/`. So 4.1b's `hc` worker host must drive `HerdrClient` directly, never through `createHerdrHostedRunner`.

Build split (child turn cap is 40): **4.1a** step core, store table, runner, trace, offline tests with a fake host. **4.1b** `hc` worker host, `pi-fabric-captain run` CLI, live isolated test, speed check.


- [ ] Prereq: #2 merged; sketch two step shapes read-only (effects list vs direct calls) and pick
- [ ] `pi-fabric-captain run <repo> <slug>` runs steps in the foreground until the mission has nothing to do
- [ ] Claim via `kernel.mayStart`, start the builder template with `hc run --bg --keep --label mission=<slug> --label slice=<id>`, settle on `report.json` plus terminal state (v0.1 rule)
- [ ] Verify, start one reviewer per required lens from the lens table, record reviews with patch-id, merge via `kernel.mayMerge`
- [ ] Trace JSONL written
- [ ] Offline: step tests against fake `hc`; two independent slices and one dependent slice merge in order
- [ ] Live: isolated `HC_SESSION` and `XDG_*`, toy repo, fake templates that commit and write `report.json`; two slices merged, `main` SHA unchanged
- [ ] Speed: one step on a 20-slice mission with fake hosts spends under 50 ms in Captain's own work (store reads, deciding, trace); the full step time, including git, is printed but not checked (Q34 A: on CI, git alone took over 500 ms in some steps)

## 4.2 Failures, judge, Accept Cards, notifications (AFK, one HITL box)

- [ ] Judge host: `pi-fabric -p --mode json`; malformed, refused or missing answer means `escalate`; judge runs count toward caps (4.2a: host, escalation and `judge_runs` rows done; the prompt goes by `@file`, and a judge past its timeout gets SIGTERM then SIGKILL to its process group after 5 s; metering them is 4.3)
- [x] `kernel.afterFailure` with cause: retry back to pending, split up to depth 2, escalate; security and formal review failures always escalate. A split slice is done once all its parts merge and failed once any part fails (dependants and the CLI read this), and a part's globs must sit inside the slice's
- [ ] Accept Cards in Captain's `decisions` table (Q43, ADR 0007); every blocked slice has an open card after a step; `pi-fabric-captain cards list/answer` (4.2b); a Pi session with Captain mirrors open cards into `/fabric decisions` and writes answers back, and `/captain` and herdr-app answer cards (4.2c)
- [ ] Law-edit card: answering it sets `lawEditsApproved` for that slice and patch-id only
- [x] Missing lens template escalates
- [ ] Notify command as an argv list; default `omarchy-notification-send -u critical --sticky` with **Open** (`omarchy-launch-terminal-herdr`) and **Keep** actions, fallback `notify-send`; a failing command is logged and the step continues
- [ ] Pi keeps pause and resume (`captain.pause`, `captain.resume`); the service reads them
- [ ] HITL QA: you see one card notification and click Open and Keep once

## 4.3 Caps metering and the machine slot pool (AFK)

- [x] Prereq: settle the deferred question with an isolated test: does `hc run` pass the caller's environment (`PI_CODING_AGENT_SESSION_DIR`) to template terminals? If not, herdr `pi` workers count toward minutes only, and the spec's Deferred note stays
  - Answer (4.3a, 2026-12-11, `hc 0.1.23`): **no**. Scratch `HC_SESSION` and `XDG_*`; `hc server start` with `PROBE=server`, then two `hc run --bg probe` calls with `PROBE=caller1`/`caller2` and their own `PI_CODING_AGENT_SESSION_DIR`. Both template terminals printed `server|<server's session dir>`: a terminal gets the core's environment from `hc server start`, never the caller's. So herdr `pi` workers count toward minutes only, and the spec's Deferred note stays. Script: `test/probes/hc-env-probe.sh` (manual; scratch `hc` core).
- [ ] Worker-seconds per running worker per step; tokens from Fabric's ledger (judges) and `pi` session logs; `agy` counts 0 tokens
  - 4.3a done: meter phase `src/captain/step/meter.ts` charges whole seconds since `startedAt` and running token totals from `TokenSource`s (`src/captain/step/tokens.ts`); per-worker totals in `worker_meter` (`src/captain/store-meter.ts`). No `pi` session-log source (prereq: no). Left for 4.2a: a judge `TokenSource` over Fabric's ledger, passed as `StepOptions.tokenSources`. Tests: `test/captain-meter.test.ts`.
  - 4.3a fixes: a settled worker's tokens stay pending (`worker_meter.tokens_final`) and are read again each step until one read succeeds; each source read times out after `TOKEN_READ_TIMEOUT_MS` (10 s) and counts as failed; failed reads are recorded as event `meter.token_error` and printed by `run`, error text cut to 200 characters. Schema v4 (any schema change bumps `SCHEMA_VERSION`; guard `test/captain-schema.test.ts`).
  - 4.3a fix 2: caps fail closed: after `TOKEN_READ_FAILURE_LIMIT` (5) failed reads in a row of a settled worker (`worker_meter.token_failures`), the active mission pauses (cause `caps`, reason `token source <names> failed 5 times for worker <id>; caps can't be enforced`) and starts nothing that step; a paused mission stops reading that worker; a resumed one reads it once more (another failure pauses again). The kernel's cap gate is unchanged: unknown tokens can't be a kernel input without a SPEC change, so the meter phase also closes `canStart`. Each source read gets an `AbortSignal`, aborted at the timeout (sources must honor it), and a source holds at most one read: while one runs, later steps skip it and count the skip as a failure.
- [ ] At a cap no new worker starts; running workers stop at cap plus grace (`kernel.mustStop`); mission pauses with a "raise the cap or end the mission" card
  - 4.3a done: `kernel.mayStart` gates starts on post-meter spend; at a cap an active mission gets a `pause` effect (`status = paused`, `store.meter.lastPause(slug)` → `{ cause: "caps", reason: "Cap reached: …" }`, event `mission.paused`); at cap plus grace every live worker gets `stopWorker`. A paused mission starts nothing. Left for 4.3b: the card that reads `lastPause` and resumes.
  - Known (4.3a, not fixed): at cap plus grace a live worker with no terminal (none recorded, none found by label) is not stopped; it keeps spending until the host reports it settled. Holds the "one observation" law only while the host attaches terminals. (A token source that never succeeds now pauses the mission: fix 2.) Resume is 4.3b's card; no store call resumes a mission yet.
- [ ] Slot pool in `~/.local/state/pi-fabric-captain/slots.sqlite`, default 8; heartbeat leases via `kernel.mayTakeSlot` and `kernel.leaseExpired`; waiting time is not worker-minutes
- [ ] Offline: spend never passes cap + grace + one observation across a randomized run; live workers never exceed slots
  - 4.3a done: `spend never passes cap + grace + one observation across a randomized run` (24 seeds, per-step law). Slots: 4.3b.

## 4.4 Rebase path and mission end (AFK)

- [x] A finished slice that conflicts with the integration branch goes through `kernel.afterConflict`: clean rebase re-verifies and keeps reviews whose patch-id still matches; a conflicted rebase aborts and sends a builder once, then full verify and new reviews (4.4a: `test/captain-rebase.test.ts`; a second conflicted rebase blocks with a `lastError` starting `Rebase conflict:`, see `isRebaseConflict` for the 4.2b card phase)
  - 4.4a review fixes (`test/captain-rebase-fixes.test.ts`): a rebuild takes the scope lease like a claim and waits while an overlapping slice is in progress; `recoverRebase` aborts only the slice's own rebase (`head-name`) in a worktree whose realpath is under `<driveDir>/worktrees`; an abort that can't clear blocks with the mark set; a slice reopened with the mark set gets a `recover` effect before any builder, and the runner refuses a builder while the mark is set; conflict file names are stripped of control characters and capped (20 names, 200 chars, "and N more"); every git call in `git-rebase.ts` and the `merge-tree` probe run with `core.fsmonitor=false`, and the rebase adds `--no-rebase-merges`; a clean rebase that leaves no commits blocks with "the slice's changes are already on the integration branch".
  - 4.4a fix-review fixes (`test/captain-rebase-wait.test.ts`): a completed slice whose last rebase conflicted on the current integration head (`rebases.conflict_onto`), with a rebuild left, waits instead of merging and rebasing again while an overlapping slice is in progress, so the step is idle and `runMission` waits `intervalMs`; it retries when the lease frees or the integration head moves. Such a slice also holds its scope against pending slices, so it gets the lease first. Tests pin the worktrees-root separator, the `refKind`/`mayWrite` check in `recoverSliceRebase`, hooks off on `rebase --abort`, `rebase-apply` in the head-name lookup, stripping U+202E-style format characters, and `--no-rebase-merges`; `core.fsmonitor=false` on `merge-tree` can't matter (comment at `mergeConflicts`). Tables this slice adds: `rebases` (schema bump left to the coordinator at merge).
  - 4.4a Codex fixes (PR #8): the `merge-tree` probe runs with an explicit 4 MiB `maxBuffer` (`MERGE_TREE_MAX_BUFFER`), and output past it reports a conflict in the names read so far, not a probe error (a clean merge prints only a tree id); git calls in `git-rebase.ts` get a 64 MiB `maxBuffer`. Test: `mergeConflicts reports a conflict, not an error, when the conflicted names pass its output cap`. `MAX_REBUILDS` stays TypeScript for v0.2 (Q37 = A, comment at the constant); `afterConflict` still decides reverify vs rebuild.
  - v0.3 card: move the rebuild limit (`MAX_REBUILDS`) into SPEC.bend with the user, so the kernel decides when a rebuild becomes a block.
- [ ] Mission end: every slice merged or dropped-and-accepted, then a final full verify on the integration head
- [ ] Ready-to-land card: per-slice summary, spend against caps, proof results, integration SHA, diffstat from `main`, the exact `git merge` command
- [ ] Landed checks `git merge-base --is-ancestor <sha> main` (`kernel.mayCleanUp`), then removes the worktree and `captain/<slug>/*` branches and archives; Discard needs a second confirmation; Keep leaves everything; ending early keeps branches

> 4.1b note: since `29413ef`, `CaptainStore` writes `.pi/captains/.herdr-spawn-fence`, and every `herdr.*` Fabric runner refuses a cwd at or below it. The Captain `hc` host must drive `hc` through `HerdrClient` directly, not through `getAgentRunner("herdr.*")`. Its `observe` must find a worker with no terminal by its `worker: <id>` label, or report it settled failed (contract from `b5f63a8`).

> Carried from the 4.1a re-review (nits, not fixed): a post-merge revert ends `blocked` with `lastError`, not `reverted` (4.2 must tell them apart); `consume` writes the Capy Drive snapshot inside its transaction, so a rollback can leave a stale snapshot until the next write (4.2); the trace can miss a line when the process dies between apply and append, and skipped effects get `ok:false` lines (step 5 trace checker); readiness repeats part of the kernel review rule, but `integrateSlice` still gates every merge through `mayMerge`.

> Carried from the 4.1b review (not fixed): kill a worker that settles while its terminal is still live (OSC `blocked` or `error`) before 4.2 retries a slice, or the old builder can still write into the worktree; an `hc` call that always fails keeps that worker `running` until 4.3 minute caps stop it; the host ignores `readOnly` (the merge gate re-checks HEAD and patch-id, so a reviewer commit blocks rather than merges); a SIGINT during `git merge` in the integration worktree is not verified (4.5, step 5); the live test runs `src/cli.ts` under bun, not `dist/cli.js` under node.

> Carried from the PR #3 security review (not fixed): any worker can overwrite another worker's `report.json` (all run as one user), so a builder could forge a reviewer's `verdict: pass`; bind receipts to the reviewer before 4.2 relies on them. Check at start that `driveDir`, `integrationDir` and worktree paths sit under `.pi/captains/<slug>` (4.5 pre-flight; the integration branch is already derived from the slug). Cap `report.json` reads (a symlink to `/dev/zero` exhausts memory) and read it once per observe. Terminal names truncate to 32 characters, so two workers can collide and fail to start. Verify and post-merge commands come from worker-editable `package.json` and `WORKFLOW.md`; document it in 4.2 or 4.3.

> Carried from the PR #3 code review (not fixed): a crash during `git worktree add` can leave a non-empty folder with no `.git`, or a `.git` with a half-done checkout, and the slice blocks until a human cleans it (stale registrations are now pruned); recover it in the 4.5 pre-flight. `HcWorkerHost.observe` treats any error as `running`, so a bug reads like an `hc` outage; narrow the catch to `hc` call errors. A reviewer that settles after its slice blocked or merged still records an unused review; 4.2 retries should discard it.

> Carried from the 4.4a reviews (not fixed): filters and merge drivers from repo config still run in Captain's rebase and merge (documented at `REBASE`). 4.2's retry of a blocked slice gets the `recover` effect for free through `buildPhase`.

## 4.5 systemd service, pre-flight, start from Pi (AFK, one HITL box)

- [ ] `pi-fabric-captain start <repo> <slug>`, `/captain start <slug>`, `captain.start` (4.5a: the CLI `start` is done in `src/captain/service/start.ts`; `/captain start` and `captain.start` are 4.5b)
- [x] Pre-flight refuses: cyclic graph, slice without scope, token or minute cap unset, not Linux, git older than 2.41 (patch-id must count whitespace and file modes), a tool that fails inside the exact unit environment (`systemd-run --user --wait`), unit code inside the mission repo (4.5a fix: each tool has its own probe argv, `bend --help` since Bend 2.0.41 exits 1 on `--version`; in-repo code is refused before any probe; also refuses a completed or aborted mission, a repo path that is not the mission's stored root, and a `.pi` that resolves outside the repo)
- [x] Unit `pi-fabric-captain@<repo>.service`: pinned absolute tool paths in a fixed `PATH` (`bend` only when the repo has `PROOF.bend`), `EnvironmentFile=-~/.config/pi-fabric-captain/env`, runs from `~/.local/share/pi-fabric-captain/releases/<git-sha>/` (4.5a fix: the release id is `<sha>[-dirty]-<hash of dist/ and package.json>`; `lean` from `~/.elan/bin` is pinned and probed with `bend`; `Restart=on-failure` with `RestartPreventExitStatus=1 3` (1 blocked, 3 paused at a 4.3 cap, which prints the pause reason), crashes exit 2; `$` is `$$` in `ExecStart`; unit name and `ExecStart` use the repo's realpath; release snapshot and worktree recovery run only after confirmation, and recovery is skipped while the unit is active; second fix: start asks, or needs `--yes`, whenever recovery would move a worktree, even under an unchanged unit; an active unit whose text changed is stopped, recovered, then started; recovery runs the pinned git; `StartLimitIntervalSec=30min` and `StartLimitBurst=5` stop a repeating error that `RestartSec=30` would restart forever; the executable path keeps `$` as is; `bun run build` stamps `dist/build-stamp.json` with the source SHA and a dirty flag, the release id uses it, and start refuses a `dist/` with no stamp or one built from another commit than HEAD (fails closed); the content hash frames type and length. Not fixed here: a crash before `installCrashExit` (an import or load error) exits 1 and is read as blocked, so it doesn't restart; it is deterministic, so this is accepted. Should-fix 5 closed by 4.3a: a paused mission starts no worker; `run` on it exits 3 and the unit does not restart it (test in `captain-run.test.ts`))
- [ ] First start shows the unit and asks; non-interactive needs `--yes`; the unit disables itself when no missions remain (4.5a: show, ask and `--yes` are done and tested; self-disable is 4.5b)
- [ ] Step runs on start, on worker finish, and on a 60 s timer; Captain starts or keeps the pi-fabric daemon alive
- [ ] After restart: re-read git state and `report.json` before trusting a resumed worker; a worker `hc --keep` can't resume is a failed attempt
- [x] `systemd-analyze --user verify` passes on the generated unit; pre-flight refusal tests for each rule
- [ ] HITL QA: you confirm the first-start unit prompt reads right

> 4.6 note (Q46 A): when a slice touches any file in a language gdp-wired reads (added, edited, deleted or renamed), verify runs one `gdp-wired check` on every file holding a law at the verified commit, not only changed ones; a change that touches no such file plans none (`planProofs`, `test/captain-law-reach.test.ts`).

> 4.6b (Q49 B): `start` runs the proof checks once at the base before it writes anything. It pins bend, Lean, gdp-wired and each law language's toolchain into the unit, runs `checkProofs` on every law file and `PROOF.bend` with the unit's `PATH`, and names laws gdp-wired can't read (Go test or spec files, nested Rust modules) and Python or Go law files with a BOM (N10). Each problem is one refusal line (`src/captain/service/proof-preflight.ts`, `test/captain-proof-preflight.test.ts`). Start, under the driver lock it holds for its moves, and the unit at boot, after it takes the lock, sweep stale `<drive>/proof-base/` checkouts (N4, `src/captain/proof-base.ts`). A bend failure with no `Location:` name is keyed by its `-->` place, and one with neither is never excused (N16); the reason says `at <name>` (N17). Q51 A: `captain.resume` and `/captain resume` re-run the tool part (unit's `PATH`, probes, no proof check) and refuse with `resume <slug> refused:`; card answers don't (`src/captain/service/resume-check.ts`). Q52 A: no override; at the integration branch the refusal names its worktree and says commit there or merge from the base (Q56 A). Q53 A, Q55 A: the check's environment is what the probes' transient unit prints with `env -0` (`src/captain/service/unit-env.ts`); Captain parses no env file. Still open: the `./captain` export of `verifySlice`/`runStep` (N15), E2BIG past ~15k law files, submodules, and the start.ts realpath exemption.

## Step 5 and step 6

- Step 5 (AFK): extend `bun run test:herdr` per spec Proof 2 (transient unit, killed worker resumed, cap then grace then stop then card and notification, malformed judge answer escalates), plus `rule.compare` and `gdp-wired/trace` conformance.
- Step 6 (HITL): the default dogfood mission in the spec, started from Pi, at least 2 hours while you're away. You review the integration branch.

## Not yet proven

- Token counts for herdr `pi` workers (4.3 prereq).
- `agy` resume after reboot (assumed not; treated as a failed attempt).
