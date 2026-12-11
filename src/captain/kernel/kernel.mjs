function word_to_u32(w) {
  let x = 0;
  for (let i = 0; w.$ === "WCon"; i++) {
    x |= Number(w.head) << i;
    w = w.tail;
  }
  return x >>> 0;
}

function u32_to_word(x) {
  let w = {$: "WNil"};
  for (let i = 31; i >= 0; i--) {
    w = {$: "WCon", head: ((x >>> i) & 1) === 1, tail: w};
  }
  return w;
}

function cmp_new(a, b) {
  return {$: a < b ? "LT"
    : a === b ? "EQ" : "GT"};
}

function nat_divmod(a, b) {
  return b === 0 ? {$: "Tuple", fst: 0, snd: a}
    : {$: "Tuple", fst: Math.trunc(a / b), snd: a % b};
}

function nat_chk(n) {
  if (n > 281474976710655) {
    throw "bend: a Nat past the largest immediate 2^48-1";
  }
  return n;
}

function nat_in(n) {
  return Number.isInteger(n) && n >= 0 && n <= 2 ** 53 ? n : nat_chk(1 / 0);
}

function f32_show(x) {
  if (x !== x) {
    return "nan";
  }
  if (!Number.isFinite(x) || Object.is(x, -0)) {
    return x < 0 ? "-inf"
      : x === 0 ? "-0" : "inf";
  }
  let s = "x";
  for (let p = 1; p <= 9 && f32_round(s) !== x; p += 1) {
    s = String(Number(x.toExponential(p - 1)));
  }
  return s;
}

function f32_bits(x) {
  return new Uint32Array(new Float32Array([x]).buffer)[0];
}

function f32_from_bits(u) {
  return new Float32Array(new Uint32Array([u]).buffer)[0];
}

function f32_read(s) {
  const re = /^[\t\n\v\f\r ]*[+-]?((\d+\.?\d*|\.\d+)(e[+-]?\d+)?|inf(inity)?|nan)$/i;
  const v = f32_round(s.replace(/inf\w*/i, "Infinity"));
  return re.test(s) ? {$: "Some", value: v} : {$: "None"};
}

const f32_round = function f32_round(s) {
  const d = Number(s);
  const a = Math.abs(d);
  const f = Math.fround(a);
  const g = 2 * a - Math.min(f, 2 ** 128);
  if (g === f || Math.fround(g) !== g || g === Infinity) {
    return Math.sign(d) * f;
  }
  let k = 0;
  while (a * 2 ** k % 1 !== 0) {
    k += 1;
  }
  const [, i, r, e] = /(\d*)\.?(\d*)(?:e([+-]?\d+))?$/i.exec(s);
  const n = Number(e ?? 0) - r.length;
  const x = BigInt(i + r) * 2n ** BigInt(k) * 10n ** BigInt(Math.max(n, 0));
  const y = BigInt(a * 2 ** k) * 10n ** BigInt(Math.max(-n, 0));
  return Math.sign(d) * (x === y || x > y !== g > f ? f : g);
};

function char_new(code) {
  if (code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) {
    throw "bend: " + code + " is not a Unicode scalar value";
  }
  return String.fromCodePoint(code);
}

// Array
// =====

function array_new(d, v) {
  if (d > 31) {
    throw "bend: an array past the deepest block class 31";
  }
  return Array(2 ** d).fill(v);
}

function array_node(a, b) {
  if (a.length !== b.length) {
    throw "bend: runtime fail-stop";
  }
  return a.concat(b);
}

function array_rmw(a, i, f) {
  const at = i % a.length;
  const old = a[at];
  a[at] = f(old);
  return {$: "Tuple", fst: a, snd: old};
}

// Run
// ===

function run_tail(f, x) {
  return {$: "$JMP", f: f.j?.f === f ? f.j : f, x};
}

function run_clo(j) {
  const f = (x) => run_loop(j(x));
  f.j = j;
  j.f = f;
  return f;
}

function run_loop(r) {
  while (r !== null && typeof r === "object" && r.$ === "$JMP") {
    r = r.f(r.x);
  }
  return r;
}

function run_lib(f, n) {
  return (...a) => a.length < n ? run_lib((...b) => f(...a, ...b), n - a.length)
    : run_loop(f(...a));
}

// Effect
// ======

const $0eff = Object.create(null);

function io_eff(k, run) {
  if (arguments.length > 2) {
    throw new Error("bend: " + k + " takes no need: an effect that waits parks itself");
  }
  if (k in $0eff) {
    throw new Error("bend: two effects register " + k);
  }
  $0eff[k] = run;
}
// Program
// =======

function $SPEC$058implies$(_a_0, _b_0) {
  if (_a_0) {
    return _b_0;
  } else {
    return true;
  }
}

function $SPEC$058is_on$(_m_0) {
  if (_m_0.$ === "SPEC.Off") {
    return false;
  } else {
    return true;
  }
}

function $SPEC$058room$(_m_0) {
  if (_m_0.$ === "SPEC.Off") {
    return true;
  } else {
    const _spent_0 = _m_0["spent"];
    const _cap_0 = _m_0["cap"];
    return (_spent_0 < _cap_0);
  }
}

function $SPEC$058over$(_m_0) {
  if (_m_0.$ === "SPEC.Off") {
    return false;
  } else {
    const _spent_0 = _m_0["spent"];
    const _cap_0 = _m_0["cap"];
    const _grace_0 = _m_0["grace"];
    return $Nat$is_le$(nat_chk(_cap_0 + _grace_0), _spent_0);
  }
}

function $SPEC$058required_for$(_l_0, _lines_0, _security_0, _stateful_0, _bend_0) {
  if (_l_0.$ === "SPEC.Reviewer") {
    return true;
  } else if (_l_0.$ === "SPEC.AgyReviewer") {
    return (80 < _lines_0);
  } else if (_l_0.$ === "SPEC.SecurityReviewer") {
    return _security_0;
  } else if (_l_0.$ === "SPEC.LawGuard") {
    return _stateful_0;
  } else {
    return _bend_0;
  }
}

function $SPEC$058required$(_r_0, _l_0) {
  const _lines_0 = _r_0["lines"];
  const _security_0 = _r_0["security"];
  const _stateful_0 = _r_0["stateful"];
  const _bend_0 = _r_0["bend"];
  return $SPEC$058required_for$(_l_0, _lines_0, _security_0, _stateful_0, _bend_0);
}

function $SPEC$058too_big$(_r_0) {
  const _lines_0 = _r_0["lines"];
  return (300 < _lines_0);
}

function $SPEC$058touches_laws$(_r_0) {
  const _laws_0 = _r_0["laws"];
  return _laws_0;
}

function $SPEC$058verified$(_v_0) {
  const _passed_0 = _v_0["passed"];
  const _clean_0 = _v_0["clean"];
  const _same_commit_0 = _v_0["same_commit"];
  return $Bool$and$(($Bool$and$(_passed_0, _clean_0)), _same_commit_0);
}

function $SPEC$058lens_is$(_a_0, _b_0) {
  if (_a_0.$ === "SPEC.Reviewer") {
    if (_b_0.$ === "SPEC.Reviewer") {
      return true;
    } else {
      return false;
    }
  } else if (_a_0.$ === "SPEC.AgyReviewer") {
    if (_b_0.$ === "SPEC.AgyReviewer") {
      return true;
    } else {
      return false;
    }
  } else if (_a_0.$ === "SPEC.SecurityReviewer") {
    if (_b_0.$ === "SPEC.SecurityReviewer") {
      return true;
    } else {
      return false;
    }
  } else if (_a_0.$ === "SPEC.LawGuard") {
    if (_b_0.$ === "SPEC.LawGuard") {
      return true;
    } else {
      return false;
    }
  } else {
    if (_b_0.$ === "SPEC.BendProver") {
      return true;
    } else {
      return false;
    }
  }
}

function $SPEC$058covered$(_rs_0, _l_0) {
  if (_rs_0.$ === "Nil") {
    return false;
  } else {
    const _t_0 = _rs_0["head"];
    const _lens_0 = _t_0["lens"];
    const _passed_0 = _t_0["passed"];
    const _same_change_0 = _t_0["same_change"];
    const _rest_0 = _rs_0["tail"];
    const _x_0 = ($Bool$and$(($Bool$and$(($SPEC$058lens_is$(_lens_0, _l_0)), _passed_0)), _same_change_0));
    const _x_1 = ($SPEC$058covered$(_rest_0, _l_0));
    return (_x_0 || _x_1);
  }
}

function $SPEC$058all_covered$(_r_0, _rs_0) {
  const _a_0 = ($SPEC$058implies$(($SPEC$058required$(_r_0, {$: "SPEC.Reviewer"})), ($SPEC$058covered$(_rs_0, {$: "SPEC.Reviewer"}))));
  const _b_0 = ($SPEC$058implies$(($SPEC$058required$(_r_0, {$: "SPEC.AgyReviewer"})), ($SPEC$058covered$(_rs_0, {$: "SPEC.AgyReviewer"}))));
  const _c_0 = ($SPEC$058implies$(($SPEC$058required$(_r_0, {$: "SPEC.SecurityReviewer"})), ($SPEC$058covered$(_rs_0, {$: "SPEC.SecurityReviewer"}))));
  const _d_0 = ($SPEC$058implies$(($SPEC$058required$(_r_0, {$: "SPEC.LawGuard"})), ($SPEC$058covered$(_rs_0, {$: "SPEC.LawGuard"}))));
  const _e_0 = ($SPEC$058implies$(($SPEC$058required$(_r_0, {$: "SPEC.BendProver"})), ($SPEC$058covered$(_rs_0, {$: "SPEC.BendProver"}))));
  return $Bool$and$(($Bool$and$(($Bool$and$(($Bool$and$(_a_0, _b_0)), _c_0)), _d_0)), _e_0);
}

function $SPEC$058merge_ok$(_r_0, _v_0, _rs_0, _approved_0) {
  const _ok_verify_0 = ($SPEC$058verified$(_v_0));
  const _small_0 = ($Bool$not$(($SPEC$058too_big$(_r_0))));
  const _laws_ok_0 = ($SPEC$058implies$(($SPEC$058touches_laws$(_r_0)), _approved_0));
  const _lenses_0 = ($SPEC$058all_covered$(_r_0, _rs_0));
  return $Bool$and$(($Bool$and$(($Bool$and$(_ok_verify_0, _small_0)), _laws_ok_0)), _lenses_0);
}

function $SPEC$058captain_ref$(_r_0) {
  if (_r_0.$ === "SPEC.Main") {
    return false;
  } else if (_r_0.$ === "SPEC.Integration") {
    return true;
  } else if (_r_0.$ === "SPEC.SliceBranch") {
    return true;
  } else {
    return false;
  }
}

function $SPEC$058pick$(_ok_0, _n_0) {
  if (_ok_0) {
    return _n_0;
  } else {
    return {$: "SPEC.Escalate"};
  }
}

function $SPEC$058next_after$(_j_0, _retries_0, _max_retries_0, _depth_0, _max_depth_0, _budget_0) {
  if (_j_0.$ === "SPEC.JudgeRetry") {
    return $SPEC$058pick$(($Bool$and$((_retries_0 < _max_retries_0), _budget_0)), {$: "SPEC.Retry"});
  } else if (_j_0.$ === "SPEC.JudgeSplit") {
    return $SPEC$058pick$(($Bool$and$((_depth_0 < _max_depth_0), _budget_0)), {$: "SPEC.Split"});
  } else if (_j_0.$ === "SPEC.JudgeEscalate") {
    return {$: "SPEC.Escalate"};
  } else {
    return {$: "SPEC.Escalate"};
  }
}

function $SPEC$058rebase$(_clean_0) {
  if (_clean_0) {
    return {$: "SPEC.Reverify"};
  } else {
    return {$: "SPEC.Rebuild"};
  }
}

function $SPEC$058clean_up_ok$(_a_0, _contained_0) {
  if (_a_0.$ === "SPEC.Landed") {
    return _contained_0;
  } else if (_a_0.$ === "SPEC.Discard") {
    const _confirmed_0 = _a_0["confirmed"];
    return _confirmed_0;
  } else {
    return false;
  }
}

function $set$(_m_0) {
  if (_m_0.$ === "SPEC.Off") {
    return false;
  } else {
    return true;
  }
}

function $room$(_m_0) {
  if (_m_0.$ === "SPEC.Off") {
    return true;
  } else {
    const _spent_0 = _m_0["spent"];
    const _cap_0 = _m_0["cap"];
    return (_spent_0 < _cap_0);
  }
}

function $over$(_m_0) {
  if (_m_0.$ === "SPEC.Off") {
    return false;
  } else {
    const _spent_0 = _m_0["spent"];
    const _cap_0 = _m_0["cap"];
    const _grace_0 = _m_0["grace"];
    return $Nat$is_le$(nat_chk(_cap_0 + _grace_0), _spent_0);
  }
}

function $caps_set$(_t_0, _m_0) {
  return $Bool$and$(($set$(_t_0)), ($set$(_m_0)));
}

function $may_start$(_t_0, _m_0, _d_0) {
  return $Bool$and$(($Bool$and$(($room$(_t_0)), ($room$(_m_0)))), ($room$(_d_0)));
}

function $must_stop$(_t_0, _m_0, _d_0) {
  const _x_0 = ($over$(_t_0));
  const _x_1 = ($over$(_m_0));
  const _x_2 = (_x_0 || _x_1);
  const _x_3 = ($over$(_d_0));
  return (_x_2 || _x_3);
}

function $grace_for$(_cap_0, _percent_0) {
  return $Nat$div$(nat_chk(_cap_0 * _percent_0), 100);
}

function $may_take_slot$(_live_0, _cap_0) {
  return (_live_0 < _cap_0);
}

function $lease_expired$(_now_0, _beat_0, _ttl_0) {
  return $Nat$is_le$(nat_chk(_beat_0 + _ttl_0), _now_0);
}

function $may_write$(_r_0) {
  if (_r_0.$ === "SPEC.Main") {
    return false;
  } else if (_r_0.$ === "SPEC.Integration") {
    return true;
  } else if (_r_0.$ === "SPEC.SliceBranch") {
    return true;
  } else {
    return false;
  }
}

function $merge_target$() {
  return {$: "SPEC.Integration"};
}

function $lens_for$(_l_0, _lines_0, _security_0, _stateful_0, _bend_0) {
  if (_l_0.$ === "SPEC.Reviewer") {
    return true;
  } else if (_l_0.$ === "SPEC.AgyReviewer") {
    return (80 < _lines_0);
  } else if (_l_0.$ === "SPEC.SecurityReviewer") {
    return _security_0;
  } else if (_l_0.$ === "SPEC.LawGuard") {
    return _stateful_0;
  } else {
    return _bend_0;
  }
}

function $lens_required$(_r_0, _l_0) {
  const _lines_0 = _r_0["lines"];
  const _security_0 = _r_0["security"];
  const _stateful_0 = _r_0["stateful"];
  const _bend_0 = _r_0["bend"];
  return $lens_for$(_l_0, _lines_0, _security_0, _stateful_0, _bend_0);
}

function $same_lens$(_a_0, _b_0) {
  if (_a_0.$ === "SPEC.Reviewer") {
    if (_b_0.$ === "SPEC.Reviewer") {
      return true;
    } else {
      return false;
    }
  } else if (_a_0.$ === "SPEC.AgyReviewer") {
    if (_b_0.$ === "SPEC.AgyReviewer") {
      return true;
    } else {
      return false;
    }
  } else if (_a_0.$ === "SPEC.SecurityReviewer") {
    if (_b_0.$ === "SPEC.SecurityReviewer") {
      return true;
    } else {
      return false;
    }
  } else if (_a_0.$ === "SPEC.LawGuard") {
    if (_b_0.$ === "SPEC.LawGuard") {
      return true;
    } else {
      return false;
    }
  } else {
    if (_b_0.$ === "SPEC.BendProver") {
      return true;
    } else {
      return false;
    }
  }
}

function $has_pass$(_rs_0, _l_0) {
  if (_rs_0.$ === "Nil") {
    return false;
  } else {
    const _t_0 = _rs_0["head"];
    const _lens_0 = _t_0["lens"];
    const _passed_0 = _t_0["passed"];
    const _same_change_0 = _t_0["same_change"];
    const _rest_0 = _rs_0["tail"];
    const _x_0 = ($Bool$and$(($Bool$and$(($same_lens$(_lens_0, _l_0)), _passed_0)), _same_change_0));
    const _x_1 = ($has_pass$(_rest_0, _l_0));
    return (_x_0 || _x_1);
  }
}

function $verified$(_v_0) {
  const _passed_0 = _v_0["passed"];
  const _clean_0 = _v_0["clean"];
  const _same_commit_0 = _v_0["same_commit"];
  return $Bool$and$(($Bool$and$(_passed_0, _clean_0)), _same_commit_0);
}

function $too_big$(_r_0) {
  const _lines_0 = _r_0["lines"];
  return (300 < _lines_0);
}

function $laws_ok$(_r_0, _approved_0) {
  const _laws_0 = _r_0["laws"];
  return $SPEC$058implies$(_laws_0, _approved_0);
}

function $lens_ok$(_r_0, _rs_0, _l_0) {
  return $SPEC$058implies$(($lens_required$(_r_0, _l_0)), ($has_pass$(_rs_0, _l_0)));
}

function $lenses_ok$(_r_0, _rs_0) {
  const _a_0 = ($lens_ok$(_r_0, _rs_0, {$: "SPEC.Reviewer"}));
  const _b_0 = ($lens_ok$(_r_0, _rs_0, {$: "SPEC.AgyReviewer"}));
  const _c_0 = ($lens_ok$(_r_0, _rs_0, {$: "SPEC.SecurityReviewer"}));
  const _d_0 = ($lens_ok$(_r_0, _rs_0, {$: "SPEC.LawGuard"}));
  const _e_0 = ($lens_ok$(_r_0, _rs_0, {$: "SPEC.BendProver"}));
  return $Bool$and$(($Bool$and$(($Bool$and$(($Bool$and$(_a_0, _b_0)), _c_0)), _d_0)), _e_0);
}

function $may_merge$(_r_0, _v_0, _rs_0, _approved_0) {
  return $Bool$and$(($Bool$and$(($Bool$and$(($verified$(_v_0)), ($Bool$not$(($too_big$(_r_0)))))), ($laws_ok$(_r_0, _approved_0)))), ($lenses_ok$(_r_0, _rs_0)));
}

function $allow$(_ok_0, _n_0) {
  if (_ok_0) {
    return _n_0;
  } else {
    return {$: "SPEC.Escalate"};
  }
}

function $after_failure$(_j_0, _retries_0, _max_retries_0, _depth_0, _max_depth_0, _budget_0) {
  if (_j_0.$ === "SPEC.JudgeRetry") {
    return $allow$(($Bool$and$((_retries_0 < _max_retries_0), _budget_0)), {$: "SPEC.Retry"});
  } else if (_j_0.$ === "SPEC.JudgeSplit") {
    return $allow$(($Bool$and$((_depth_0 < _max_depth_0), _budget_0)), {$: "SPEC.Split"});
  } else if (_j_0.$ === "SPEC.JudgeEscalate") {
    return {$: "SPEC.Escalate"};
  } else {
    return {$: "SPEC.Escalate"};
  }
}

function $after_conflict$(_clean_0) {
  if (_clean_0) {
    return {$: "SPEC.Reverify"};
  } else {
    return {$: "SPEC.Rebuild"};
  }
}

function $may_clean_up$(_a_0, _contained_0) {
  if (_a_0.$ === "SPEC.Landed") {
    return _contained_0;
  } else if (_a_0.$ === "SPEC.Discard") {
    const _confirmed_0 = _a_0["confirmed"];
    return _confirmed_0;
  } else {
    return false;
  }
}

function $Nat$is_le$(_a_0, _b_0) {
  return $Cmp$is_le$(cmp_new(_a_0, _b_0));
}

function $Bool$and$(_a_0, _b_0) {
  if (!_a_0) {
    return false;
  } else {
    return _b_0;
  }
}

function $Bool$not$(_b_0) {
  if (!_b_0) {
    return true;
  } else {
    return false;
  }
}

function $Nat$div$(_a_0, _b_0) {
  return $Pair$fst$(nat_divmod(_a_0, _b_0));
}

function $Cmp$is_le$(_c_0) {
  if (_c_0.$ === "GT") {
    return false;
  } else {
    return true;
  }
}

function $Pair$fst$(_p_0) {
  const _a_0 = _p_0["fst"];
  return _a_0;
}
export default {
  "SPEC.implies": run_lib((a0,a1) => $SPEC$058implies$(a0,a1), 2),
  "SPEC.is_on": run_lib((a0) => $SPEC$058is_on$(a0), 1),
  "SPEC.room": run_lib((a0) => $SPEC$058room$(a0), 1),
  "SPEC.over": run_lib((a0) => $SPEC$058over$(a0), 1),
  "SPEC.required_for": run_lib((a0,a1,a2,a3,a4) => $SPEC$058required_for$(a0,nat_in(a1),a2,a3,a4), 5),
  "SPEC.required": run_lib((a0,a1) => $SPEC$058required$(a0,a1), 2),
  "SPEC.too_big": run_lib((a0) => $SPEC$058too_big$(a0), 1),
  "SPEC.touches_laws": run_lib((a0) => $SPEC$058touches_laws$(a0), 1),
  "SPEC.verified": run_lib((a0) => $SPEC$058verified$(a0), 1),
  "SPEC.lens_is": run_lib((a0,a1) => $SPEC$058lens_is$(a0,a1), 2),
  "SPEC.covered": run_lib((a0,a1) => $SPEC$058covered$(a0,a1), 2),
  "SPEC.all_covered": run_lib((a0,a1) => $SPEC$058all_covered$(a0,a1), 2),
  "SPEC.merge_ok": run_lib((a0,a1,a2,a3) => $SPEC$058merge_ok$(a0,a1,a2,a3), 4),
  "SPEC.captain_ref": run_lib((a0) => $SPEC$058captain_ref$(a0), 1),
  "SPEC.pick": run_lib((a0,a1) => $SPEC$058pick$(a0,a1), 2),
  "SPEC.next_after": run_lib((a0,a1,a2,a3,a4,a5) => $SPEC$058next_after$(a0,nat_in(a1),nat_in(a2),nat_in(a3),nat_in(a4),a5), 6),
  "SPEC.rebase": run_lib((a0) => $SPEC$058rebase$(a0), 1),
  "SPEC.clean_up_ok": run_lib((a0,a1) => $SPEC$058clean_up_ok$(a0,a1), 2),
  "set": run_lib((a0) => $set$(a0), 1),
  "room": run_lib((a0) => $room$(a0), 1),
  "over": run_lib((a0) => $over$(a0), 1),
  "caps_set": run_lib((a0,a1) => $caps_set$(a0,a1), 2),
  "may_start": run_lib((a0,a1,a2) => $may_start$(a0,a1,a2), 3),
  "must_stop": run_lib((a0,a1,a2) => $must_stop$(a0,a1,a2), 3),
  "grace_for": run_lib((a0,a1) => $grace_for$(nat_in(a0),nat_in(a1)), 2),
  "may_take_slot": run_lib((a0,a1) => $may_take_slot$(nat_in(a0),nat_in(a1)), 2),
  "lease_expired": run_lib((a0,a1,a2) => $lease_expired$(nat_in(a0),nat_in(a1),nat_in(a2)), 3),
  "may_write": run_lib((a0) => $may_write$(a0), 1),
  "merge_target": run_lib(() => $merge_target$(), 0),
  "lens_for": run_lib((a0,a1,a2,a3,a4) => $lens_for$(a0,nat_in(a1),a2,a3,a4), 5),
  "lens_required": run_lib((a0,a1) => $lens_required$(a0,a1), 2),
  "same_lens": run_lib((a0,a1) => $same_lens$(a0,a1), 2),
  "has_pass": run_lib((a0,a1) => $has_pass$(a0,a1), 2),
  "verified": run_lib((a0) => $verified$(a0), 1),
  "too_big": run_lib((a0) => $too_big$(a0), 1),
  "laws_ok": run_lib((a0,a1) => $laws_ok$(a0,a1), 2),
  "lens_ok": run_lib((a0,a1,a2) => $lens_ok$(a0,a1,a2), 3),
  "lenses_ok": run_lib((a0,a1) => $lenses_ok$(a0,a1), 2),
  "may_merge": run_lib((a0,a1,a2,a3) => $may_merge$(a0,a1,a2,a3), 4),
  "allow": run_lib((a0,a1) => $allow$(a0,a1), 2),
  "after_failure": run_lib((a0,a1,a2,a3,a4,a5) => $after_failure$(a0,nat_in(a1),nat_in(a2),nat_in(a3),nat_in(a4),a5), 6),
  "after_conflict": run_lib((a0) => $after_conflict$(a0), 1),
  "may_clean_up": run_lib((a0,a1) => $may_clean_up$(a0,a1), 2),
};
