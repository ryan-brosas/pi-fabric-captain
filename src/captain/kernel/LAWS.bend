import Base
import ./SPEC.bend as Spec
import ./main.bend as K

# LAWS.bend: what the Captain kernel must always do.
# Owner: you. Agents and Captain workers never edit this file; a slice that does escalates.
# PROOF.bend proves every law below; `bend PROOF.bend --verdict` must print ALL PROOFS CHECK.

# ---- Caps ----

# Pre-flight passes only when both the token cap and the minute cap are set.
law caps_rule:
  for t: Spec.Meter
  for m: Spec.Meter
  {K.caps_set(t, m) == (Spec.is_on(t) && Spec.is_on(m)) : Bool}

# A worker may start exactly when every meter still has room under its cap.
law start_rule:
  for t: Spec.Meter
  for m: Spec.Meter
  for d: Spec.Meter
  {K.may_start(t, m, d) == (Spec.room(t) && Spec.room(m) && Spec.room(d)) : Bool}

# Headline: at or past the token cap, nothing new starts.
law no_start_at_token_cap:
  for s: Nat
  for c: Nat
  for g: Nat
  for m: Spec.Meter
  for d: Spec.Meter
  for e: {(s < c : Nat) == False{} : Bool}
  {K.may_start(Spec.On{s, c, g}, m, d) == False{} : Bool}

# Running workers are stopped exactly when some meter reaches cap plus grace.
law stop_rule:
  for t: Spec.Meter
  for m: Spec.Meter
  for d: Spec.Meter
  {K.must_stop(t, m, d) == (Spec.over(t) || Spec.over(m) || Spec.over(d)) : Bool}

# Grace is a whole percent of the cap, rounded down.
law grace_rule:
  for c: Nat
  for p: Nat
  {K.grace_for(c, p) == ((c * p : Nat) / 100n : Nat) : Nat}

# ---- Slots and leases ----

# A worker takes a slot exactly when the pool has one free.
law slot_rule:
  for live: Nat
  for cap: Nat
  {K.may_take_slot(live, cap) == (live < cap : Nat) : Bool}

# A lease expires exactly when its last heartbeat is ttl or more in the past.
law lease_rule:
  for now: Nat
  for beat: Nat
  for ttl: Nat
  {K.lease_expired(now, beat, ttl) == ((beat + ttl : Nat) <= now : Nat) : Bool}

# ---- Git refs ----

# Captain writes only its own refs: the integration branch and slice branches.
law ref_rule:
  for r: Spec.Ref
  {K.may_write(r) == Spec.captain_ref(r) : Bool}

# Headline: Captain never writes main.
law never_writes_main:
  {K.may_write(Spec.Main{}) == False{} : Bool}

# A passing slice merges into the integration branch.
law target_rule:
  {K.merge_target() == Spec.Integration{} : Spec.Ref}

# ---- Reviews and merging ----

# The lens table in SPEC.bend decides which lenses a diff needs.
law lens_rule:
  for r: Spec.Risk
  for l: Spec.Lens
  {K.lens_required(r, l) == Spec.required(r, l) : Bool}

# A slice merges exactly when: verify passed clean at the live head, the diff is not too big,
# you approved any law-file edits, and every required lens passed on this exact change.
law merge_rule:
  for r: Spec.Risk
  for v: Spec.Verify
  for rs: List<&2, Spec.Review>
  for a: Bool
  {K.may_merge(r, v, rs, a) == Spec.merge_ok(r, v, rs, a) : Bool}

# Headline: no merge without a passing, clean verify at the live head.
law no_merge_unverified:
  for r: Spec.Risk
  for v: Spec.Verify
  for rs: List<&2, Spec.Review>
  for a: Bool
  for e: {Spec.verified(v) == False{} : Bool}
  {K.may_merge(r, v, rs, a) == False{} : Bool}

# Headline: a diff over 300 lines never merges.
law no_merge_too_big:
  for r: Spec.Risk
  for v: Spec.Verify
  for rs: List<&2, Spec.Review>
  for a: Bool
  for e: {Spec.too_big(r) == True{} : Bool}
  {K.may_merge(r, v, rs, a) == False{} : Bool}

# ---- Failures ----

# A hard failure escalates; otherwise the judge proposes and the retry cap, the split depth and the budget decide.
law failure_rule:
  for c: Spec.Cause
  for j: Spec.Judge
  for n: Nat
  for max_n: Nat
  for depth: Nat
  for max_depth: Nat
  for budget: Bool
  {K.after_failure(c, j, n, max_n, depth, max_depth, budget) == Spec.next_after(c, j, n, max_n, depth, max_depth, budget) : Spec.Next}

# Headline: a malformed or refused judge answer escalates.
law malformed_escalates:
  for c: Spec.Cause
  for n: Nat
  for max_n: Nat
  for depth: Nat
  for max_depth: Nat
  for budget: Bool
  {K.after_failure(c, Spec.JudgeMalformed{}, n, max_n, depth, max_depth, budget) == Spec.Escalate{} : Spec.Next}

# Headline: once retries reach the cap, a retry answer escalates instead.
law no_retry_at_cap:
  for c: Spec.Cause
  for n: Nat
  for max_n: Nat
  for depth: Nat
  for max_depth: Nat
  for budget: Bool
  for e: {(n < max_n : Nat) == False{} : Bool}
  {K.after_failure(c, Spec.JudgeRetry{}, n, max_n, depth, max_depth, budget) == Spec.Escalate{} : Spec.Next}

# Headline: a failed security review goes to you, whatever the judge answers.
law security_failure_escalates:
  for j: Spec.Judge
  for n: Nat
  for max_n: Nat
  for depth: Nat
  for max_depth: Nat
  for budget: Bool
  {K.after_failure(Spec.ReviewFailed{Spec.SecurityReviewer{}}, j, n, max_n, depth, max_depth, budget) == Spec.Escalate{} : Spec.Next}

# Headline: a failed law-guard review goes to you, whatever the judge answers.
law law_guard_failure_escalates:
  for j: Spec.Judge
  for n: Nat
  for max_n: Nat
  for depth: Nat
  for max_depth: Nat
  for budget: Bool
  {K.after_failure(Spec.ReviewFailed{Spec.LawGuard{}}, j, n, max_n, depth, max_depth, budget) == Spec.Escalate{} : Spec.Next}

# Headline: a failed bend-prover review goes to you, whatever the judge answers.
law bend_prover_failure_escalates:
  for j: Spec.Judge
  for n: Nat
  for max_n: Nat
  for depth: Nat
  for max_depth: Nat
  for budget: Bool
  {K.after_failure(Spec.ReviewFailed{Spec.BendProver{}}, j, n, max_n, depth, max_depth, budget) == Spec.Escalate{} : Spec.Next}

# A clean rebase re-runs verify; a conflicted one goes back to a builder.
law conflict_rule:
  for c: Bool
  {K.after_conflict(c) == Spec.rebase(c) : Spec.Rebase}

# ---- Mission end ----

# Cleanup happens only after main contains the work, or after a confirmed discard.
law cleanup_rule:
  for a: Spec.Landing
  for contained: Bool
  {K.may_clean_up(a, contained) == Spec.clean_up_ok(a, contained) : Bool}

# Headline: "Landed" deletes nothing until main really contains the integration SHA.
law landed_needs_main:
  {K.may_clean_up(Spec.Landed{}, False{}) == False{} : Bool}
