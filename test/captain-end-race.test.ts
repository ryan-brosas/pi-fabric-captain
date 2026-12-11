import { describe, expect, test } from "bun:test";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SliceFrozenError } from "../src/captain/frozen.js";
import { prepareBaseWorktree } from "../src/captain/git-refinery.js";
import { runStep } from "../src/captain/step/runner.js";
import type { AppliedEffect } from "../src/captain/step/types.js";
import type { CaptainStore } from "../src/captain/store.js";
import { FakeHost, fast, git, withRepo } from "./step-fixtures.js";

function sql(store: CaptainStore, statement: string): void {
  const db = new DatabaseSync(store.dbPath);
  try {
    db.exec(statement);
  } finally {
    db.close();
  }
}

const mission = (store: CaptainStore) => {
  const m = store.initMission({ slug: "m", goal: "Race", caps: { tokens: 10_000, minutes: 1000 } });
  store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
  return m;
};

/** Ends mission m right after the first applied effect of this kind: another run's End, between decide and apply. */
const endAfter = (store: CaptainStore, kind: AppliedEffect["effect"]["kind"]) => {
  let done = false;
  return ({ effect }: AppliedEffect) => {
    if (done || effect.kind !== kind) return;
    done = true;
    expect(store.meter.end("m", "another run", Date.now())).toBe(true);
  };
};

const resultOf = (applied: AppliedEffect[], kind: string) =>
  applied.find((a) => a.effect.kind === kind)?.result;

describe("End from an overlapping run: no slice write lands after it (Q45 review)", () => {
  test(
    "markSliceCompleted, markSliceIntegrated, releaseSlice and failures.escalate refuse a dropped slice and an ended mission",
    withRepo(async (_repo, store) => {
      mission(store);
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      sql(store, "UPDATE slices SET status = 'dropped' WHERE id = 'a'");
      sql(store, "UPDATE slices SET status = 'completed' WHERE id = 'b'");
      const writes = (id: string) => {
        expect(() => store.markSliceCompleted("m", id)).toThrow(SliceFrozenError);
        expect(() => store.markSliceIntegrated("m", id, "sha")).toThrow(SliceFrozenError);
        expect(store.releaseSlice("m", id, "why", "blocked").ok).toBe(false);
        const e = store.failures.escalate(
          "m",
          id,
          { trigger: "judge", status: "blocked", reason: "why", cause: null, judge: null },
          1,
        );
        expect(e.ok).toBe(false);
      };
      writes("a");
      expect(store.getSlice("m", "a")?.status).toBe("dropped");
      // b is completed, so these writes are allowed while the mission runs; once it ends they are not.
      sql(store, "UPDATE missions SET status = 'aborted' WHERE slug = 'm'");
      writes("b");
      expect(store.getSlice("m", "b")?.status).toBe("completed");
      expect(store.cards.open("m")).toHaveLength(0);
    }),
  );

  test(
    "End between decide and a builder's complete: the complete is refused and the slice stays dropped",
    withRepo(async (_repo, store) => {
      mission(store);
      const host = new FakeHost();
      await runStep(store, "m", { host, ...fast });
      await runStep(store, "m", { host, ...fast });
      const r = await runStep(store, "m", { host, ...fast, afterEffect: endAfter(store, "settle") });
      expect(resultOf(r.applied, "complete")).toMatchObject({
        ok: false,
        reason: "Mission m is aborted; its slices never change",
      });
      expect(store.getSlice("m", "a")?.status).toBe("dropped");
      expect(store.cards.open("m")).toHaveLength(0);
    }),
  );

  test(
    "End between decide and an escalation: the escalation is refused and opens no card",
    withRepo(async (_repo, store) => {
      mission(store);
      const host = new FakeHost({ a: { builder: "blocked" } });
      await runStep(store, "m", { host, ...fast });
      await runStep(store, "m", { host, ...fast });
      const r = await runStep(store, "m", { host, ...fast, afterEffect: endAfter(store, "settle") });
      expect(resultOf(r.applied, "escalate")).toMatchObject({ ok: false });
      expect(store.getSlice("m", "a")?.status).toBe("dropped");
      expect(store.listDecisions("m").filter((c) => c.kind === "slice")).toHaveLength(0);
    }),
  );

  test(
    "End between decide and the merge: nothing merges",
    withRepo(async (repo, store) => {
      const m = mission(store);
      const host = new FakeHost();
      for (let i = 0; i < 10 && !host.started.some((w) => w.role !== "builder"); i += 1)
        await runStep(store, "m", { host, ...fast });
      await runStep(store, "m", { host, ...fast }); // the reviewer writes its pass
      const head = git(repo, ["rev-parse", m.integrationBranch]);
      const r = await runStep(store, "m", { host, ...fast, afterEffect: endAfter(store, "recordReview") });
      expect(resultOf(r.applied, "merge")).toMatchObject({
        ok: false,
        reason: "Mission m is aborted; nothing merges",
      });
      expect(git(repo, ["rev-parse", m.integrationBranch])).toBe(head);
      expect(store.getSlice("m", "a")?.status).toBe("dropped");
      expect(store.cards.open("m")).toHaveLength(0);
    }),
  );

  test(
    "End from another process between the merge commit and markSliceIntegrated: the merge is undone",
    withRepo(async (repo, store) => {
      const m = mission(store);
      const host = new FakeHost();
      // The post-merge check runs after the merge commit and before the merge is recorded; here it is the other run's End.
      const end = `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(import.meta.dir, "fixtures", "end-mission.ts"))} ${JSON.stringify(repo)} m`;
      const options = { host, ...fast, postMergeCommands: [end] };
      prepareBaseWorktree(store, "m");
      const head = git(repo, ["rev-parse", m.integrationBranch]);
      const applied: AppliedEffect[] = [];
      for (let i = 0; i < 12 && store.getMission("m")?.status === "active"; i += 1)
        applied.push(...(await runStep(store, "m", options)).applied);
      expect(store.getMission("m")?.status).toBe("aborted");
      const merge = resultOf(applied, "merge");
      expect(merge).toMatchObject({ ok: false });
      expect(merge && !merge.ok ? merge.reason : "").toMatch(
        /^Mission m is aborted; its slices never change; merge [0-9a-f]+ undone$/,
      );
      expect(git(repo, ["rev-parse", m.integrationBranch])).toBe(head);
      expect(store.getSlice("m", "a")?.status).toBe("dropped");
      expect(store.cards.open("m")).toHaveLength(0);
    }),
  );
});
