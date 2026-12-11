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
  read(workers: readonly WorkerRecord[]): Promise<ReadonlyMap<string, number>>;
}

/**
 * A source whose read failed or timed out this step. The step reads the same workers again next step,
 * settled ones included, until a read succeeds, so their tokens are charged then. A source that never
 * succeeds charges nothing: the runner records each failure as a `meter.token_error` event and the CLI
 * prints it.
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

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`read timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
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
  const reads = await Promise.allSettled(
    sources.map((s) =>
      withTimeout(
        Promise.resolve().then(() => s.read(workers)),
        timeoutMs,
      ),
    ),
  );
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
