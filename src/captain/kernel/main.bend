import Base
import ./SPEC.bend as Spec

# main.bend: the Captain kernel. Compiled to kernel.mjs and called by the Captain service.
# Agent-owned. PROOF.bend proves it against LAWS.bend.
# After an edit: `bun run build:kernel`, then `bun run check:kernel`.

# ---- Caps ----

def set(m: Spec.Meter) -> Bool:
  match m:
    case Spec.Off{}:
      False{}
    case Spec.On{spent, cap, grace}:
      True{}

def room(m: Spec.Meter) -> Bool:
  match m:
    case Spec.Off{}:
      True{}
    case Spec.On{spent, cap, grace}:
      (spent < cap : Nat)

def over(m: Spec.Meter) -> Bool:
  match m:
    case Spec.Off{}:
      False{}
    case Spec.On{spent, cap, grace}:
      ((cap + grace : Nat) <= spent : Nat)

# Pre-flight: the token and minute caps are both set.
def caps_set(t: Spec.Meter, m: Spec.Meter) -> Bool:
  set(t) && set(m)

# A new builder, reviewer or judge may start (tokens, minutes, dollars).
def may_start(t: Spec.Meter, m: Spec.Meter, d: Spec.Meter) -> Bool:
  room(t) && room(m) && room(d)

# A worker may start this step. read_failed: a token read failed this step, so the token spend
# is unknown. With a token cap that blocks the start; with no token cap there is nothing to protect.
def may_start_read(+t: Spec.Meter, m: Spec.Meter, d: Spec.Meter, read_failed: Bool) -> Bool:
  may_start(t, m, d) && Bool.not(set(t) && read_failed)

# A worker whose token reads keep failing pauses the mission, only when it has a token cap.
# blind: some worker reached the failed-read limit this step.
def blind_pause(t: Spec.Meter, blind: Bool) -> Bool:
  set(t) && blind

# Running workers must be hard-stopped now.
def must_stop(t: Spec.Meter, m: Spec.Meter, d: Spec.Meter) -> Bool:
  over(t) || over(m) || over(d)

# The grace allowance for a cap, as a whole percent of it.
def grace_for(cap: Nat, percent: Nat) -> Nat:
  ((cap * percent : Nat) / 100n : Nat)

# ---- Slots and leases ----

# A worker may lease a slot from the machine pool.
def may_take_slot(live: Nat, cap: Nat) -> Bool:
  (live < cap : Nat)

# A slot or driver lease has expired.
def lease_expired(now: Nat, beat: Nat, ttl: Nat) -> Bool:
  ((beat + ttl : Nat) <= now : Nat)

# ---- Git refs ----

# Captain may write this git ref.
def may_write(r: Spec.Ref) -> Bool:
  match r:
    case Spec.Main{}:
      False{}
    case Spec.Integration{}:
      True{}
    case Spec.SliceBranch{}:
      True{}
    case Spec.Other{}:
      False{}

# Where a passing slice merges.
def merge_target() -> Spec.Ref:
  Spec.Integration{}

# ---- Reviews and merging ----

def lens_for(l: Spec.Lens, lines: Nat, security: Bool, stateful: Bool, bend: Bool) -> Bool:
  match l:
    case Spec.Reviewer{}:
      True{}
    case Spec.AgyReviewer{}:
      (80n < lines : Nat)
    case Spec.SecurityReviewer{}:
      security
    case Spec.LawGuard{}:
      stateful
    case Spec.BendProver{}:
      bend

# This diff needs this lens.
def lens_required(r: Spec.Risk, l: Spec.Lens) -> Bool:
  match r:
    case Spec.Risk{lines, security, stateful, bend, laws}:
      lens_for(l, lines, security, stateful, bend)

def same_lens(a: Spec.Lens, b: Spec.Lens) -> Bool:
  match a b:
    case Spec.Reviewer{} Spec.Reviewer{}:
      True{}
    case Spec.AgyReviewer{} Spec.AgyReviewer{}:
      True{}
    case Spec.SecurityReviewer{} Spec.SecurityReviewer{}:
      True{}
    case Spec.LawGuard{} Spec.LawGuard{}:
      True{}
    case Spec.BendProver{} Spec.BendProver{}:
      True{}
    case _ _:
      False{}

# Some review passed for this lens on this exact change.
def has_pass(rs: List<&2, Spec.Review>, +l: Spec.Lens) -> Bool:
  match rs:
    case []:
      False{}
    case Spec.Review{lens, passed, same_change} <> rest:
      (same_lens(lens, l) && passed && same_change) || has_pass(rest, l)

def verified(v: Spec.Verify) -> Bool:
  match v:
    case Spec.Verify{passed, clean, same_commit}:
      passed && clean && same_commit

def too_big(r: Spec.Risk) -> Bool:
  match r:
    case Spec.Risk{lines, security, stateful, bend, laws}:
      (300n < lines : Nat)

def laws_ok(r: Spec.Risk, approved: Bool) -> Bool:
  match r:
    case Spec.Risk{lines, security, stateful, bend, laws}:
      Spec.implies(laws, approved)

def lens_ok(+r: Spec.Risk, +rs: List<&2, Spec.Review>, +l: Spec.Lens) -> Bool:
  Spec.implies(lens_required(r, l), has_pass(rs, l))

def lenses_ok(+r: Spec.Risk, +rs: List<&2, Spec.Review>) -> Bool:
  a = lens_ok(r, rs, Spec.Reviewer{})
  b = lens_ok(r, rs, Spec.AgyReviewer{})
  c = lens_ok(r, rs, Spec.SecurityReviewer{})
  d = lens_ok(r, rs, Spec.LawGuard{})
  e = lens_ok(r, rs, Spec.BendProver{})
  a && b && c && d && e

# The merge gate.
def may_merge(+r: Spec.Risk, v: Spec.Verify, +rs: List<&2, Spec.Review>, approved: Bool) -> Bool:
  verified(v) && Bool.not(too_big(r)) && laws_ok(r, approved) && lenses_ok(r, rs)

# ---- Failures ----

def allow(ok: Bool, n: Spec.Next) -> Spec.Next:
  match ok:
    case True{}:
      n
    case False{}:
      Spec.Escalate{}

# A failed security-reviewer, law-guard or bend-prover review goes to the user.
def hard_lens(l: Spec.Lens) -> Bool:
  match l:
    case Spec.Reviewer{}:
      False{}
    case Spec.AgyReviewer{}:
      False{}
    case Spec.SecurityReviewer{}:
      True{}
    case Spec.LawGuard{}:
      True{}
    case Spec.BendProver{}:
      True{}

def hard(c: Spec.Cause) -> Bool:
  match c:
    case Spec.WorkFailed{}:
      False{}
    case Spec.ReviewFailed{lens}:
      hard_lens(lens)

def judged(j: Spec.Judge, retries: Nat, max_retries: Nat, depth: Nat, max_depth: Nat, budget: Bool) -> Spec.Next:
  match j:
    case Spec.JudgeRetry{}:
      allow((retries < max_retries : Nat) && budget, Spec.Retry{})
    case Spec.JudgeSplit{}:
      allow((depth < max_depth : Nat) && budget, Spec.Split{})
    case Spec.JudgeEscalate{}:
      Spec.Escalate{}
    case Spec.JudgeMalformed{}:
      Spec.Escalate{}

# What happens to a failed slice.
def after_failure(c: Spec.Cause, j: Spec.Judge, retries: Nat, max_retries: Nat, depth: Nat, max_depth: Nat, budget: Bool) -> Spec.Next:
  allow(Bool.not(hard(c)), judged(j, retries, max_retries, depth, max_depth, budget))

# What happens after a conflict with the integration branch.
def after_conflict(clean: Bool) -> Spec.Rebase:
  match clean:
    case True{}:
      Spec.Reverify{}
    case False{}:
      Spec.Rebuild{}

# Captain may delete the mission's worktrees and branches.
def may_clean_up(a: Spec.Landing, contained: Bool) -> Bool:
  match a:
    case Spec.Landed{}:
      contained
    case Spec.Discard{confirmed}:
      confirmed
    case Spec.Keep{}:
      False{}
