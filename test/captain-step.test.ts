import { describe, expect, spyOn, test } from "bun:test";
import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { verifySlice } from "../src/captain/git-refinery.js";
import { decide } from "../src/captain/step/decide.js";
import { runMission } from "../src/captain/step/drive.js";
import { runStep, tracePath } from "../src/captain/step/runner.js";
import type { Snapshot } from "../src/captain/step/types.js";
import { repoLabel } from "../src/captain/step/wake.js";
import {
  commitFile,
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

describe("Captain step: claim to merge against fake workers", () => {
  test(
    "two independent slices and one dependent slice merge into the integration branch in order",
    withRepo(async (repo, store) => {
      const mainBefore = git(repo, ["rev-parse", "main"]);
      const mission = store.initMission({ slug: "m", goal: "Three slices" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      store.addSlice({ missionSlug: "m", id: "c", title: "C", scopeGlobs: ["c/**"], dependsOn: ["a"] });
      const host = new FakeHost();
      const waits: number[] = [];
      const results = await runMission(store, "m", {
        host,
        ...fast,
        wait: async (ms) => {
          waits.push(ms);
        },
      });

      expect(store.listSlices("m").map((s) => [s.id, s.status])).toEqual([
        ["a", "integrated"],
        ["b", "integrated"],
        ["c", "integrated"],
      ]);
      expect(git(repo, ["rev-parse", "main"])).toBe(mainBefore);
      const merges = git(repo, ["log", "--first-parent", "--format=%s", "captain/m/integration"])
        .split("\n")
        .filter((s) => s.startsWith("captain(m)"))
        .reverse();
      expect(merges).toEqual([
        "captain(m): integrate a - A",
        "captain(m): integrate b - B",
        "captain(m): integrate c - C",
      ]);
      expect(git(repo, ["ls-tree", "-r", "--name-only", "captain/m/integration"]).split("\n")).toEqual([
        "README.md",
        "a/file.txt",
        "b/file.txt",
        "c/file.txt",
      ]);
      expect(host.filesAtStart.get("c")).toContain("a/file.txt");
      expect(host.filesAtStart.get("b")).not.toContain("a/file.txt");
      expect(store.listUnsettledWorkers("m")).toEqual([]);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((ms) => ms === 60_000)).toBe(true);

      const builders = host.started.filter((r) => r.role === "builder");
      const reviewers = host.started.filter((r) => r.role !== "builder");
      expect(builders.map((r) => r.sliceId)).toEqual(["a", "b", "c"]);
      expect(reviewers.map((r) => [r.sliceId, r.role, r.template])).toEqual([
        ["a", "reviewer", "reviewer"],
        ["b", "reviewer", "reviewer"],
        ["c", "reviewer", "reviewer"],
      ]);
      for (const r of host.started) {
        expect(r.cwd).toBe(path.join(mission.driveDir, "worktrees", r.sliceId));
        expect(r.labels).toEqual({
          mission: "m",
          slice: r.sliceId,
          role: r.role,
          worker: expect.any(String),
          repo: repoLabel(store.repoRoot),
        });
        expect(r.readOnly).toBe(r.role !== "builder");
        expect(r.template).toBe(r.role === "builder" ? "builder" : "reviewer");
        expect(r.reportPath.startsWith(path.join(mission.driveDir, "workers"))).toBe(true);
        expect(r.prompt).toContain(r.reportPath);
        expect(r.prompt.includes('"verdict"')).toBe(r.role !== "builder");
      }

      const lines = fs
        .readFileSync(tracePath(mission), "utf8")
        .trimEnd()
        .split("\n")
        .map((l) => JSON.parse(l));
      const applied = results.flatMap((r) => r.applied.map((a) => ({ step: r.step, ...a })));
      expect(lines.length).toBe(applied.length);
      lines.forEach((line, i) => {
        expect(Object.keys(line).sort()).toEqual(["at", "effect", "result", "step"]);
        expect(typeof line.at).toBe("number");
        expect({ step: line.step, effect: line.effect, result: line.result }).toEqual(
          JSON.parse(JSON.stringify(applied[i])),
        );
      });
      expect(lines.filter((l) => l.effect.kind === "merge").length).toBe(3);
    }),
  );

  test("decide is pure: the same snapshot gives the same effects and touches no file or process", async () => {
    const mission = missionFixture("p");
    const snapshot: Snapshot = {
      mission,
      slices: [
        slice("a", "pending"),
        slice("b", "completed", { verifyReceipt: receipt(["b/file.txt"]) }),
        slice("c", "in_progress"),
      ],
      workers: [worker("wc", "c", "builder", null), worker("wb", "b", "reviewer", "p1")],
      settled: [],
      observations: [
        { workerId: "wc", state: "settled", outcome: "completed", verdict: null, summary: "built" },
        { workerId: "wb", state: "settled", outcome: "completed", verdict: "pass", summary: "ok" },
      ],
      now: 1000,
    };
    const frozen = structuredClone(snapshot);
    const deepFreeze = (o: unknown): void => {
      if (o && typeof o === "object" && !Object.isFrozen(o)) {
        Object.freeze(o);
        for (const v of Object.values(o)) deepFreeze(v);
      }
    };
    deepFreeze(snapshot);

    const spies = [
      spyOn(fs, "existsSync"),
      spyOn(fs, "readFileSync"),
      spyOn(fs, "writeFileSync"),
      spyOn(fs, "appendFileSync"),
      spyOn(fs, "mkdirSync"),
      spyOn(childProcess, "execFileSync"),
      spyOn(childProcess, "spawnSync"),
      spyOn(Date, "now"),
      spyOn(Math, "random"),
      spyOn(performance, "now"),
      spyOn(globalThis.crypto, "randomUUID"),
      spyOn(globalThis.crypto, "getRandomValues"),
    ];
    let first: ReturnType<typeof decide>;
    let second: ReturnType<typeof decide>;
    try {
      first = decide(snapshot);
      second = decide(snapshot);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(second).toEqual(first);
    expect(snapshot).toEqual(frozen);
    expect(first).toEqual([
      {
        kind: "settle",
        workerId: "wc",
        sliceId: "c",
        role: "builder",
        outcome: "completed",
        verdict: null,
        summary: "built",
        endedAt: 1000,
      },
      {
        kind: "settle",
        workerId: "wb",
        sliceId: "b",
        role: "reviewer",
        outcome: "completed",
        verdict: "pass",
        summary: "ok",
        endedAt: 1000,
      },
      { kind: "complete", sliceId: "c", workerId: "wc" },
      { kind: "verify", sliceId: "c" },
      {
        kind: "recordReview",
        sliceId: "b",
        workerId: "wb",
        lens: "reviewer",
        passed: true,
        patchId: "p1",
        findings: "ok",
        reportPath: "/nowhere/wb/report.json",
        recordedAt: 1000,
      },
      { kind: "claim", sliceId: "a" },
      { kind: "prepare", sliceId: "a" },
      { kind: "startWorker", sliceId: "a", role: "builder", patchId: null },
      { kind: "merge", sliceId: "b" },
    ]);
  });

  test("decide reads no clock and no randomness, and imports only pure modules", () => {
    const read = (f: string) => fs.readFileSync(path.join(import.meta.dir, "../src/captain/step", f), "utf8");
    const importsOf = (src: string) => [...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1]).sort();
    const source = read("decide.ts");
    expect(importsOf(source)).toEqual([
      "../kernel.js",
      "../risk.js",
      "../scope.js",
      "../types.js",
      "./meter.js",
      "./rebase.js",
      "./types.js",
    ]);
    expect(source).not.toMatch(/\bDate\b|Math\.random|crypto|performance|process\./);
    const meter = read("meter.ts");
    expect(importsOf(meter)).toEqual([
      "../caps.js",
      "../kernel.js",
      "../types.js",
      "./token-skip.js",
      "./types.js",
    ]);
    expect(meter).not.toMatch(/\bDate\b|Math\.random|crypto|performance|process\./);
    const skip = read("token-skip.ts");
    expect(importsOf(skip)).toEqual([]);
    expect(skip).not.toMatch(/\bDate\b|Math\.random|crypto|performance|process\.|setTimeout/);
    const phase = read("rebase.ts");
    expect(importsOf(phase)).toEqual(["../kernel.js", "../types.js", "./types.js"]);
    expect(phase).not.toMatch(/\bDate\b|Math\.random|crypto|performance|process\./);
  });

  test(
    "a failing review, a review without a verdict, and a failed builder each block with a reason",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "f", goal: "Failures" });
      store.addSlice({ missionSlug: "f", id: "rf", title: "Fail", scopeGlobs: ["rf/**"] });
      store.addSlice({ missionSlug: "f", id: "rn", title: "None", scopeGlobs: ["rn/**"] });
      store.addSlice({ missionSlug: "f", id: "bf", title: "Broken", scopeGlobs: ["bf/**"] });
      const base = git(repo, ["rev-parse", "main"]);
      const host = new FakeHost({
        rf: { verdict: "fail" },
        rn: { verdict: "none" },
        bf: { builder: "failed" },
      });
      await runMission(store, "f", { host, ...fast, wait: async () => {} });

      const byId = Object.fromEntries(store.listSlices("f").map((s) => [s.id, s]));
      expect([byId.rf?.status, byId.rn?.status, byId.bf?.status]).toEqual(["blocked", "blocked", "blocked"]);
      expect(byId.rf?.lastError).toBe("reviewer review did not pass: found a bug");
      expect(byId.rn?.lastError).toBe("reviewer review did not pass: no verdict: looks good");
      expect(byId.bf?.lastError).toBe("Builder failed: bf failed");
      const rfReview = byId.rf?.reviews[0];
      expect(rfReview?.passed).toBe(false);
      expect(rfReview?.patchId).toBe(byId.rf?.verifyReceipt?.patchId as string);
      expect(byId.rn?.reviews.map((r) => r.passed)).toEqual([false]);
      expect(git(repo, ["rev-parse", "captain/f/integration"])).toBe(base);
      expect(store.listUnsettledWorkers("f")).toEqual([]);
    }),
  );

  test(
    "a reached cap claims nothing and starts no worker",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "cap", goal: "Capped", caps: { tokens: 100 } });
      store.addSlice({ missionSlug: "cap", id: "s1", title: "One", scopeGlobs: ["s1/**"] });
      store.addSpend("cap", { tokens: 100 });
      const host = new FakeHost();
      const results = await runMission(store, "cap", { host, ...fast, wait: async () => {} });
      expect(results.map(kinds)).toEqual([["pause"], []]);
      expect(store.getMission("cap")?.status).toBe("paused");
      expect(store.meter.lastPause("cap")?.reason).toBe("Cap reached: tokens 100/100");
      expect(store.getSlice("cap", "s1")?.status).toBe("pending");
      expect(host.started).toEqual([]);
    }),
  );

  test(
    "a stale review (patch-id changed) starts a new reviewer for the new patch-id instead of merging",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "s", goal: "Stale" });
      store.addSlice({ missionSlug: "s", id: "x", title: "X", scopeGlobs: ["x/**"] });
      const host = new FakeHost();
      const step = () => runStep(store, "s", { host, ...fast });

      expect(kinds(await step())).toEqual(["claim", "prepare", "startWorker"]);
      expect(kinds(await step())).toEqual([]);
      expect(kinds(await step())).toEqual(["settle", "complete", "verify"]);
      const p1 = store.getSlice("s", "x")?.verifyReceipt?.patchId as string;
      const review1 = await step();
      expect(review1.applied.map((a) => a.effect)).toEqual([
        { kind: "startWorker", sliceId: "x", role: "reviewer", patchId: p1 },
      ]);
      expect(kinds(await step())).toEqual([]);

      const worktree = store.getSlice("s", "x")?.worktreePath as string;
      commitFile(worktree, "x/more.txt", "more\n");
      const p2 = (await verifySlice(store, "s", "x", { commands: ["true"] })).patchId;
      expect(p2).not.toBe(p1);

      const stale = await step();
      expect(kinds(stale)).toEqual(["settle", "recordReview", "startWorker"]);
      expect(stale.applied[1]?.effect).toMatchObject({ kind: "recordReview", passed: true, patchId: p1 });
      expect(stale.applied[2]?.effect).toEqual({
        kind: "startWorker",
        sliceId: "x",
        role: "reviewer",
        patchId: p2,
      });

      await runMission(store, "s", { host, ...fast, wait: async () => {} });
      const done = store.getSlice("s", "x");
      expect(done?.status).toBe("integrated");
      expect(done?.reviews.map((r) => [r.patchId, r.passed])).toEqual([
        [p1, true],
        [p2, true],
      ]);
    }),
  );
});
