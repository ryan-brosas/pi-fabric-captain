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

/** A source whose read failed this step. Its workers' tokens are charged on a later read. */
export interface TokenReadError {
  source: string;
  error: string;
}

/**
 * Total tokens per worker id across `sources`. A source that throws, or reports a value that is not a
 * whole number, is skipped for this step: totals are running, so nothing is lost, only charged later.
 */
export async function readTokens(
  sources: readonly TokenSource[],
  workers: readonly WorkerRecord[],
): Promise<{ usage: Record<string, number>; errors: TokenReadError[] }> {
  const usage: Record<string, number> = {};
  const errors: TokenReadError[] = [];
  if (workers.length === 0) return { usage, errors };
  const reads = await Promise.allSettled(sources.map((s) => s.read(workers)));
  reads.forEach((r, i) => {
    const source = sources[i]?.name ?? String(i);
    if (r.status === "rejected") {
      errors.push({ source, error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
      return;
    }
    const bad = [...r.value].find(([, n]) => !Number.isSafeInteger(n) || n < 0);
    if (bad) {
      errors.push({ source, error: `worker ${bad[0]} read ${String(bad[1])} tokens` });
      return;
    }
    for (const [id, n] of r.value) usage[id] = (usage[id] ?? 0) + n;
  });
  return { usage, errors };
}
