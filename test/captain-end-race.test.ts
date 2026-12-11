import { describe, expect, test } from "bun:test";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SliceFrozenError } from "../src/captain/frozen.js";
import { undoMerge } from "../src/captain/git-merge-undo.js";
import { prepareBaseWorktree } from "../src/captain/git-refinery.js";
import { runStep } from "../src/captain/step/runner.js";
import type { AppliedEffect } from "../src/captain/step/types.js";
import type { CaptainStore } from "../src/captain/store.js";
import { commitFile, FakeHost, fast, git, withRepo } from "./step-fixtures.js";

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
        expect(() => store.merges.begin("m", id, "pre", "head", 1)).toThrow(SliceFrozenError);
        expect(store.merges.list("m")).toHaveLength(0);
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

/**
 * Steps mission m until slice a's merge commit is made and its record crashes (`crash` runs in place of
 * markSliceIntegrated, once). Returns the integration head from before the merge and the stray merge commit.
 */
async function crashAfterMerge(
  store: CaptainStore,
  host: FakeHost,
  crash: () => never,
  status = "completed",
) {
  const m = store.getMission("m");
  if (!m) throw new Error("no mission");
  prepareBaseWorktree(store, "m");
  const pre = git(m.repoRoot, ["rev-parse", m.integrationBranch]);
  const real = store.markSliceIntegrated.bind(store);
  let crashed = false;
  store.markSliceIntegrated = () => {
    store.markSliceIntegrated = real;
    crashed = true;
    return crash();
  };
  for (let i = 0; i < 12 && !crashed; i += 1) {
    await runStep(store, "m", { host, ...fast }).catch((err) => {
      if (!crashed) throw err;
    });
  }
  expect(crashed).toBe(true);
  const stray = git(m.repoRoot, ["rev-parse", m.integrationBranch]);
  expect(git(m.repoRoot, ["rev-parse", `${stray}^1`])).toBe(pre);
  expect(store.getSlice("m", "a")?.status).toBe(status);
  expect(store.merges.list("m").map((r) => [r.sliceId, r.preHead])).toEqual([["a", pre]]);
  return { m, pre, stray };
}

const crash = (): never => {
  throw new Error("crash: the process died here");
};

describe("a merge made and never recorded (re-check 2 must-fix)", () => {
  test(
    "crash between the merge commit and markSliceIntegrated, then End: the integration branch returns to its pre-merge head",
    withRepo(async (_repo, store) => {
      mission(store);
      const host = new FakeHost();
      const { m, pre } = await crashAfterMerge(store, host, crash);
      expect(store.meter.end("m", "tester", Date.now())).toBe(true);
      const results = [];
      for (let i = 0; i < 3; i += 1) results.push(await runStep(store, "m", { host, ...fast }));
      expect(results[0]?.merges).toEqual([{ sliceId: "a", outcome: "undone" }]);
      expect(results.slice(1).flatMap((r) => r.merges)).toEqual([]);
      expect(git(m.repoRoot, ["rev-parse", m.integrationBranch])).toBe(pre);
      expect(git(m.integrationDir, ["status", "--porcelain"])).toBe("");
      expect(store.getSlice("m", "a")?.status).toBe("dropped");
      expect(store.merges.list("m")).toHaveLength(0);
    }),
  );

  test(
    "crash between the refused record and the undo: the next step undoes the merge",
    withRepo(async (_repo, store) => {
      mission(store);
      const host = new FakeHost();
      // End commits first, so the record is refused; then the process dies before integrateSlice undoes it.
      const real = store.markSliceIntegrated.bind(store);
      const refusedThenCrash = (): never => {
        expect(store.meter.end("m", "another run", Date.now())).toBe(true);
        expect(() => real("m", "a", "sha")).toThrow(SliceFrozenError);
        return crash();
      };
      const { m, pre } = await crashAfterMerge(store, host, refusedThenCrash, "dropped");
      const r = await runStep(store, "m", { host, ...fast });
      expect(r.merges).toEqual([{ sliceId: "a", outcome: "undone" }]);
      expect(git(m.repoRoot, ["rev-parse", m.integrationBranch])).toBe(pre);
      expect(store.getSlice("m", "a")?.status).toBe("dropped");
      expect(store.merges.list("m")).toHaveLength(0);
    }),
  );

  test(
    "a tip that moved after the unrecorded merge is left alone and reported",
    withRepo(async (_repo, store) => {
      mission(store);
      const host = new FakeHost();
      const { m } = await crashAfterMerge(store, host, crash);
      commitFile(m.integrationDir, "z/on-top.txt", "z\n");
      const moved = git(m.repoRoot, ["rev-parse", m.integrationBranch]);
      expect(store.meter.end("m", "tester", Date.now())).toBe(true);
      const r = await runStep(store, "m", { host, ...fast });
      expect(r.merges).toHaveLength(1);
      const left = r.merges[0];
      expect(left?.outcome).toBe("left");
      expect(left?.outcome === "left" ? left.reason : "").toContain(`moved on to ${moved}`);
      expect(git(m.repoRoot, ["rev-parse", m.integrationBranch])).toBe(moved);
      expect(store.merges.list("m")).toHaveLength(0);
      const events = new DatabaseSync(store.dbPath, { readOnly: true });
      try {
        const kinds = events.prepare("SELECT kind FROM events WHERE kind LIKE 'merge.%'").all();
        expect(kinds).toEqual([{ kind: "merge.left" }]);
      } finally {
        events.close();
      }
      // Later steps don't report it again.
      expect((await runStep(store, "m", { host, ...fast })).merges).toEqual([]);
    }),
  );

  test(
    "the same crash without End: the merge is undone, merged again, and lands exactly once",
    withRepo(async (_repo, store) => {
      mission(store);
      const host = new FakeHost();
      const { m, pre } = await crashAfterMerge(store, host, crash);
      const merges = [];
      for (let i = 0; i < 6 && store.getSlice("m", "a")?.status !== "integrated"; i += 1)
        merges.push(...(await runStep(store, "m", { host, ...fast })).merges);
      expect(merges).toEqual([{ sliceId: "a", outcome: "undone" }]);
      expect(store.getSlice("m", "a")?.status).toBe("integrated");
      const log = git(m.repoRoot, ["log", "--format=%s", `${pre}..${m.integrationBranch}`]).split("\n");
      expect(log.filter((s) => s.startsWith("captain(m): integrate a"))).toHaveLength(1);
      const tip = git(m.repoRoot, ["rev-parse", m.integrationBranch]);
      expect(store.getSlice("m", "a")?.headSha).toBe(tip);
      expect(store.merges.list("m")).toHaveLength(0);
      // A recorded merge is never undone, even with a stray row for it.
      store.merges.begin("m", "a", pre, git(m.repoRoot, ["rev-parse", `${tip}^2`]), 1);
      expect((await runStep(store, "m", { host, ...fast })).merges).toEqual([
        { sliceId: "a", outcome: "nothing" },
      ]);
      expect(git(m.repoRoot, ["rev-parse", m.integrationBranch])).toBe(tip);
    }),
  );

  test(
    "undoMerge resets only its own merge commit: a tip at the pre-merge head or another commit stays",
    withRepo(async (_repo, store) => {
      const m = mission(store);
      prepareBaseWorktree(store, "m");
      commitFile(m.integrationDir, "y/earlier.txt", "an earlier merge\n");
      const pre = git(m.repoRoot, ["rev-parse", m.integrationBranch]);
      const row = { missionSlug: "m", sliceId: "a", preHead: pre, sliceHead: pre, startedAt: 1 };
      // "Already up to date": the merge made no commit, so the earlier history must stay.
      expect(undoMerge(m, row)).toEqual({ outcome: "nothing" });
      expect(git(m.repoRoot, ["rev-parse", m.integrationBranch])).toBe(pre);
      commitFile(m.integrationDir, "z/other.txt", "z\n");
      const other = git(m.repoRoot, ["rev-parse", m.integrationBranch]);
      expect(undoMerge(m, row).outcome).toBe("left");
      expect(git(m.repoRoot, ["rev-parse", m.integrationBranch])).toBe(other);
    }),
  );
});
