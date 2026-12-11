import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyRisk } from "../src/captain/risk.js";
import type { JudgeHost, JudgeReply, JudgeRequest } from "../src/captain/step/judge.js";
import { hashToken, readWorkerReport, settlingReport } from "../src/captain/step/report.js";
import type { StepResult } from "../src/captain/step/runner.js";
import type { Observation, WorkerHost, WorkerStartRequest } from "../src/captain/step/types.js";
import { CaptainStore } from "../src/captain/store.js";
import type { MissionRecord, SliceRecord, VerifyReceipt, WorkerRecord } from "../src/captain/types.js";

export function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

export function initGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-step-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Captain Test"]);
  git(dir, ["config", "user.email", "captain@example.com"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# test\n", "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "initial"]);
  return dir;
}

export function commitFile(cwd: string, relPath: string, content: string): void {
  const full = path.join(cwd, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  git(cwd, ["add", relPath]);
  git(cwd, ["commit", "-m", `add ${relPath}`]);
}

export type Verdict = "pass" | "fail" | "none";
export interface Plan {
  builder?: "completed" | "failed" | "blocked";
  /** A completed builder commits `<slice>/file.txt` unless this is false. */
  commit?: boolean;
  verdict?: Verdict;
  /** Builders on this slice run forever. */
  hang?: boolean;
  /** Reviewers on this slice find a report.json without their token, as if another worker wrote it. */
  forged?: boolean;
  /** Replaces a completed builder's default commit. `attempt` counts this slice's builders from 1. */
  onBuild?: (req: WorkerStartRequest, attempt: number) => void;
}

/**
 * Each worker does its work on its first observation (reported as running) and settles on the next.
 * Builders commit `<slice>/file.txt` and write report.json; reviewers write a verdict. Runs are keyed by
 * the `worker` label, so a worker recorded without a terminal is found the way `hc` finds it.
 */
export class FakeHost implements WorkerHost {
  readonly started: WorkerStartRequest[] = [];
  readonly stopped: string[] = [];
  /** The files each builder's worktree held when it started. */
  readonly filesAtStart = new Map<string, string[]>();
  /** Throws from the next `start` before starting anything. */
  refuseStart = false;
  /** Starts the next worker, then throws, as if the runner died before recording the terminal. */
  dieAfterStart = false;
  /** Every `stop` throws, as if the terminal could not be reached. */
  refuseStop = false;
  private readonly builds = new Map<string, number>();
  private readonly runs = new Map<string, { req: WorkerStartRequest; terminal: string; worked: boolean }>();

  constructor(private readonly plans: Record<string, Plan> = {}) {}

  async start(req: WorkerStartRequest): Promise<{ terminal: string }> {
    if (this.refuseStart) {
      this.refuseStart = false;
      throw new Error("host refused to start");
    }
    const terminal = `fake:${this.started.length + 1}`;
    this.started.push(req);
    this.runs.set(req.labels.worker, { req, terminal, worked: false });
    if (req.role === "builder") this.filesAtStart.set(req.sliceId, git(req.cwd, ["ls-files"]).split("\n"));
    if (this.dieAfterStart) {
      this.dieAfterStart = false;
      throw new Error("runner died after host.start");
    }
    return { terminal };
  }

  async observe(workers: readonly WorkerRecord[]): Promise<Observation[]> {
    return workers.map((w): Observation => {
      const run = this.runs.get(w.id);
      if (!run) {
        return {
          workerId: w.id,
          state: "settled",
          outcome: "failed",
          verdict: null,
          summary: "never started",
        };
      }
      if (w.terminal !== null && w.terminal !== run.terminal) throw new Error(`wrong terminal ${w.terminal}`);
      const running: Observation =
        w.terminal === null
          ? { workerId: w.id, state: "running", terminal: run.terminal }
          : { workerId: w.id, state: "running" };
      if (!run.worked) {
        this.work(run.req);
        run.worked = true;
        return running;
      }
      const report = settlingReport(readWorkerReport(w.reportPath, w.tokenHash));
      if (!report) return running;
      return {
        workerId: w.id,
        state: "settled",
        outcome: report.status,
        verdict: report.verdict ?? null,
        summary: report.summary ?? "",
      };
    });
  }

  async stop(terminal: string): Promise<void> {
    if (this.refuseStop) throw new Error("no such terminal");
    this.stopped.push(terminal);
  }

  private work(req: WorkerStartRequest): void {
    const plan = this.plans[req.sliceId] ?? {};
    let report: Record<string, unknown>;
    if (req.role === "builder") {
      if (plan.hang) return;
      const status = plan.builder ?? "completed";
      const attempt = (this.builds.get(req.sliceId) ?? 0) + 1;
      this.builds.set(req.sliceId, attempt);
      if (plan.onBuild) plan.onBuild(req, attempt);
      else if (status === "completed" && plan.commit !== false) {
        commitFile(req.cwd, `${req.sliceId}/file.txt`, `${req.sliceId}\n`);
      }
      report = { status, summary: `${req.sliceId} ${status}` };
    } else {
      const verdict = plan.verdict ?? "pass";
      report = { status: "completed", summary: verdict === "fail" ? "found a bug" : "looks good" };
      if (verdict !== "none") report.verdict = verdict;
    }
    const token = /"token":"([0-9a-f]+)"/.exec(req.prompt)?.[1];
    if (token && !(plan.forged && req.role !== "builder")) report.token = token;
    fs.writeFileSync(req.reportPath, JSON.stringify(report), "utf8");
  }
}

/** Answers each ask from a list (the last answer repeats), or throws. */
export class FakeJudge implements JudgeHost {
  readonly asked: JudgeRequest[] = [];
  constructor(private readonly replies: (Partial<JudgeReply> | Error)[]) {}
  async ask(req: JudgeRequest): Promise<JudgeReply> {
    this.asked.push(req);
    const r = this.replies[Math.min(this.asked.length, this.replies.length) - 1];
    if (r instanceof Error) throw r;
    return { answer: "retry", reason: "", parts: [], tokens: 7, error: null, ...r };
  }
}

export const fast = { verifyCommands: ["true"], postMergeCommands: ["true"], maxSteps: 60 };
export const kinds = (r: StepResult): string[] => r.applied.map((a) => a.effect.kind);

/** What `start` records once pre-flight passed (`mission.started`), for tests that drive the unit without it. */
export function markStarted(store: CaptainStore, slug: string): void {
  store.meter.markStarted(slug, { release: "test-release", unit: "test.service", at: 1 });
}

export function withRepo(fn: (repo: string, store: CaptainStore) => Promise<void>): () => Promise<void> {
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

/** A mission record from a throwaway store, for `decide` table tests. */
export function missionFixture(slug: string): MissionRecord {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "captain-decide-"));
  const store = new CaptainStore(repo);
  try {
    return store.initMission({ slug, goal: slug });
  } finally {
    store.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

export function slice(
  id: string,
  status: SliceRecord["status"],
  extra: Partial<SliceRecord> = {},
): SliceRecord {
  return {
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
  };
}

/** The report token of every `worker()` fixture. */
export const TEST_TOKEN = "0123456789abcdef".repeat(4);

export function worker(
  id: string,
  sliceId: string,
  role: WorkerRecord["role"],
  patchId: string | null,
  extra: Partial<WorkerRecord> = {},
): WorkerRecord {
  return {
    id,
    missionSlug: "p",
    sliceId,
    role,
    terminal: `t-${id}`,
    reportPath: `/nowhere/${id}/report.json`,
    tokenHash: hashToken(TEST_TOKEN),
    patchId,
    startedAt: 1,
    endedAt: null,
    outcome: null,
    verdict: null,
    summary: null,
    appliedAt: null,
    ...extra,
  };
}

export function receipt(files: string[], patchId = "p1"): VerifyReceipt {
  return {
    headSha: "h1",
    patchId,
    dirty: false,
    risk: classifyRisk(files, 2),
    commands: [],
    passed: true,
    verifiedAt: 1,
  };
}
