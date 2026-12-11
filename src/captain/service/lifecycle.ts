import { sliceOutcomes } from "../scope.js";
import type { CaptainStore } from "../store.js";
import { type CommandRunner, firstLine } from "./exec.js";
import { RUN_EXIT } from "./types.js";

/** What `disableWhenDone` did. */
export type DisableOutcome =
  | { kind: "kept"; unfinished: string[] }
  | { kind: "disabled"; unit: string }
  | { kind: "failed"; reason: string };

/** A unit name `start` writes: `pi-fabric-captain@<escaped path>.service`, one word, no slash. */
export const UNIT_NAME = /^pi-fabric-captain@[^/\s]+\.service$/;

/**
 * The repo's missions the service still has to drive, by slug: active or paused, with no slice yet or
 * some slice not done (merged, or split with every part merged). A blocked slice is not done, so its
 * mission stays unfinished until a human answers its card. An empty mission is still being planned, so it
 * is unfinished too. Completed and aborted missions are finished.
 */
export function unfinishedMissions(store: CaptainStore): string[] {
  return store
    .listMissions()
    .filter((m) => m.status === "active" || m.status === "paused")
    .filter((m) => {
      const outcomes = [...sliceOutcomes(store.listSlices(m.slug)).values()];
      return outcomes.length === 0 || outcomes.some((o) => o !== "done");
    })
    .map((m) => m.slug)
    .sort();
}

/** One of `RUN_EXIT`'s codes. */
export type RunExitCode = (typeof RUN_EXIT)[keyof typeof RUN_EXIT];

/**
 * Prints where one mission stands and returns its code: `merged` only when it has slices and every one
 * is done; `paused` when it is paused with work left (and why); else `blocked`, which an empty mission is too.
 */
export function missionExit(store: CaptainStore, slug: string, out: (line: string) => void): RunExitCode {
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
  if (slices.length > 0 && slices.every((s) => outcome.get(s.id) === "done")) return RUN_EXIT.merged;
  if (store.getMission(slug)?.status === "paused") {
    out(`paused ${slug}: ${store.meter.lastPause(slug)?.reason ?? "no reason recorded"}`);
    return RUN_EXIT.paused;
  }
  if (slices.length === 0) out(`blocked ${slug}: it has no slices to drive`);
  return RUN_EXIT.blocked;
}

/**
 * Plan: the service disables itself when its repo has no unfinished missions. Runs
 * `systemctl --user disable <unit>` without `--now`: the caller is the unit's own process and exits
 * next, so the unit stops on its own and no boot starts it again. `start` enables it again for the next
 * mission. With any mission unfinished the unit stays enabled, so a reboot comes back to it.
 */
export function disableWhenDone(store: CaptainStore, unit: string, run: CommandRunner): DisableOutcome {
  const unfinished = unfinishedMissions(store);
  if (unfinished.length > 0) return { kind: "kept", unfinished };
  const r = run("systemctl", ["--user", "disable", unit]);
  if (r.status === 0) return { kind: "disabled", unit };
  return { kind: "failed", reason: `systemctl --user disable ${unit} failed: ${firstLine(r)}` };
}
