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
  return {$: a < b ? "LT" : a === b ? "EQ" : "GT"};
}

function tup_new(a, b) {
  return {$: "Tuple", fst: a, snd: b};
}

function nat_divmod(a, b) {
  return tup_new(b && Math.trunc(a / b), b ? a % b : a);
}

function nat_chk(n) {
  if (n > 281474976710655) {
    throw "bend: a Nat past the largest immediate 2^48-1";
  }
  return n;
}

function nat_in(n) {
  if (!Number.isInteger(n) || n < 0 || n > 2 ** 53) {
    throw "bend: expected a Nat host number: an integer from 0 to 2^53";
  }
  return n;
}

function f32_show(x) {
  let s = "nan";
  for (let p = 1; x === x && p <= 9 && f32_round(s) !== x; p += 1) {
    s = String(Number(x.toExponential(p - 1)));
  }
  return (Object.is(x, -0) ? "-0" : s).replace("Infinity", "inf");
}

function f32_bits(x) {
  return new Uint32Array(new Float32Array([x]).buffer)[0];
}

function f32_from_bits(u) {
  return new Float32Array(new Uint32Array([u]).buffer)[0];
}

function f32_read(s) {
  const re = /^[\t\n\v\f\r ]*[+-]?((\d+(?:\.\d*)?|\.\d+)(e[+-]?\d+)?|inf(inity)?|nan)$/i;
  return re.test(s) ? {$: "Some", value: f32_round(
    s.replace(/inf\w*/i, "Infinity"))} : {$: "None"};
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

const char_new = function char_new(c) {
  return c < 55296 ? String.fromCharCode(c) : c >= 57344 && c <= 1114111 ? String.fromCodePoint(c) : String.fromCharCode(56320, c >>> 22, c >>> 11 & 2047, c & 2047);
};

function char_len(s, at = 0) {
  const c = s.codePointAt(at);
  return c === 0xDC00 ? 4 : c > 0xFFFF ? 2 : 1;
}

function char_code(s) {
  return s.length < 4 ? s.codePointAt(0)
    : (s.charCodeAt(1) << 22 | s.charCodeAt(2) << 11 | s.charCodeAt(3)) >>> 0;
}

function string_contains(s, p) {
  // A match starts at a Char, not inside a packed U32 code.
  for (let at = 0; at <= s.length; at += char_len(s, at)) {
    if (s.startsWith(p, at)) {
      return true;
    }
  }
  return false;
}

function str_out(s) {
  return s.replace(/\uDC00[^]{3}/gu, "\uFFFD");
}

function str_in(s) {
  return s.replace(/\p{Cs}/gu, "\uFFFD");
}

// Array
// =====

function array_new(d, v, lgs) {
  if (d > 31 - lgs) {
    throw "bend: an array past the deepest block class 31 (depth + log2 words per cell)";
  }
  return Array(2 ** d).fill(v);
}

function array_node(a, b) {
  if (a.length !== b.length) {
    throw "bend: runtime fail-stop";
  }
  return a.concat(b);
}

function array_swap(a, i, v) {
  const old = a[i &= a.length - 1];
  a[i] = v;
  return tup_new(a, old);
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
const io_file_append = new Set();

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

function $set(_m_0) {
  if (_m_0.$ === "Off") {
    return false;
  } else {
    return true;
  }
}

function $room(_m_0) {
  if (_m_0.$ === "Off") {
    return true;
  } else {
    const _spent_0 = _m_0["spent"];
    const _cap_0 = _m_0["cap"];
    return (_spent_0 < _cap_0);
  }
}

function $over(_m_0) {
  if (_m_0.$ === "Off") {
    return false;
  } else {
    const _spent_0 = _m_0["spent"];
    const _cap_0 = _m_0["cap"];
    const _grace_0 = _m_0["grace"];
    return $Nat_is_le(nat_chk(_cap_0 + _grace_0), _spent_0);
  }
}

function $caps_set(_t_0, _m_0) {
  return $Bool_and($$set(_t_0), $$set(_m_0));
}

function $may_start(_t_0, _m_0, _d_0) {
  return $Bool_and($$Bool_and($$room(_t_0), $$room(_m_0)), $$room(_d_0));
}

function $may_start_read(_t_0, _m_0, _d_0, _read_failed_0) {
  return $Bool_and($$may_start(_t_0, _m_0, _d_0), $$Bool_not($$Bool_and($$set(_t_0), _read_failed_0)));
}

function $blind_pause(_t_0, _blind_0) {
  return $Bool_and($$set(_t_0), _blind_0);
}

function $must_stop(_t_0, _m_0, _d_0) {
  const _x_0 = $$over(_t_0);
  const _x_1 = $$over(_m_0);
  const _x_2 = (_x_0 || _x_1);
  const _x_3 = $$over(_d_0);
  return (_x_2 || _x_3);
}

function $grace_for(_cap_0, _percent_0) {
  return $Nat_div(nat_chk(_cap_0 * _percent_0), 100);
}

function $may_take_slot(_live_0, _cap_0) {
  return (_live_0 < _cap_0);
}

function $lease_expired(_now_0, _beat_0, _ttl_0) {
  return $Nat_is_le(nat_chk(_beat_0 + _ttl_0), _now_0);
}

function $may_write(_r_0) {
  if (_r_0.$ === "Main") {
    return false;
  } else if (_r_0.$ === "Integration") {
    return true;
  } else if (_r_0.$ === "SliceBranch") {
    return true;
  } else {
    return false;
  }
}

function $merge_target() {
  return {$: "Integration"};
}

function $lens_for(_l_0, _lines_0, _security_0, _stateful_0, _bend_0) {
  if (_l_0.$ === "Reviewer") {
    return true;
  } else if (_l_0.$ === "AgyReviewer") {
    return (80 < _lines_0);
  } else if (_l_0.$ === "SecurityReviewer") {
    return _security_0;
  } else if (_l_0.$ === "LawGuard") {
    return _stateful_0;
  } else {
    return _bend_0;
  }
}

function $lens_required(_r_0, _l_0) {
  const _lines_0 = _r_0["lines"];
  const _security_0 = _r_0["security"];
  const _stateful_0 = _r_0["stateful"];
  const _bend_0 = _r_0["bend"];
  return $lens_for(_l_0, _lines_0, _security_0, _stateful_0, _bend_0);
}

function $same_lens(_a_0, _b_0) {
  if (_a_0.$ === "Reviewer") {
    if (_b_0.$ === "Reviewer") {
      return true;
    } else {
      return false;
    }
  } else if (_a_0.$ === "AgyReviewer") {
    if (_b_0.$ === "AgyReviewer") {
      return true;
    } else {
      return false;
    }
  } else if (_a_0.$ === "SecurityReviewer") {
    if (_b_0.$ === "SecurityReviewer") {
      return true;
    } else {
      return false;
    }
  } else if (_a_0.$ === "LawGuard") {
    if (_b_0.$ === "LawGuard") {
      return true;
    } else {
      return false;
    }
  } else {
    if (_b_0.$ === "BendProver") {
      return true;
    } else {
      return false;
    }
  }
}

function $has_pass(_rs_0, _l_0) {
  if (_rs_0.$ === "Nil") {
    return false;
  } else {
    const _t_0 = _rs_0["head"];
    const _lens_0 = _t_0["lens"];
    const _passed_0 = _t_0["passed"];
    const _same_change_0 = _t_0["same_change"];
    const _rest_0 = _rs_0["tail"];
    const _x_0 = $$Bool_and($$Bool_and($$same_lens(_lens_0, _l_0), _passed_0), _same_change_0);
    const _x_1 = $$has_pass(_rest_0, _l_0);
    return (_x_0 || _x_1);
  }
}

function $verified(_v_0) {
  const _passed_0 = _v_0["passed"];
  const _clean_0 = _v_0["clean"];
  const _same_commit_0 = _v_0["same_commit"];
  return $Bool_and($$Bool_and(_passed_0, _clean_0), _same_commit_0);
}

function $too_big(_r_0) {
  const _lines_0 = _r_0["lines"];
  const _x_0 = (300 );
  return (_x_0 < _lines_0);
}

function $laws_ok(_r_0, _approved_0) {
  const _laws_0 = _r_0["laws"];
  return $SPEC_implies(_laws_0, _approved_0);
}

function $lens_ok(_r_0, _rs_0, _l_0) {
  return $SPEC_implies($$lens_required(_r_0, _l_0), $$has_pass(_rs_0, _l_0));
}

function $lenses_ok(_r_0, _rs_0) {
  const _a_0 = $$lens_ok(_r_0, _rs_0, {$: "Reviewer"});
  const _b_0 = $$lens_ok(_r_0, _rs_0, {$: "AgyReviewer"});
  const _c_0 = $$lens_ok(_r_0, _rs_0, {$: "SecurityReviewer"});
  const _d_0 = $$lens_ok(_r_0, _rs_0, {$: "LawGuard"});
  const _e_0 = $$lens_ok(_r_0, _rs_0, {$: "BendProver"});
  return $Bool_and($$Bool_and($$Bool_and($$Bool_and(_a_0, _b_0), _c_0), _d_0), _e_0);
}

function $may_merge(_r_0, _v_0, _rs_0, _approved_0) {
  return $Bool_and($$Bool_and($$Bool_and($$verified(_v_0), $$Bool_not($$too_big(_r_0))), $$laws_ok(_r_0, _approved_0)), $$lenses_ok(_r_0, _rs_0));
}

function $allow(_ok_0, _n_0) {
  if (_ok_0) {
    return _n_0;
  } else {
    return {$: "Escalate"};
  }
}

function $hard_lens(_l_0) {
  if (_l_0.$ === "Reviewer") {
    return false;
  } else if (_l_0.$ === "AgyReviewer") {
    return false;
  } else if (_l_0.$ === "SecurityReviewer") {
    return true;
  } else if (_l_0.$ === "LawGuard") {
    return true;
  } else {
    return true;
  }
}

function $hard(_c_0) {
  if (_c_0.$ === "WorkFailed") {
    return false;
  } else {
    const _lens_0 = _c_0["lens"];
    return $hard_lens(_lens_0);
  }
}

function $judged(_j_0, _retries_0, _max_retries_0, _depth_0, _max_depth_0, _budget_0) {
  if (_j_0.$ === "JudgeRetry") {
    return $allow($$Bool_and((_retries_0 < _max_retries_0), _budget_0), {$: "Retry"});
  } else if (_j_0.$ === "JudgeSplit") {
    return $allow($$Bool_and((_depth_0 < _max_depth_0), _budget_0), {$: "Split"});
  } else if (_j_0.$ === "JudgeEscalate") {
    return {$: "Escalate"};
  } else {
    return {$: "Escalate"};
  }
}

function $after_failure(_c_0, _j_0, _retries_0, _max_retries_0, _depth_0, _max_depth_0, _budget_0) {
  return $allow($$Bool_not($$hard(_c_0)), $$judged(_j_0, _retries_0, _max_retries_0, _depth_0, _max_depth_0, _budget_0));
}

function $after_conflict(_clean_0) {
  if (_clean_0) {
    return {$: "Reverify"};
  } else {
    return {$: "Rebuild"};
  }
}

function $may_clean_up(_a_0, _contained_0) {
  if (_a_0.$ === "Landed") {
    return _contained_0;
  } else if (_a_0.$ === "Discard") {
    const _confirmed_0 = _a_0["confirmed"];
    return _confirmed_0;
  } else {
    return false;
  }
}

function $Nat_is_le(_a_0, _b_0) {
  return $Cmp_is_le(cmp_new(_a_0, _b_0));
}

function $Bool_and(_a_0, _b_0) {
  if (!_a_0) {
    return false;
  } else {
    return _b_0;
  }
}

function $Bool_not(_b_0) {
  if (!_b_0) {
    return true;
  } else {
    return false;
  }
}

function $Nat_div(_a_0, _b_0) {
  return $Nat_div_go(nat_divmod(_a_0, _b_0));
}

function $SPEC_implies(_a_0, _b_0) {
  if (_a_0) {
    return _b_0;
  } else {
    return true;
  }
}

function $Cmp_is_le(_c_0) {
  if (_c_0.$ === "GT") {
    return false;
  } else {
    return true;
  }
}

function $Nat_div_go(_p_0) {
  const _q_0 = _p_0["fst"];
  return _q_0;
}

const $$set = $set;
const $$room = $room;
const $$Bool_and = $Bool_and;
const $$may_start = $may_start;
const $$Bool_not = $Bool_not;
const $$over = $over;
const $$same_lens = $same_lens;
const $$has_pass = $has_pass;
const $$lens_required = $lens_required;
const $$lens_ok = $lens_ok;
const $$verified = $verified;
const $$too_big = $too_big;
const $$laws_ok = $laws_ok;
const $$lenses_ok = $lenses_ok;
const $$hard = $hard;
const $$judged = $judged;export default {
  "set": run_lib((a0) => run_loop($set(a0)), 1),
  "room": run_lib((a0) => run_loop($room(a0)), 1),
  "over": run_lib((a0) => run_loop($over(a0)), 1),
  "caps_set": run_lib((a0,a1) => run_loop($caps_set(a0,a1)), 2),
  "may_start": run_lib((a0,a1,a2) => run_loop($may_start(a0,a1,a2)), 3),
  "may_start_read": run_lib((a0,a1,a2,a3) => run_loop($may_start_read(a0,a1,a2,a3)), 4),
  "blind_pause": run_lib((a0,a1) => run_loop($blind_pause(a0,a1)), 2),
  "must_stop": run_lib((a0,a1,a2) => run_loop($must_stop(a0,a1,a2)), 3),
  "grace_for": run_lib((a0,a1) => run_loop($grace_for(nat_in(a0),nat_in(a1))), 2),
  "may_take_slot": run_lib((a0,a1) => run_loop($may_take_slot(nat_in(a0),nat_in(a1))), 2),
  "lease_expired": run_lib((a0,a1,a2) => run_loop($lease_expired(nat_in(a0),nat_in(a1),nat_in(a2))), 3),
  "may_write": run_lib((a0) => run_loop($may_write(a0)), 1),
  "merge_target": run_lib(() => run_loop($merge_target()), 0),
  "lens_for": run_lib((a0,a1,a2,a3,a4) => run_loop($lens_for(a0,nat_in(a1),a2,a3,a4)), 5),
  "lens_required": run_lib((a0,a1) => run_loop($lens_required(a0,a1)), 2),
  "same_lens": run_lib((a0,a1) => run_loop($same_lens(a0,a1)), 2),
  "has_pass": run_lib((a0,a1) => run_loop($has_pass(a0,a1)), 2),
  "verified": run_lib((a0) => run_loop($verified(a0)), 1),
  "too_big": run_lib((a0) => run_loop($too_big(a0)), 1),
  "laws_ok": run_lib((a0,a1) => run_loop($laws_ok(a0,a1)), 2),
  "lens_ok": run_lib((a0,a1,a2) => run_loop($lens_ok(a0,a1,a2)), 3),
  "lenses_ok": run_lib((a0,a1) => run_loop($lenses_ok(a0,a1)), 2),
  "may_merge": run_lib((a0,a1,a2,a3) => run_loop($may_merge(a0,a1,a2,a3)), 4),
  "allow": run_lib((a0,a1) => run_loop($allow(a0,a1)), 2),
  "hard_lens": run_lib((a0) => run_loop($hard_lens(a0)), 1),
  "hard": run_lib((a0) => run_loop($hard(a0)), 1),
  "judged": run_lib((a0,a1,a2,a3,a4,a5) => run_loop($judged(a0,nat_in(a1),nat_in(a2),nat_in(a3),nat_in(a4),a5)), 6),
  "after_failure": run_lib((a0,a1,a2,a3,a4,a5,a6) => run_loop($after_failure(a0,a1,nat_in(a2),nat_in(a3),nat_in(a4),nat_in(a5),a6)), 7),
  "after_conflict": run_lib((a0) => run_loop($after_conflict(a0)), 1),
  "may_clean_up": run_lib((a0,a1) => run_loop($may_clean_up(a0,a1)), 2),
};
