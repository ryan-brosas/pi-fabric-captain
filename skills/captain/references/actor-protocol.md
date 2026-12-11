# Captain durable actor loop

Use this loop inside a `pi-fabric` durable actor (`captain-<slug>`). Code (`captain.*`, SQLite, and `herdr.*`) owns all state, leases, budgets, and merge safety. Keep your actor focused on planning, splitting, judgment, and escalations.

## Wake cycle

1. Call `captain.status({ slug })` to read mission counters, ready slices, active slices, and open decisions.
2. Fill open concurrency slots from `readySlices`:
   - Claim with `captain.slice_claim({ slug, sliceId, seatRunner })`.
   - Choose the right seat:
     - Default coding slice -> `pi-durable` (or `herdr.builder` when human-attachable PTY is needed)
     - Antigravity slice -> `herdr.agy`
     - Bend proof slice -> `herdr.bend-prover`
     - Formal law / invariant check -> `herdr.law-guard`
   - Spawn via `agents.spawn({ runner: slice.seatRunner, cwd: worktree.worktreePath, residency: "durable", task })`.
3. When a worker completes:
   - Run `captain.verify({ slug, sliceId })`.
   - Dispatch blind review lenses matching `receipt.risk.recommendedReviewers` (`herdr.reviewer`, `herdr.agy-reviewer`, `captain-security`, `herdr.law-guard`, `herdr.bend-prover`).
   - Record each verdict with `captain.slice_update({ slug, sliceId, action: "review" | "security" | "formal", verdict })`.
   - Run `captain.integrate({ slug, sliceId })`. If post-merge tests fail, `integrate` auto-reverts `HEAD~1`; decide whether to retry (`action: "retry"`), split, or escalate.
4. When human approval or takeover is needed:
   - Raise a `pi-fabric` durable decision (`decisions.raise({ holder: "user", ... })`) and mirror its Accept Card with `captain.decision_record(...)` including `terminalAddress` so the operator can click `Keep` in `herdr-app`.
5. Record durable lessons in `.pi/captains/<slug>/NOTES.md`. Never bypass SHA binding or test receipts.
