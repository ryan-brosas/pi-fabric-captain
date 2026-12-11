import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { decide } from "../src/captain/step/decide.js";
import { runMission } from "../src/captain/step/drive.js";
import { runStep, tracePath } from "../src/captain/step/runner.js";
import type { CaptainStore } from "../src/captain/store.js";
import {
  FakeHost,
  fast,
  git,
  kinds,
  missionFixture,
  receipt,
  slice,
  withRepo,
  worker,
} from "./step-fixtures.js";

function oneSlice(store: CaptainStore): void {
  store.initMission({ slug: "m", goal: "Recover" });
  store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
}

const only = <T>(xs: T[]): T => {
  expect(xs.length).toBe(1);
  return xs[0] as T;
};

describe("Captain step: each worker result is acted on once, even across a crash", () => {
  test(
    "a builder that settled failed before a crash blocks on the next step and never starts a second builder",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      const host = new FakeHost();
      const step = () => runStep(store, "m", { host, ...fast });
      expect(kinds(await step())).toEqual(["claim", "prepare", "startWorker"]);
      const w = only(store.listUnsettledWorkers("m"));
      store.settleWorker(w.id, { outcome: "failed", verdict: null, summary: "gave up", endedAt: 1 });

      const next = await step();
      expect(next.applied.map((a) => a.effect)).toEqual([
        {
          kind: "fail",
          sliceId: "a",
          workerId: w.id,
          cause: { kind: "work" },
          reason: "Builder failed: gave up",
        },
      ]);
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      expect(store.listUnappliedWorkers("m")).toEqual([]);
      expect(kinds(await step())).toEqual([]);
      expect(host.started.length).toBe(1);
    }),
  );

  test(
    "a builder that settled completed before a crash completes and verifies on the next step",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      const host = new FakeHost();
      const step = () => runStep(store, "m", { host, ...fast });
      await step();
      expect(kinds(await step())).toEqual([]);
      const w = only(store.listUnsettledWorkers("m"));
      store.settleWorker(w.id, { outcome: "completed", verdict: null, summary: "built", endedAt: 1 });

      expect(kinds(await step())).toEqual(["complete", "verify"]);
      expect(store.getSlice("m", "a")?.verifyReceipt?.passed).toBe(true);
      expect(host.started.filter((r) => r.role === "builder").length).toBe(1);
    }),
  );

  test(
    "a reviewer fail that settled before a crash is recorded and blocks; no fresh reviewer re-rolls it",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      const host = new FakeHost();
      const step = () => runStep(store, "m", { host, ...fast });
      await step();
      await step();
      expect(kinds(await step())).toEqual(["settle", "complete", "verify"]);
      expect(kinds(await step())).toEqual(["startWorker"]);
      const rv = only(store.listUnsettledWorkers("m"));
      store.settleWorker(rv.id, { outcome: "completed", verdict: "fail", summary: "bug", endedAt: 2 });

      expect(kinds(await step())).toEqual(["recordReview", "fail"]);
      const a = store.getSlice("m", "a");
      expect(a?.status).toBe("blocked");
      expect(a?.lastError).toBe("reviewer review did not pass: bug");
      expect(a?.reviews.map((r) => [r.patchId, r.passed])).toEqual([[rv.patchId, false]]);
      expect(kinds(await step())).toEqual([]);
      expect(host.started.filter((r) => r.role !== "builder").length).toBe(1);
    }),
  );

  test(
    "acting on a result and marking it applied commit together: a crash between them rolls both back",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      const host = new FakeHost();
      await runStep(store, "m", { host, ...fast });
      const w = only(store.listUnsettledWorkers("m"));
      store.settleWorker(w.id, { outcome: "failed", verdict: null, summary: "gave up", endedAt: 1 });
      const markApplied = store.markWorkerApplied.bind(store);
      store.markWorkerApplied = () => {
        throw new Error("crash before marking applied");
      };
      await expect(runStep(store, "m", { host, ...fast })).rejects.toThrow("crash before marking applied");
      store.markWorkerApplied = markApplied;
      expect(store.getSlice("m", "a")?.status).toBe("in_progress");
      expect(store.listUnappliedWorkers("m").map((x) => x.id)).toEqual([w.id]);

      expect(kinds(await runStep(store, "m", { host, ...fast }))).toEqual(["fail"]);
      expect(store.getSlice("m", "a")?.lastError).toBe("Builder failed: gave up");
    }),
  );

  test("a builder result for a slice that is no longer in progress is discarded, never completed", () => {
    for (const status of ["blocked", "integrated"] as const) {
      const done = worker("wb", "b", "builder", null, { endedAt: 5, outcome: "completed", summary: "late" });
      const effects = decide({
        mission: missionFixture("p"),
        slices: [slice("b", status)],
        workers: [],
        settled: [done],
        observations: [],
        now: 10,
      });
      expect(effects).toEqual([
        {
          kind: "discard",
          sliceId: "b",
          workerId: "wb",
          reason: `Builder completed, but slice b is ${status}`,
        },
      ]);
    }
  });

  test("a reviewer that failed or blocked does not pass, even with verdict pass", () => {
    for (const outcome of ["failed", "blocked"] as const) {
      const done = worker("wr", "b", "reviewer", "p1", {
        endedAt: 5,
        outcome,
        verdict: "pass",
        summary: "ran out",
      });
      const effects = decide({
        mission: missionFixture("p"),
        slices: [slice("b", "completed", { verifyReceipt: receipt(["b/file.txt"]) })],
        workers: [],
        settled: [done],
        observations: [],
        now: 10,
      });
      expect(effects).toEqual([
        {
          kind: "recordReview",
          sliceId: "b",
          workerId: "wr",
          lens: "reviewer",
          passed: false,
          patchId: "p1",
          findings: `reviewer ${outcome}: ran out`,
          reportPath: "/nowhere/wr/report.json",
          recordedAt: 10,
        },
        {
          kind: "fail",
          sliceId: "b",
          cause: { kind: "review", lens: "reviewer" },
          reason: `reviewer review did not pass: reviewer ${outcome}: ran out`,
        },
      ]);
    }
  });
});

describe("Captain step: workers are tracked before they start", () => {
  test(
    "a runner that dies after host.start leaves a recorded worker, found by its labels; no second builder",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      const host = new FakeHost();
      host.dieAfterStart = true;
      const first = await runStep(store, "m", { host, ...fast });
      expect(first.applied.find((a) => a.effect.kind === "startWorker")?.result).toMatchObject({
        ok: false,
        reason: "Start failed: runner died after host.start",
      });
      const w = only(store.listUnsettledWorkers("m"));
      expect(w.terminal).toBeNull();

      const next = await runStep(store, "m", { host, ...fast });
      expect(next.applied.map((a) => a.effect)).toEqual([
        { kind: "attach", sliceId: "a", workerId: w.id, terminal: "fake:1" },
      ]);
      expect(store.getWorker(w.id)?.terminal).toBe("fake:1");
      await runMission(store, "m", { host, ...fast, wait: async () => {} });
      expect(store.getSlice("m", "a")?.status).toBe("integrated");
      expect(host.started.filter((r) => r.role === "builder").length).toBe(1);
    }),
  );

  test(
    "a recorded worker the host never started settles failed and blocks the slice",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      const host = new FakeHost();
      host.refuseStart = true;
      const first = await runStep(store, "m", { host, ...fast });
      expect(first.applied.find((a) => a.effect.kind === "startWorker")?.result).toMatchObject({
        ok: false,
        reason: "Start failed: host refused to start",
      });
      expect(kinds(await runStep(store, "m", { host, ...fast }))).toEqual(["settle", "fail"]);
      expect(store.getSlice("m", "a")?.lastError).toBe("Builder failed: never started");
      expect(host.started).toEqual([]);
    }),
  );

  test(
    "a live worker of a slice that is no longer active is stopped and settled",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      const host = new FakeHost({ a: { hang: true } });
      await runStep(store, "m", { host, ...fast });
      store.releaseSlice("m", "a", "stopped by hand", "blocked");
      const w = only(store.listUnsettledWorkers("m"));
      expect(kinds(await runStep(store, "m", { host, ...fast }))).toEqual(["stopWorker"]);
      expect(host.stopped).toEqual(["fake:1"]);
      expect(store.getWorker(w.id)).toMatchObject({
        outcome: "blocked",
        summary: "Stopped: slice a is blocked",
      });
      expect(store.listUnsettledWorkers("m")).toEqual([]);
      expect(store.listUnappliedWorkers("m")).toEqual([]);
    }),
  );
});

describe("Captain step: one slice's failure does not stop the others", () => {
  test(
    "a verify that can't run blocks its slice, and the other slice still merges",
    withRepo(async (repo, store) => {
      twoSlices(store);
      const host = new FakeHost();
      await runStep(store, "m", { host, ...fast });
      await runStep(store, "m", { host, ...fast });
      git(repo, ["worktree", "remove", "--force", store.getSlice("m", "a")?.worktreePath as string]);
      await runMission(store, "m", { host, ...fast, wait: async () => {} });
      const a = store.getSlice("m", "a");
      expect(a?.status).toBe("blocked");
      expect(a?.lastError).toStartWith("Verify could not run: ");
      expect(store.getSlice("m", "b")?.status).toBe("integrated");
    }),
  );

  test(
    "a stop that fails leaves the worker live to stop again, and the other slice still merges",
    withRepo(async (_repo, store) => {
      twoSlices(store);
      const host = new FakeHost({ a: { hang: true } });
      await runStep(store, "m", { host, ...fast });
      store.releaseSlice("m", "a", "stopped by hand", "blocked");
      host.refuseStop = true;
      for (let i = 0; i < 8; i += 1) {
        const r = await runStep(store, "m", { host, ...fast });
        const stop = r.applied.find((x) => x.effect.kind === "stopWorker");
        expect(stop?.result).toEqual({ ok: false, reason: "Stop failed: no such terminal" });
      }
      expect(store.getSlice("m", "b")?.status).toBe("integrated");
      expect(store.listUnsettledWorkers("m").map((w) => w.sliceId)).toEqual(["a"]);
      host.refuseStop = false;
      expect(kinds(await runStep(store, "m", { host, ...fast }))).toEqual(["stopWorker"]);
      expect(store.listUnsettledWorkers("m")).toEqual([]);
      expect(store.listUnappliedWorkers("m")).toEqual([]);
    }),
  );
});

function twoSlices(store: CaptainStore): void {
  oneSlice(store);
  store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
}

describe("Captain step: no hot loops", () => {
  test(
    "a worktree that can't be prepared blocks the slice, and the mission ends",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      const mission = store.getMission("m");
      const wt = path.join(mission?.driveDir as string, "worktrees", "a");
      fs.mkdirSync(wt, { recursive: true });
      fs.writeFileSync(path.join(wt, "junk"), "x");
      const host = new FakeHost();
      let waits = 0;
      const results = await runMission(store, "m", {
        host,
        ...fast,
        maxSteps: 10,
        wait: async () => void waits++,
      });
      expect(results.map(kinds)).toEqual([["claim", "prepare", "escalate", "startWorker"], []]);
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      expect(store.getSlice("m", "a")?.lastError).toStartWith("Worktree setup failed: ");
      expect([waits, host.started.length]).toEqual([0, 0]);
    }),
  );

  test(
    "fix7: a <drive>/worktrees symlink made after start is not followed; the slice blocks and says why",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      const drive = store.getMission("m")?.driveDir as string;
      const away = fs.mkdtempSync(path.join(path.dirname(fs.realpathSync(drive)), "away-"));
      try {
        fs.mkdirSync(drive, { recursive: true });
        fs.symlinkSync(away, path.join(drive, "worktrees"));
        const host = new FakeHost();
        const results = await runMission(store, "m", { host, ...fast, maxSteps: 10, wait: async () => {} });
        expect(results.map(kinds)[0]?.slice(0, 3)).toEqual(["claim", "prepare", "escalate"]);
        const a = store.getSlice("m", "a");
        expect(a?.status).toBe("blocked");
        expect(a?.lastError).toContain(`slice a worktree ${path.join(drive, "worktrees", "a")} resolves to`);
        expect(a?.lastError).toContain(`outside ${drive}`);
        expect(a?.lastError).toContain("remove that symlink");
        expect(fs.readdirSync(away)).toEqual([]);
        expect(host.started.length).toBe(0);
      } finally {
        fs.rmSync(away, { recursive: true, force: true });
      }
    }),
  );

  test(
    "a slice worktree folder that was deleted while git still lists it is prepared again",
    withRepo(async (repo, store) => {
      oneSlice(store);
      const host = new FakeHost();
      expect(kinds(await runStep(store, "m", { host, ...fast }))).toEqual([
        "claim",
        "prepare",
        "startWorker",
      ]);
      const wt = store.getSlice("m", "a")?.worktreePath as string;
      fs.rmSync(wt, { recursive: true, force: true });
      expect(git(repo, ["worktree", "list"])).toContain(wt);
      store.settleWorker(only(store.listUnsettledWorkers("m")).id, {
        outcome: "failed",
        verdict: null,
        summary: "lost its worktree",
        endedAt: 1,
      });
      expect(store.releaseSlice("m", "a", "retry", "pending").ok).toBe(true);
      const next = await runStep(store, "m", { host, ...fast });
      expect(kinds(next)).toEqual(["discard", "claim", "prepare", "startWorker"]);
      expect(next.applied.find((x) => x.effect.kind === "prepare")?.result).toMatchObject({ ok: true });
      expect(fs.existsSync(path.join(wt, ".git"))).toBe(true);
      expect(store.getSlice("m", "a")?.status).toBe("in_progress");
    }),
  );

  test(
    "an in-progress slice with no worktree (crash after claim) is prepared again before its builder starts",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      expect(store.claimSlice("m", "a").ok).toBe(true);
      const host = new FakeHost();
      expect(kinds(await runStep(store, "m", { host, ...fast }))).toEqual(["prepare", "startWorker"]);
      const wt = store.getSlice("m", "a")?.worktreePath as string;
      expect(only(host.started).cwd).toBe(wt);
      expect(fs.existsSync(path.join(wt, ".git"))).toBe(true);
    }),
  );

  test(
    "a step whose effects all fail is idle: runMission waits while workers run instead of spinning",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const claim = store.claimSlice.bind(store);
      store.claimSlice = (slug, id, o) => (id === "b" ? { ok: false, reason: "busy" } : claim(slug, id, o));
      const host = new FakeHost({ a: { hang: true } });
      let waits = 0;
      const err = await runMission(store, "m", {
        host,
        ...fast,
        maxSteps: 4,
        wait: async () => void waits++,
      }).catch((e: Error) => e);
      expect(String(err)).toContain("still had work after 4 steps");
      expect(waits).toBe(3);
    }),
  );

  test(
    "a step whose effects all fail with no live worker ends the mission",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      store.claimSlice = () => ({ ok: false, reason: "busy" });
      const results = await runMission(store, "m", { host: new FakeHost(), ...fast, maxSteps: 5 });
      expect(results.map((r) => [kinds(r), r.progressed])).toEqual([
        [["claim", "prepare", "startWorker"], false],
      ]);
      expect(store.getSlice("m", "a")?.status).toBe("pending");
    }),
  );

  test(
    "a torn last trace line does not stop later steps; the step counter lives in SQLite",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      const host = new FakeHost();
      const first = await runStep(store, "m", { host, ...fast });
      const trace = tracePath(store.getMission("m") as { driveDir: string });
      fs.appendFileSync(trace, '{"at":1,"st');
      const second = await runStep(store, "m", { host, ...fast });
      const third = await runStep(store, "m", { host, ...fast });
      expect([first.step, second.step, third.step]).toEqual([1, 2, 3]);
      const lines = fs.readFileSync(trace, "utf8").trimEnd().split("\n");
      expect(lines[3]).toBe('{"at":1,"st');
      const after = lines.slice(4).map((l) => JSON.parse(l));
      expect(after.length).toBeGreaterThan(0);
      expect(after.every((l) => l.step === 3)).toBe(true);
    }),
  );
});

describe("Captain step: failed checks block", () => {
  test(
    "a failed verify command blocks the slice and starts no reviewer",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      const host = new FakeHost();
      await runMission(store, "m", { host, ...fast, verifyCommands: ["false"], wait: async () => {} });
      const a = store.getSlice("m", "a");
      expect(a?.status).toBe("blocked");
      expect(a?.lastError).toStartWith("Verify failed: false exited 1 (");
      expect(host.started.map((r) => r.role)).toEqual(["builder"]);
    }),
  );

  test(
    "a builder that commits nothing fails verify with no changes",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      const host = new FakeHost({ a: { commit: false } });
      await runMission(store, "m", { host, ...fast, wait: async () => {} });
      expect(store.getSlice("m", "a")?.lastError).toBe("Verify failed: the slice has no changes");
    }),
  );

  test(
    "an integrated slice is never released, except by the refinery's revert (a stale step from a second run)",
    withRepo(async (_repo, store) => {
      oneSlice(store);
      await runMission(store, "m", { host: new FakeHost(), ...fast, wait: async () => {} });
      expect(store.getSlice("m", "a")?.status).toBe("integrated");
      expect(store.releaseSlice("m", "a", "Merge refused: stale", "blocked")).toEqual({
        ok: false,
        reason: "Slice a is already integrated",
      });
      expect(store.releaseSlice("m", "a", "by hand", "pending").ok).toBe(false);
      expect(store.getSlice("m", "a")?.status).toBe("integrated");
      expect(store.releaseSlice("m", "a", "post-merge check failed", "reverted").ok).toBe(true);
    }),
  );

  test(
    "a merge its post-merge check reverts ends reverted, apart from a block, and the integration branch is back where it was",
    withRepo(async (repo, store) => {
      oneSlice(store);
      const host = new FakeHost();
      const results = await runMission(store, "m", {
        host,
        ...fast,
        postMergeCommands: ["false"],
        wait: async () => {},
      });
      const a = store.getSlice("m", "a");
      expect(a?.status).toBe("reverted");
      expect(a?.lastError).toStartWith("Post-merge check failed (false); auto-reverted ");
      expect(store.failures.escalations("m").map((e) => [e.sliceId, e.trigger, e.status])).toEqual([
        ["a", "revert", "reverted"],
      ]);
      const merge = results.flatMap((r) => r.applied).find((x) => x.effect.kind === "merge");
      expect(merge?.result.ok).toBe(false);
      expect(git(repo, ["rev-parse", "captain/m/integration"])).toBe(git(repo, ["rev-parse", "main"]));
      // The release cleared its merge in flight, so no later step found one to settle.
      expect(results.flatMap((r) => r.merges)).toEqual([]);
    }),
  );
});
