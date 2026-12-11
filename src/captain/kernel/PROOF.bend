import Base
import ./SPEC.bend as Spec
import ./main.bend as K
import ./LAWS.bend as Laws

# PROOF.bend: proves every law in LAWS.bend against main.bend. Agent-owned.
# Gate: `bend PROOF.bend --verdict` must print ALL PROOFS CHECK.

# ---- Boolean helpers ----

def Tag(b: Bool) -> Type:
  match b:
    case True{}:
      Unit
    case False{}:
      Empty

def true_is_not_false(e: {True{} == False{} : Bool}) -> Empty:
  %e : Tag(_)
  Unit{}

# x && y is False when y is False.
def and_false_r(x: Bool, -y: Bool, e: {y == False{} : Bool}) -> {(x && y) == False{} : Bool}:
  match x:
    case True{}:
      e
    case False{}:
      {==}

# x && y is False when x is False.
def and_false(x: Bool, -y: Bool, e: {x == False{} : Bool}) -> {(x && y) == False{} : Bool}:
  match x:
    case True{}:
      Empty.absurd({(True{} && y) == False{} : Bool}, true_is_not_false(e))
    case False{}:
      {==}

# ---- Kernel helpers equal their SPEC counterparts ----

def set_eq(m: Spec.Meter) -> {K.set(m) == Spec.is_on(m) : Bool}:
  match m:
    case Spec.Off{}:
      {==}
    case Spec.On{spent, cap, grace}:
      {==}

def room_eq(m: Spec.Meter) -> {K.room(m) == Spec.room(m) : Bool}:
  match m:
    case Spec.Off{}:
      {==}
    case Spec.On{spent, cap, grace}:
      {==}

def over_eq(m: Spec.Meter) -> {K.over(m) == Spec.over(m) : Bool}:
  match m:
    case Spec.Off{}:
      {==}
    case Spec.On{spent, cap, grace}:
      {==}

def lens_eq(r: Spec.Risk, l: Spec.Lens) -> {K.lens_required(r, l) == Spec.required(r, l) : Bool}:
  match r:
    case Spec.Risk{lines, security, stateful, bend, laws}:
      match l:
        case Spec.Reviewer{}:
          {==}
        case Spec.AgyReviewer{}:
          {==}
        case Spec.SecurityReviewer{}:
          {==}
        case Spec.LawGuard{}:
          {==}
        case Spec.BendProver{}:
          {==}

def same_eq(a: Spec.Lens, b: Spec.Lens) -> {K.same_lens(a, b) == Spec.lens_is(a, b) : Bool}:
  match a b:
    case Spec.Reviewer{} Spec.Reviewer{}:
      {==}
    case Spec.Reviewer{} Spec.AgyReviewer{}:
      {==}
    case Spec.Reviewer{} Spec.SecurityReviewer{}:
      {==}
    case Spec.Reviewer{} Spec.LawGuard{}:
      {==}
    case Spec.Reviewer{} Spec.BendProver{}:
      {==}
    case Spec.AgyReviewer{} Spec.Reviewer{}:
      {==}
    case Spec.AgyReviewer{} Spec.AgyReviewer{}:
      {==}
    case Spec.AgyReviewer{} Spec.SecurityReviewer{}:
      {==}
    case Spec.AgyReviewer{} Spec.LawGuard{}:
      {==}
    case Spec.AgyReviewer{} Spec.BendProver{}:
      {==}
    case Spec.SecurityReviewer{} Spec.Reviewer{}:
      {==}
    case Spec.SecurityReviewer{} Spec.AgyReviewer{}:
      {==}
    case Spec.SecurityReviewer{} Spec.SecurityReviewer{}:
      {==}
    case Spec.SecurityReviewer{} Spec.LawGuard{}:
      {==}
    case Spec.SecurityReviewer{} Spec.BendProver{}:
      {==}
    case Spec.LawGuard{} Spec.Reviewer{}:
      {==}
    case Spec.LawGuard{} Spec.AgyReviewer{}:
      {==}
    case Spec.LawGuard{} Spec.SecurityReviewer{}:
      {==}
    case Spec.LawGuard{} Spec.LawGuard{}:
      {==}
    case Spec.LawGuard{} Spec.BendProver{}:
      {==}
    case Spec.BendProver{} Spec.Reviewer{}:
      {==}
    case Spec.BendProver{} Spec.AgyReviewer{}:
      {==}
    case Spec.BendProver{} Spec.SecurityReviewer{}:
      {==}
    case Spec.BendProver{} Spec.LawGuard{}:
      {==}
    case Spec.BendProver{} Spec.BendProver{}:
      {==}

def pass_eq(rs: List<&2, Spec.Review>, +l: Spec.Lens) -> {K.has_pass(rs, l) == Spec.covered(rs, l) : Bool}:
  match rs:
    case []:
      {==}
    case Spec.Review{lens, passed, same_change} <> rest:
      %same_eq(lens, l) : {((K.same_lens(lens, l) && passed && same_change) || K.has_pass(rest, l)) == ((_ && passed && same_change) || Spec.covered(rest, l)) : Bool}
      %pass_eq(rest, l) : {((K.same_lens(lens, l) && passed && same_change) || K.has_pass(rest, l)) == ((K.same_lens(lens, l) && passed && same_change) || _) : Bool}
      {==}

# One lens's clause of the merge gate, as SPEC states it.
def SI(+r: Spec.Risk, +rs: List<&2, Spec.Review>, +l: Spec.Lens) -> Bool:
  Spec.implies(Spec.required(r, l), Spec.covered(rs, l))

def lens_ok_eq(+r: Spec.Risk, +rs: List<&2, Spec.Review>, +l: Spec.Lens) -> {K.lens_ok(r, rs, l) == SI(r, rs, l) : Bool}:
  %lens_eq(r, l) : {K.lens_ok(r, rs, l) == Spec.implies(_, Spec.covered(rs, l)) : Bool}
  %pass_eq(rs, l) : {K.lens_ok(r, rs, l) == Spec.implies(K.lens_required(r, l), _) : Bool}
  {==}

def lenses_eq(+r: Spec.Risk, +rs: List<&2, Spec.Review>) -> {K.lenses_ok(r, rs) == Spec.all_covered(r, rs) : Bool}:
  %lens_ok_eq(r, rs, Spec.Reviewer{}) : {K.lenses_ok(r, rs) == (_ && SI(r, rs, Spec.AgyReviewer{}) && SI(r, rs, Spec.SecurityReviewer{}) && SI(r, rs, Spec.LawGuard{}) && SI(r, rs, Spec.BendProver{})) : Bool}
  %lens_ok_eq(r, rs, Spec.AgyReviewer{}) : {K.lenses_ok(r, rs) == (K.lens_ok(r, rs, Spec.Reviewer{}) && _ && SI(r, rs, Spec.SecurityReviewer{}) && SI(r, rs, Spec.LawGuard{}) && SI(r, rs, Spec.BendProver{})) : Bool}
  %lens_ok_eq(r, rs, Spec.SecurityReviewer{}) : {K.lenses_ok(r, rs) == (K.lens_ok(r, rs, Spec.Reviewer{}) && K.lens_ok(r, rs, Spec.AgyReviewer{}) && _ && SI(r, rs, Spec.LawGuard{}) && SI(r, rs, Spec.BendProver{})) : Bool}
  %lens_ok_eq(r, rs, Spec.LawGuard{}) : {K.lenses_ok(r, rs) == (K.lens_ok(r, rs, Spec.Reviewer{}) && K.lens_ok(r, rs, Spec.AgyReviewer{}) && K.lens_ok(r, rs, Spec.SecurityReviewer{}) && _ && SI(r, rs, Spec.BendProver{})) : Bool}
  %lens_ok_eq(r, rs, Spec.BendProver{}) : {K.lenses_ok(r, rs) == (K.lens_ok(r, rs, Spec.Reviewer{}) && K.lens_ok(r, rs, Spec.AgyReviewer{}) && K.lens_ok(r, rs, Spec.SecurityReviewer{}) && K.lens_ok(r, rs, Spec.LawGuard{}) && _) : Bool}
  {==}

def verified_eq(v: Spec.Verify) -> {K.verified(v) == Spec.verified(v) : Bool}:
  match v:
    case Spec.Verify{passed, clean, same_commit}:
      {==}

def too_big_eq(r: Spec.Risk) -> {K.too_big(r) == Spec.too_big(r) : Bool}:
  match r:
    case Spec.Risk{lines, security, stateful, bend, laws}:
      {==}

def laws_eq(r: Spec.Risk, a: Bool) -> {K.laws_ok(r, a) == Spec.implies(Spec.touches_laws(r), a) : Bool}:
  match r:
    case Spec.Risk{lines, security, stateful, bend, laws}:
      {==}

def merge_eq(+r: Spec.Risk, +v: Spec.Verify, +rs: List<&2, Spec.Review>, +a: Bool) -> {K.may_merge(r, v, rs, a) == Spec.merge_ok(r, v, rs, a) : Bool}:
  %verified_eq(v) : {K.may_merge(r, v, rs, a) == (_ && Bool.not(Spec.too_big(r)) && Spec.implies(Spec.touches_laws(r), a) && Spec.all_covered(r, rs)) : Bool}
  %too_big_eq(r) : {K.may_merge(r, v, rs, a) == (K.verified(v) && Bool.not(_) && Spec.implies(Spec.touches_laws(r), a) && Spec.all_covered(r, rs)) : Bool}
  %laws_eq(r, a) : {K.may_merge(r, v, rs, a) == (K.verified(v) && Bool.not(K.too_big(r)) && _ && Spec.all_covered(r, rs)) : Bool}
  %lenses_eq(r, rs) : {K.may_merge(r, v, rs, a) == (K.verified(v) && Bool.not(K.too_big(r)) && K.laws_ok(r, a) && _) : Bool}
  {==}

def allow_eq(ok: Bool, n: Spec.Next) -> {K.allow(ok, n) == Spec.pick(ok, n) : Spec.Next}:
  match ok:
    case True{}:
      {==}
    case False{}:
      {==}

# ---- Laws ----

def Laws.caps_rule(t, m):
  %set_eq(t) : {K.caps_set(t, m) == (_ && Spec.is_on(m)) : Bool}
  %set_eq(m) : {K.caps_set(t, m) == (K.set(t) && _) : Bool}
  {==}

def Laws.start_rule(t, m, d):
  %room_eq(t) : {K.may_start(t, m, d) == (_ && Spec.room(m) && Spec.room(d)) : Bool}
  %room_eq(m) : {K.may_start(t, m, d) == (K.room(t) && _ && Spec.room(d)) : Bool}
  %room_eq(d) : {K.may_start(t, m, d) == (K.room(t) && K.room(m) && _) : Bool}
  {==}

def Laws.no_start_at_token_cap(s, c, g, m, d, e):
  %Equal.sym(Bool, (s < c : Nat), False{}, e) : {(_ && K.room(m) && K.room(d)) == False{} : Bool}
  {==}

def Laws.stop_rule(t, m, d):
  %over_eq(t) : {K.must_stop(t, m, d) == (_ || Spec.over(m) || Spec.over(d)) : Bool}
  %over_eq(m) : {K.must_stop(t, m, d) == (K.over(t) || _ || Spec.over(d)) : Bool}
  %over_eq(d) : {K.must_stop(t, m, d) == (K.over(t) || K.over(m) || _) : Bool}
  {==}

def Laws.grace_rule(c, p):
  {==}

def Laws.slot_rule(live, cap):
  {==}

def Laws.lease_rule(now, beat, ttl):
  {==}

def Laws.ref_rule(r):
  match r:
    case Spec.Main{}:
      {==}
    case Spec.Integration{}:
      {==}
    case Spec.SliceBranch{}:
      {==}
    case Spec.Other{}:
      {==}

def Laws.never_writes_main():
  {==}

def Laws.target_rule():
  {==}

def Laws.lens_rule(r, l):
  lens_eq(r, l)

def Laws.merge_rule(r, v, rs, a):
  merge_eq(r, v, rs, a)

def unverified_blocks(+r: Spec.Risk, +v: Spec.Verify, +rs: List<&2, Spec.Review>, +a: Bool, e: {Spec.verified(v) == False{} : Bool}) -> {K.may_merge(r, v, rs, a) == False{} : Bool}:
  ev = Equal.trans(Bool, K.verified(v), Spec.verified(v), False{}, verified_eq(v), e)
  %Equal.sym(Bool, K.verified(v), False{}, ev) : {(_ && Bool.not(K.too_big(r)) && K.laws_ok(r, a) && K.lenses_ok(r, rs)) == False{} : Bool}
  {==}

def too_big_blocks(+r: Spec.Risk, +v: Spec.Verify, +rs: List<&2, Spec.Review>, +a: Bool, e: {Spec.too_big(r) == True{} : Bool}) -> {K.may_merge(r, v, rs, a) == False{} : Bool}:
  et = Equal.trans(Bool, K.too_big(r), Spec.too_big(r), True{}, too_big_eq(r), e)
  %Equal.sym(Bool, K.too_big(r), True{}, et) : {(K.verified(v) && Bool.not(_) && K.laws_ok(r, a) && K.lenses_ok(r, rs)) == False{} : Bool}
  vf = and_false_r(K.verified(v), False{}, {==})
  lf = and_false((K.verified(v) && False{}), K.laws_ok(r, a), vf)
  and_false((K.verified(v) && False{} && K.laws_ok(r, a)), K.lenses_ok(r, rs), lf)

def Laws.no_merge_unverified(r, v, rs, a, e):
  unverified_blocks(r, v, rs, a, e)

def Laws.no_merge_too_big(r, v, rs, a, e):
  too_big_blocks(r, v, rs, a, e)

def judged_eq(j: Spec.Judge, n: Nat, max_n: Nat, depth: Nat, max_depth: Nat, budget: Bool) -> {K.judged(j, n, max_n, depth, max_depth, budget) == Spec.judged(j, n, max_n, depth, max_depth, budget) : Spec.Next}:
  match j:
    case Spec.JudgeRetry{}:
      allow_eq(((n < max_n : Nat) && budget), Spec.Retry{})
    case Spec.JudgeSplit{}:
      allow_eq(((depth < max_depth : Nat) && budget), Spec.Split{})
    case Spec.JudgeEscalate{}:
      {==}
    case Spec.JudgeMalformed{}:
      {==}

def Laws.failure_rule(c, j, n, max_n, depth, max_depth, budget):
  match c:
    case Spec.WorkFailed{}:
      judged_eq(j, n, max_n, depth, max_depth, budget)
    case Spec.ReviewFailed{lens}:
      match lens:
        case Spec.Reviewer{}:
          judged_eq(j, n, max_n, depth, max_depth, budget)
        case Spec.AgyReviewer{}:
          judged_eq(j, n, max_n, depth, max_depth, budget)
        case Spec.SecurityReviewer{}:
          {==}
        case Spec.LawGuard{}:
          {==}
        case Spec.BendProver{}:
          {==}

# allow(b, Escalate) is Escalate whatever b is.
def allow_escalate(b: Bool) -> {K.allow(b, Spec.Escalate{}) == Spec.Escalate{} : Spec.Next}:
  match b:
    case True{}:
      {==}
    case False{}:
      {==}

def Laws.malformed_escalates(c, n, max_n, depth, max_depth, budget):
  allow_escalate(Bool.not(K.hard(c)))

def Laws.no_retry_at_cap(c, n, max_n, depth, max_depth, budget, e):
  %Equal.sym(Bool, (n < max_n : Nat), False{}, e) : {K.allow(Bool.not(K.hard(c)), K.allow((_ && budget), Spec.Retry{})) == Spec.Escalate{} : Spec.Next}
  allow_escalate(Bool.not(K.hard(c)))

def Laws.security_failure_escalates(j, n, max_n, depth, max_depth, budget):
  {==}

def Laws.law_guard_failure_escalates(j, n, max_n, depth, max_depth, budget):
  {==}

def Laws.bend_prover_failure_escalates(j, n, max_n, depth, max_depth, budget):
  {==}

def Laws.conflict_rule(c):
  match c:
    case True{}:
      {==}
    case False{}:
      {==}

def Laws.cleanup_rule(a, contained):
  match a:
    case Spec.Landed{}:
      {==}
    case Spec.Discard{confirmed}:
      {==}
    case Spec.Keep{}:
      {==}

def Laws.landed_needs_main():
  {==}

# x && True is x.
def and_true_r(x: Bool) -> {(x && True{}) == x : Bool}:
  match x:
    case True{}:
      {==}
    case False{}:
      {==}

# x && y implies x.
def and_implies(x: Bool, y: Bool) -> {Spec.implies(x && y, x) == True{} : Bool}:
  match x:
    case True{}:
      match y:
        case True{}:
          {==}
        case False{}:
          {==}
    case False{}:
      {==}

# ---- Unknown token spend ----
# These theorems have no law in LAWS.bend. `bend PROOF.bend --verdict` still type-checks every def
# in this file, so a kernel that breaks one fails the gate; check:kernel has a broken kernel for each.

# may_start_read, stated in SPEC terms: start_rule, minus a failed read under a token cap.
def may_start_read_eq(+t: Spec.Meter, +m: Spec.Meter, +d: Spec.Meter, +rf: Bool) -> {K.may_start_read(t, m, d, rf) == ((Spec.room(t) && Spec.room(m) && Spec.room(d)) && Bool.not(Spec.is_on(t) && rf)) : Bool}:
  %room_eq(t) : {K.may_start_read(t, m, d, rf) == ((_ && Spec.room(m) && Spec.room(d)) && Bool.not(Spec.is_on(t) && rf)) : Bool}
  %room_eq(m) : {K.may_start_read(t, m, d, rf) == ((K.room(t) && _ && Spec.room(d)) && Bool.not(Spec.is_on(t) && rf)) : Bool}
  %room_eq(d) : {K.may_start_read(t, m, d, rf) == ((K.room(t) && K.room(m) && _) && Bool.not(Spec.is_on(t) && rf)) : Bool}
  %set_eq(t) : {K.may_start_read(t, m, d, rf) == ((K.room(t) && K.room(m) && K.room(d)) && Bool.not(_ && rf)) : Bool}
  {==}

# Never more permissive than start_rule: may_start_read implies may_start.
def may_start_read_implies_may_start(+t: Spec.Meter, +m: Spec.Meter, +d: Spec.Meter, +rf: Bool) -> {Spec.implies(K.may_start_read(t, m, d, rf), K.may_start(t, m, d)) == True{} : Bool}:
  and_implies(K.may_start(t, m, d), Bool.not(K.set(t) && rf))

# no_start_at_token_cap still binds it.
def may_start_read_at_token_cap(+s: Nat, +c: Nat, +g: Nat, +m: Spec.Meter, +d: Spec.Meter, +rf: Bool, e: {(s < c : Nat) == False{} : Bool}) -> {K.may_start_read(Spec.On{s, c, g}, m, d, rf) == False{} : Bool}:
  and_false(K.may_start(Spec.On{s, c, g}, m, d), Bool.not(K.set(Spec.On{s, c, g}) && rf), Laws.no_start_at_token_cap(s, c, g, m, d, e))

# A failed read under a token cap never starts a worker.
def failed_read_blocks_capped(+s: Nat, +c: Nat, +g: Nat, +m: Spec.Meter, +d: Spec.Meter) -> {K.may_start_read(Spec.On{s, c, g}, m, d, True{}) == False{} : Bool}:
  and_false_r(K.may_start(Spec.On{s, c, g}, m, d), False{}, {==})

# Without a failed read it is exactly may_start.
def good_read_is_may_start(+t: Spec.Meter, +m: Spec.Meter, +d: Spec.Meter) -> {K.may_start_read(t, m, d, False{}) == K.may_start(t, m, d) : Bool}:
  match t:
    case Spec.Off{}:
      and_true_r(K.may_start(Spec.Off{}, m, d))
    case Spec.On{spent, cap, grace}:
      and_true_r(K.may_start(Spec.On{spent, cap, grace}, m, d))

# With no token cap an unknown spend never blocks: it is exactly may_start.
def uncapped_read_is_may_start(+m: Spec.Meter, +d: Spec.Meter, +rf: Bool) -> {K.may_start_read(Spec.Off{}, m, d, rf) == K.may_start(Spec.Off{}, m, d) : Bool}:
  and_true_r(K.may_start(Spec.Off{}, m, d))

# blind_pause, stated in SPEC terms.
def blind_pause_eq(+t: Spec.Meter, +b: Bool) -> {K.blind_pause(t, b) == (Spec.is_on(t) && b) : Bool}:
  %set_eq(t) : {K.blind_pause(t, b) == (_ && b) : Bool}
  {==}

# A blind worker never pauses a mission with no token cap.
def blind_pause_uncapped(b: Bool) -> {K.blind_pause(Spec.Off{}, b) == False{} : Bool}:
  {==}

# With a token cap a blind worker pauses it.
def blind_pause_capped(s: Nat, c: Nat, g: Nat) -> {K.blind_pause(Spec.On{s, c, g}, True{}) == True{} : Bool}:
  {==}
