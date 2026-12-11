#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sliceOutcomes } from "./captain/scope.js";
import { HcWorkerHost } from "./captain/step/hc-host.js";
import { type JudgeHost, PiFabricJudgeHost } from "./captain/step/judge.js";
import { runMission } from "./captain/step/runner.js";
import type { AppliedEffect, WorkerHost } from "./captain/step/types.js";
import { CaptainStore } from "./captain/store.js";
import { CliHerdrClient } from "./herdr/hc-client.js";

const USAGE = "usage: pi-fabric-captain run <repo> <slug> [--interval <seconds>]";

export interface CliDeps {
  /** Default: `hc` through `CliHerdrClient`. */
  host?: WorkerHost;
  /** Default: `pi-fabric -p --mode json`, but only with the default host. */
  judge?: JudgeHost;
  out?: (line: string) => void;
  err?: (line: string) => void;
  wait?: (ms: number) => Promise<void>;
}

/** One short line for an applied effect: step, kind, slice, then what happened. */
export function formatEffect(step: number, { effect, result }: AppliedEffect): string {
  const parts = [`step ${step}`, effect.kind, effect.sliceId];
  if (effect.kind === "startWorker" || effect.kind === "settle") parts.push(effect.role);
  if (effect.kind === "recordReview") parts.push(effect.lens, effect.passed ? "pass" : "fail");
  if (effect.kind === "settle")
    parts.push(effect.verdict ? `${effect.outcome}/${effect.verdict}` : effect.outcome);
  if ("workerId" in effect && effect.workerId) parts.push(effect.workerId.slice(0, 8));
  if (effect.kind === "block" || effect.kind === "fail" || effect.kind === "escalate") {
    parts.push(`(${effect.reason})`);
  }
  if (effect.kind === "fail" && result.ok && typeof result.next === "string") parts.push(`-> ${result.next}`);
  parts.push(result.ok ? "ok" : `refused: ${result.reason}`);
  return parts.join(" ");
}

/**
 * `run <repo> <slug>`: steps the mission in the foreground until it has nothing left to do.
 * Returns 0 when every slice is done (merged, or split with every part merged), 1 when any slice ends
 * blocked or unmerged, 2 on a usage or run error.
 */
export async function main(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const err = deps.err ?? ((line: string) => console.error(line));
  const [cmd, repo, slug, ...rest] = argv;
  const seconds = rest.length === 0 ? 5 : rest.length === 2 && rest[0] === "--interval" ? Number(rest[1]) : 0;
  const intervalMs = seconds * 1000;
  if (cmd !== "run" || !repo || !slug || !(intervalMs > 0)) {
    err(USAGE);
    return 2;
  }
  const root = path.resolve(repo);
  if (!fs.existsSync(path.join(root, ".pi", "captains", "captain.sqlite"))) {
    err(`No Captain store in ${root}`);
    return 2;
  }
  let store: CaptainStore | undefined;
  try {
    store = new CaptainStore(root);
    if (!store.getMission(slug)) {
      err(`No mission ${slug} in ${root}`);
      return 2;
    }
    const host = deps.host ?? new HcWorkerHost({ client: new CliHerdrClient() });
    // A caller that brings its own worker host brings its own judge, or none (failures escalate).
    const judge = deps.host ? deps.judge : (deps.judge ?? new PiFabricJudgeHost());
    await runMission(store, slug, {
      host,
      judge,
      intervalMs,
      wait: deps.wait,
      onStep: (r) => {
        for (const a of r.applied) out(formatEffect(r.step, a));
      },
    });
    const slices = store.listSlices(slug);
    const counts = new Map<string, number>();
    for (const s of slices) counts.set(s.status, (counts.get(s.status) ?? 0) + 1);
    out(`mission ${slug}: ${[...counts].map(([status, n]) => `${n} ${status}`).join(", ") || "no slices"}`);
    const outcome = sliceOutcomes(slices);
    for (const s of slices.filter((x) => x.status === "split")) {
      const parts = slices.filter((x) => x.parentSliceId === s.id).map((x) => `${x.id} ${x.status}`);
      out(`split ${s.id} (${outcome.get(s.id)}): ${parts.join(", ") || "no parts"}`);
    }
    const unmerged = slices.filter((s) => s.status !== "split" && outcome.get(s.id) !== "done");
    for (const s of unmerged) out(`${s.status} ${s.id}: ${s.lastError ?? "no reason recorded"}`);
    return slices.every((s) => outcome.get(s.id) === "done") ? 0 : 1;
  } catch (e) {
    err(`run ${slug} failed: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  } finally {
    store?.close();
  }
}

const entry = process.argv[1];
if (entry && fs.realpathSync(entry) === fileURLToPath(import.meta.url)) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
