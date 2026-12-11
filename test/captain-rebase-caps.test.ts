import { describe, expect, test } from "bun:test";
import { prepareSliceWorktree, verifySlice } from "../src/captain/git-refinery.js";
import { decide } from "../src/captain/step/decide.js";
import { runStep } from "../src/captain/step/runner.js";
import type { Effect, Snapshot } from "../src/captain/step/types.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { MissionRecord, RebaseRecord } from "../src/captain/types.js";
import { commitFile, FakeHost, fast, missionFixture, slice, withRepo } from "./step-fixtures.js";

/** Slice `a` reopened by a rebuild (`rebasing: false`) or left mid-rebase (`rebasing: true`). */
function reopened(mission: MissionRecord, rebasing: boolean): Snapshot {
  const record: RebaseRecord = {
    missionSlug: "p",
    sliceId: "a",
    rebasing,
    rebuilds: 1,
    conflictFiles: ["a/file.txt"],
    conflictOnto: null,
    updatedAt: 1,
  };
  return {
    mission,
    slices: [slice("a", "in_progress", { worktreePath: "/wt/a" })],
    workers: [],
    settled: [],
    observations: [],
    rebases: [record],
    integrationHead: "h",
    now: 1,
  };
}

const paused = (): MissionRecord => ({ ...missionFixture("p"), status: "paused" });
const atCap = (): MissionRecord => {
  const m = missionFixture("p");
  return { ...m, caps: { ...m.caps, tokens: 1_000 }, spend: { ...m.spend, tokens: 1_000 } };
};
const builders = (effects: Effect[]) =>
  effects.filter((e) => e.kind === "startWorker" && e.role === "builder");

/** Slice `a`, completed, verified and reviewed, whose branch conflicts with the integration branch. */
async function conflicted(store: CaptainStore, slug: string): Promise<void> {
  const mission = store.initMission({ slug, goal: slug });
  store.addSlice({ missionSlug: slug, id: "a", title: "A", scopeGlobs: ["a/**"] });
  store.claimSlice(slug, "a");
  const wt = prepareSliceWorktree(store, slug, "a").worktreePath;
  commitFile(wt, "a/file.txt", "slice\n");
  store.markSliceCompleted(slug, "a");
  const rc = await verifySlice(store, slug, "a", { commands: ["true"] });
  for (const lens of rc.risk.lenses) {
    store.recordReview(slug, "a", {
      lens,
      runner: "fake",
      passed: true,
      patchId: rc.patchId,
      findings: "ok",
      recordedAt: 1,
    });
  }
  commitFile(mission.integrationDir, "a/file.txt", "other\n");
}

describe("Captain rebase path behind the caps gate (4.4a on 4.3a)", () => {
  test("a rebuilt slice gets its builder only while the mission is active and under its caps", () => {
    expect(builders(decide(reopened(missionFixture("p"), false)))).toHaveLength(1);
    expect(builders(decide(reopened(paused(), false)))).toEqual([]);
    const capped = decide(reopened(atCap(), false));
    expect(builders(capped)).toEqual([]);
    expect(capped.map((e) => e.kind)).toContain("pause");
  });

  test("a slice left mid-rebase is recovered, paused or capped, and gets no builder in that step", () => {
    for (const mission of [missionFixture("p"), paused(), atCap()]) {
      const effects = decide(reopened(mission, true));
      expect(effects.filter((e) => e.kind === "recover")).toHaveLength(1);
      expect(builders(effects)).toEqual([]);
    }
  });

  test(
    "a conflicted merge reopens the slice for a rebuild; while the mission is paused no builder starts",
    withRepo(async (_repo, store) => {
      await conflicted(store, "r");
      const host = new FakeHost({ a: { hang: true } });
      await runStep(store, "r", { host, ...fast });
      expect(store.getSlice("r", "a")?.status).toBe("in_progress");
      expect(store.getRebase("r", "a")?.rebuilds).toBe(1);
      expect(host.started).toEqual([]);

      expect(store.meter.pause("r", "caps", "Cap reached: tokens 1000/1000", 2)).toBe(true);
      for (let i = 0; i < 3; i += 1) await runStep(store, "r", { host, ...fast });
      expect(host.started).toEqual([]);
      expect(store.getSlice("r", "a")?.status).toBe("in_progress");
    }),
  );
});
