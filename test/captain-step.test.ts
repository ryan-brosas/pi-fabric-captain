import { describe, expect, spyOn, test } from "bun:test";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { verifySlice } from "../src/captain/git-refinery.js";
import { classifyRisk } from "../src/captain/risk.js";
import { decide } from "../src/captain/step/decide.js";
import { runMission, runStep, type StepResult, tracePath } from "../src/captain/step/runner.js";
import type { Observation, Snapshot, WorkerHost, WorkerStartRequest } from "../src/captain/step/types.js";
import { CaptainStore } from "../src/captain/store.js";
import type { SliceRecord, WorkerRecord } from "../src/captain/types.js";
import { readHerdrReport } from "../src/herdr/settlement.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-step-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Captain Test"]);
  git(dir, ["config", "user.email", "captain@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# test\n", "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "initial"]);
  return dir;
}

function commitFile(cwd: string, relPath: string, content: string): void {
  const full = path.join(cwd, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  git(cwd, ["add", relPath]);
  git(cwd, ["commit", "-m", `add ${relPath}`]);
}

type Verdict = "pass" | "fail" | "none";
interface Plan {
  builder?: "completed" | "failed" | "blocked";
  verdict?: Verdict;
}

/**
 * Each worker does its work on its first observation (reported as running) and settles on the next.
 * Builders commit `<slice>/file.txt` and write report.json; reviewers write a verdict.
 */
class FakeHost implements WorkerHost {
  readonly started: WorkerStartRequest[] = [];
  /** The files each builder's worktree held when it started. */
  readonly filesAtStart = new Map<string, string[]>();
  private readonly runs = new Map<string, { req: WorkerStartRequest; worked: boolean }>();

  constructor(private readonly plans: Record<string, Plan> = {}) {}

  async start(req: WorkerStartRequest): Promise<{ terminal: string }> {
    const terminal = `fake:${this.started.length + 1}`;
    this.started.push(req);
    this.runs.set(terminal, { req, worked: false });
    if (req.role === "builder") this.filesAtStart.set(req.sliceId, git(req.cwd, ["ls-files"]).split("\n"));
    return { terminal };
  }

  async observe(workers: readonly WorkerRecord[]): Promise<Observation[]> {
    return workers.map((w): Observation => {
      const run = this.runs.get(w.terminal);
      if (!run) throw new Error(`unknown terminal ${w.terminal}`);
      if (!run.worked) {
        this.work(run.req);
        run.worked = true;
        return { workerId: w.id, state: "running" };
      }
      const report = readHerdrReport(w.reportPath);
      if (!report) return { workerId: w.id, state: "running" };
      return {
        workerId: w.id,
        state: "settled",
        outcome: report.status,
        verdict: report.verdict ?? null,
        summary: report.summary ?? "",
      };
    });
  }

  async stop(): Promise<void> {}

  private work(req: WorkerStartRequest): void {
    const plan = this.plans[req.sliceId] ?? {};
    let report: Record<string, unknown>;
    if (req.role === "builder") {
      const status = plan.builder ?? "completed";
      if (status === "completed") commitFile(req.cwd, `${req.sliceId}/file.txt`, `${req.sliceId}\n`);
      report = { status, summary: `${req.sliceId} ${status}` };
    } else {
      const verdict = plan.verdict ?? "pass";
      report = { status: "completed", summary: verdict === "fail" ? "found a bug" : "looks good" };
      if (verdict !== "none") report.verdict = verdict;
    }
    fs.writeFileSync(req.reportPath, JSON.stringify(report), "utf8");
  }
}

const fast = { verifyCommands: ["true"], postMergeCommands: ["true"], maxSteps: 60 };
const kinds = (r: StepResult): string[] => r.applied.map((a) => a.effect.kind);

function withRepo(fn: (repo: string, store: CaptainStore) => Promise<void>): () => Promise<void> {
  return async () => {
    const repo = initGitRepo();
    const store = new CaptainStore(repo);
    try {
      await fn(repo, store);
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  };
}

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
        expect(r.labels).toEqual({ mission: "m", slice: r.sliceId, role: r.role });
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
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "captain-decide-"));
    const store = new CaptainStore(repo);
    const mission = store.initMission({ slug: "p", goal: "Pure" });
    store.close();
    fs.rmSync(repo, { recursive: true, force: true });
    const slice = (
      id: string,
      status: SliceRecord["status"],
      extra: Partial<SliceRecord> = {},
    ): SliceRecord => ({
      missionSlug: "p",
      id,
      title: id.toUpperCase(),
      description: "",
      status,
      kind: "parallel",
      seatRunner: "pi-durable",
      seatMachine: null,
      scopeGlobs: [`${id}/**`],
      dependsOn: [],
      parentSliceId: null,
      worktreePath: null,
      branchName: null,
      headSha: null,
      terminalAddress: null,
      retryCount: 0,
      verifyReceipt: null,
      reviews: [],
      lastError: null,
      createdAt: 1,
      updatedAt: 1,
      ...extra,
    });
    const worker = (id: string, sliceId: string, role: WorkerRecord["role"], patchId: string | null) => ({
      id,
      missionSlug: "p",
      sliceId,
      role,
      terminal: `t-${id}`,
      reportPath: `/nowhere/${id}/report.json`,
      patchId,
      startedAt: 1,
      endedAt: null,
      outcome: null,
      verdict: null,
      summary: null,
    });
    const receipt = {
      headSha: "h1",
      patchId: "p1",
      dirty: false,
      risk: classifyRisk(["b/file.txt"], 2),
      commands: [],
      passed: true,
      verifiedAt: 1,
    };
    const snapshot: Snapshot = {
      mission,
      slices: [
        slice("a", "pending"),
        slice("b", "completed", { verifyReceipt: receipt }),
        slice("c", "in_progress"),
      ],
      workers: [worker("wc", "c", "builder", null), worker("wb", "b", "reviewer", "p1")],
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
      { kind: "startWorker", sliceId: "a", role: "builder", patchId: null },
      { kind: "complete", sliceId: "c" },
      { kind: "verify", sliceId: "c" },
      { kind: "merge", sliceId: "b" },
    ]);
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
      expect(results.map(kinds)).toEqual([[]]);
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

      expect(kinds(await step())).toEqual(["claim", "startWorker"]);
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
      const p2 = verifySlice(store, "s", "x", { commands: ["true"] }).patchId;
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
