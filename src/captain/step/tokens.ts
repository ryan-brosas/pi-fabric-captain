import type { WorkerRecord } from "../types.js";

/**
 * Where a step reads worker tokens. Each source knows some workers and reports, for each, the tokens it
 * has used since it started: a running total that never falls. Sources must not overlap: a step adds
 * their readings.
 *
 * Herdr `pi` workers have none: `hc run` gives a template terminal the core's environment, not the
 * caller's, so Captain can't point each one at its own `PI_CODING_AGENT_SESSION_DIR` (4.3 prereq). They
 * count toward minutes only, and so does `agy`. Judges (4.2) plug in a source that reads Fabric's ledger.
 */
export interface TokenSource {
  readonly name: string;
  /**
   * `signal` aborts when the read times out (`TOKEN_READ_TIMEOUT_MS`). A source must honor it: stop its
   * work and kill any process it started. Until a read settles, later steps skip this source (and count
   * the skip as a failed read), so a source holds at most one read at a time.
   */
  read(workers: readonly WorkerRecord[], signal: AbortSignal): Promise<ReadonlyMap<string, number>>;
}

/**
 * A source whose read failed or timed out this step. The step reads the same workers again next step,
 * settled ones included, until a read succeeds, so their tokens are charged then. The runner records
 * each failure as a `meter.token_error` event and the CLI prints it. After `TOKEN_READ_FAILURE_LIMIT`
 * failed reads in a row for a settled worker the mission pauses (`meterPhase`).
 */
export interface TokenReadError {
  source: string;
  /** At most `TOKEN_ERROR_MAX` characters: sources may put paths or secrets in their errors. */
  error: string;
}

/** How long one source's read may take before it counts as failed. */
export const TOKEN_READ_TIMEOUT_MS = 10_000;

/** Longest error text kept from a source. */
export const TOKEN_ERROR_MAX = 200;

/** Sources with a read still running, from this step or an earlier one. */
const running = new WeakSet<TokenSource>();

/** One read of `s`, aborted and failed after `ms`; refused while the source's last read still runs. */
function readOnce(s: TokenSource, workers: readonly WorkerRecord[], ms: number) {
  if (running.has(s)) return Promise.reject(new Error("skipped: its previous read is still running"));
  running.add(s);
  const abort = new AbortController();
  const read = Promise.resolve().then(() => s.read(workers, abort.signal));
  read.then(
    () => running.delete(s),
    () => running.delete(s),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`read timed out after ${ms} ms`);
      abort.abort(err);
      reject(err);
    }, ms);
  });
  return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Total tokens per worker id across `sources`. A source that throws, takes longer than `timeoutMs`, or
 * reports a value that is not a whole number, is skipped for this step and returned in `errors`.
 */
export async function readTokens(
  sources: readonly TokenSource[],
  workers: readonly WorkerRecord[],
  timeoutMs = TOKEN_READ_TIMEOUT_MS,
): Promise<{ usage: Record<string, number>; errors: TokenReadError[] }> {
  const usage: Record<string, number> = {};
  const errors: TokenReadError[] = [];
  if (workers.length === 0) return { usage, errors };
  const reads = await Promise.allSettled(sources.map((s) => readOnce(s, workers, timeoutMs)));
  const fail = (source: string, error: string) =>
    errors.push({ source, error: error.slice(0, TOKEN_ERROR_MAX) });
  reads.forEach((r, i) => {
    const source = (sources[i]?.name ?? String(i)).slice(0, TOKEN_ERROR_MAX);
    if (r.status === "rejected") {
      fail(source, r.reason instanceof Error ? r.reason.message : String(r.reason));
      return;
    }
    const bad = [...r.value].find(([, n]) => !Number.isSafeInteger(n) || n < 0);
    if (bad) {
      fail(source, `worker ${bad[0]} read ${String(bad[1])} tokens`);
      return;
    }
    for (const [id, n] of r.value) usage[id] = (usage[id] ?? 0) + n;
  });
  return { usage, errors };
}
