import Base

# SPEC.bend: the Captain kernel's types and reference rules.
# Owner: you. Agents and Captain workers never edit this file; a slice that does escalates.

# ---- Types (the kernel's whole interface) ----

# A spend meter. Tokens and minutes are always On; the dollar meter may be Off.
type Meter is Data:
  Off{}
  On{spent: Nat, cap: Nat, grace: Nat}

# The review lenses, one built-in template each.
type Lens is Data:
  Reviewer{}
  AgyReviewer{}
  SecurityReviewer{}
  LawGuard{}
  BendProver{}

# One review result. same_change: the review's patch-id equals the slice's current patch-id.
type Review is Data:
  Review{lens: Lens, passed: Bool, same_change: Bool}

# A verify receipt. same_commit: the verified SHA equals the slice's live head SHA.
type Verify is Data:
  Verify{passed: Bool, clean: Bool, same_commit: Bool}

# What a slice's diff touches.
# stateful: formal or stateful-law paths that are not .bend files.
# bend: .bend files. laws: SPEC.bend, LAWS.bend or laws/*.laws.ts in the mission's repo.
type Risk is Data:
  Risk{lines: Nat, security: Bool, stateful: Bool, bend: Bool, laws: Bool}

# Why a slice failed, as classified by code.
# WorkFailed: the build or verify failed, or the builder gave up. ReviewFailed: a required review did not pass.
type Cause is Data:
  WorkFailed{}
  ReviewFailed{lens: Lens}

# The judge's answer after a failure, as parsed by code.
type Judge is Data:
  JudgeRetry{}
  JudgeSplit{}
  JudgeEscalate{}
  JudgeMalformed{}

# What happens to a failed slice.
type Next is Data:
  Retry{}
  Split{}
  Escalate{}

# A git ref, classified by code before any write.
type Ref is Data:
  Main{}
  Integration{}
  SliceBranch{}
  Other{}

# What happens after a slice conflicts with the integration branch.
type Rebase is Data:
  Reverify{}
  Rebuild{}

# Your answer on the "Ready to land" card.
type Landing is Data:
  Landed{}
  Discard{confirmed: Bool}
  Keep{}

# ---- Reference rules ----

def implies(a: Bool, b: Bool) -> Bool:
  match a:
    case True{}:
      b
    case False{}:
      True{}

# A meter that is set.
def is_on(m: Meter) -> Bool:
  match m:
    case Off{}:
      False{}
    case On{spent, cap, grace}:
      True{}

# Room left under the cap. An Off meter never blocks.
def room(m: Meter) -> Bool:
  match m:
    case Off{}:
      True{}
    case On{spent, cap, grace}:
      (spent < cap : Nat)

# Spend has reached cap plus grace.
def over(m: Meter) -> Bool:
  match m:
    case Off{}:
      False{}
    case On{spent, cap, grace}:
      ((cap + grace : Nat) <= spent : Nat)

# The lens table: which lenses a diff needs.
def required_for(l: Lens, lines: Nat, security: Bool, stateful: Bool, bend: Bool) -> Bool:
  match l:
    case Reviewer{}:
      True{}
    case AgyReviewer{}:
      (80n < lines : Nat)
    case SecurityReviewer{}:
      security
    case LawGuard{}:
      stateful
    case BendProver{}:
      bend

def required(r: Risk, l: Lens) -> Bool:
  match r:
    case Risk{lines, security, stateful, bend, laws}:
      required_for(l, lines, security, stateful, bend)

# Diffs over 300 lines are too big to review well; the judge should split them.
def too_big(r: Risk) -> Bool:
  match r:
    case Risk{lines, security, stateful, bend, laws}:
      (300n < lines : Nat)

def touches_laws(r: Risk) -> Bool:
  match r:
    case Risk{lines, security, stateful, bend, laws}:
      laws

# Verify passed on a clean worktree at the live head.
def verified(v: Verify) -> Bool:
  match v:
    case Verify{passed, clean, same_commit}:
      passed && clean && same_commit

def lens_is(a: Lens, b: Lens) -> Bool:
  match a b:
    case Reviewer{} Reviewer{}:
      True{}
    case AgyReviewer{} AgyReviewer{}:
      True{}
    case SecurityReviewer{} SecurityReviewer{}:
      True{}
    case LawGuard{} LawGuard{}:
      True{}
    case BendProver{} BendProver{}:
      True{}
    case _ _:
      False{}

# Some review for this lens passed on this exact change.
def covered(rs: List<&2, Review>, +l: Lens) -> Bool:
  match rs:
    case []:
      False{}
    case Review{lens, passed, same_change} <> rest:
      (lens_is(lens, l) && passed && same_change) || covered(rest, l)

# Every required lens has a passing review on this exact change.
def all_covered(+r: Risk, +rs: List<&2, Review>) -> Bool:
  a = implies(required(r, Reviewer{}), covered(rs, Reviewer{}))
  b = implies(required(r, AgyReviewer{}), covered(rs, AgyReviewer{}))
  c = implies(required(r, SecurityReviewer{}), covered(rs, SecurityReviewer{}))
  d = implies(required(r, LawGuard{}), covered(rs, LawGuard{}))
  e = implies(required(r, BendProver{}), covered(rs, BendProver{}))
  a && b && c && d && e

# The merge gate. approved: you accepted this slice's edits to law files.
def merge_ok(+r: Risk, v: Verify, +rs: List<&2, Review>, approved: Bool) -> Bool:
  ok_verify = verified(v)
  small = Bool.not(too_big(r))
  laws_ok = implies(touches_laws(r), approved)
  lenses = all_covered(r, rs)
  ok_verify && small && laws_ok && lenses

def captain_ref(r: Ref) -> Bool:
  match r:
    case Main{}:
      False{}
    case Integration{}:
      True{}
    case SliceBranch{}:
      True{}
    case Other{}:
      False{}

def pick(ok: Bool, n: Next) -> Next:
  match ok:
    case True{}:
      n
    case False{}:
      Escalate{}

# A failed security-reviewer, law-guard or bend-prover review always goes to you.
def hard_lens(l: Lens) -> Bool:
  match l:
    case Reviewer{}:
      False{}
    case AgyReviewer{}:
      False{}
    case SecurityReviewer{}:
      True{}
    case LawGuard{}:
      True{}
    case BendProver{}:
      True{}

def hard(c: Cause) -> Bool:
  match c:
    case WorkFailed{}:
      False{}
    case ReviewFailed{lens}:
      hard_lens(lens)

# The judge proposes; the retry cap, the split depth and the budget decide.
def judged(j: Judge, retries: Nat, max_retries: Nat, depth: Nat, max_depth: Nat, budget: Bool) -> Next:
  match j:
    case JudgeRetry{}:
      pick((retries < max_retries : Nat) && budget, Retry{})
    case JudgeSplit{}:
      pick((depth < max_depth : Nat) && budget, Split{})
    case JudgeEscalate{}:
      Escalate{}
    case JudgeMalformed{}:
      Escalate{}

# After a failure: a hard failure escalates; otherwise the judge proposes and the limits decide.
def next_after(c: Cause, j: Judge, retries: Nat, max_retries: Nat, depth: Nat, max_depth: Nat, budget: Bool) -> Next:
  pick(Bool.not(hard(c)), judged(j, retries, max_retries, depth, max_depth, budget))

def rebase(clean: Bool) -> Rebase:
  match clean:
    case True{}:
      Reverify{}
    case False{}:
      Rebuild{}

# Cleanup after a mission: only once main contains the work, or after a confirmed discard.
def clean_up_ok(a: Landing, contained: Bool) -> Bool:
  match a:
    case Landed{}:
      contained
    case Discard{confirmed}:
      confirmed
    case Keep{}:
      False{}
