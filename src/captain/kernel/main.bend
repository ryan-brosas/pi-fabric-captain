import Base
import ./SPEC.bend as Spec

# main.bend: the Captain kernel. Compiled to kernel.mjs and called by the Captain service.
# Draft: signatures only. Bodies stay ?TODO until you approve SPEC.bend and LAWS.bend.

# Pre-flight: the token and minute caps are both set.
def caps_set(t: Spec.Meter, m: Spec.Meter) -> Bool:
  ?TODO

# A new builder, reviewer or judge may start (tokens, minutes, dollars).
def may_start(t: Spec.Meter, m: Spec.Meter, d: Spec.Meter) -> Bool:
  ?TODO

# Running workers must be hard-stopped now.
def must_stop(t: Spec.Meter, m: Spec.Meter, d: Spec.Meter) -> Bool:
  ?TODO

# The grace allowance for a cap, as a whole percent of it.
def grace_for(cap: Nat, percent: Nat) -> Nat:
  ?TODO

# A worker may lease a slot from the machine pool.
def may_take_slot(live: Nat, cap: Nat) -> Bool:
  ?TODO

# A slot or driver lease has expired.
def lease_expired(now: Nat, beat: Nat, ttl: Nat) -> Bool:
  ?TODO

# Captain may write this git ref.
def may_write(r: Spec.Ref) -> Bool:
  ?TODO

# Where a passing slice merges.
def merge_target() -> Spec.Ref:
  ?TODO

# This diff needs this lens.
def lens_required(r: Spec.Risk, l: Spec.Lens) -> Bool:
  ?TODO

# The merge gate.
def may_merge(r: Spec.Risk, v: Spec.Verify, rs: List<&2, Spec.Review>, approved: Bool) -> Bool:
  ?TODO

# What happens to a failed slice.
def after_failure(j: Spec.Judge, retries: Nat, max_retries: Nat, depth: Nat, max_depth: Nat, budget: Bool) -> Spec.Next:
  ?TODO

# What happens after a conflict with the integration branch.
def after_conflict(clean: Bool) -> Spec.Rebase:
  ?TODO

# Captain may delete the mission's worktrees and branches.
def may_clean_up(a: Spec.Landing, contained: Bool) -> Bool:
  ?TODO
