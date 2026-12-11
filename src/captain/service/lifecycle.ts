import { sliceOutcomes } from "../scope.js";
import type { CaptainStore } from "../store.js";
import { type CommandRunner, firstLine } from "./exec.js";

/** What `disableWhenDone` did. */
export type DisableOutcome =
  | { kind: "kept"; unfinished: string[] }
  | { kind: "disabled"; unit: string }
  | { kind: "failed"; reason: string };

/** A unit name `start` writes: `pi-fabric-captain@<escaped path>.service`, one word, no slash. */
export const UNIT_NAME = /^pi-fabric-captain@[^/\s]+\.service$/;

/**
 * The repo's missions the service still has to drive, by slug: active or paused, with some slice not
 * done (merged, or split with every part merged). A blocked slice is not done, so its mission stays
 * unfinished until a human answers its card. Completed and aborted missions are finished.
 */
export function unfinishedMissions(store: CaptainStore): string[] {
  return store
    .listMissions()
    .filter((m) => m.status === "active" || m.status === "paused")
    .filter((m) => {
      const outcomes = sliceOutcomes(store.listSlices(m.slug));
      return [...outcomes.values()].some((o) => o !== "done");
    })
    .map((m) => m.slug)
    .sort();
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
