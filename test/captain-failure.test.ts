import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decide } from "../src/captain/step/decide.js";
import { resolveFailure, splitDepth } from "../src/captain/step/failure.js";
import type { JudgeHost, JudgeReply, JudgeRequest } from "../src/captain/step/judge.js";
import {
  hashToken,
  MAX_REPORT_BYTES,
  NOT_THIS_WORKER,
  readWorkerReport,
} from "../src/captain/step/report.js";
import { runMission, runStep, tracePath } from "../src/captain/step/runner.js";
import type { WorkerStartRequest } from "../src/captain/step/types.js";
import type { SplitPart } from "../src/captain/store-failures.js";
import { FakeHost, fast, missionFixture, slice, withRepo, worker } from "./step-fixtures.js";

/** Answers each ask from a list (the last answer repeats), or throws. */
class FakeJudge implements JudgeHost {
  readonly asked: JudgeRequest[] = [];
  constructor(private readonly replies: (Partial<JudgeReply> | Error)[]) {}
  async ask(req: JudgeRequest): Promise<JudgeReply> {
    this.asked.push(req);
    const r = this.replies[Math.min(this.asked.length, this.replies.length) - 1];
    if (r instanceof Error) throw r;
    return { answer: "retry", reason: "", parts: [], tokens: 7, error: null, ...r };
  }
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "captain-report-"));
const tokenOf = (prompt: string) => /"token":"([0-9a-f]+)"/.exec(prompt)?.[1] ?? "";
const parts = (...titles: string[]): SplitPart[] =>
  titles.map((t) => ({ title: t, description: "", scopeGlobs: [] }));

describe("report.json is bound to the worker that wrote it", () => {
  test("a report counts only with this worker's token, and the token never leaves the read", () => {
    const dir = tmp();
    const file = path.join(dir, "report.json");
    const token = "ab".repeat(32);
    fs.writeFileSync(file, JSON.stringify({ token, status: "completed", verdict: "pass" }));
    const ok = readWorkerReport(file, hashToken(token));
    expect(ok).toMatchObject({
      kind: "ok",
      saysCompleted: true,
      report: { status: "completed", verdict: "pass" },
    });
    expect(JSON.stringify(ok)).not.toContain(token);
    expect(readWorkerReport(file, hashToken("cd".repeat(32)))).toEqual({ kind: "foreign" });
    expect(readWorkerReport(file, null)).toEqual({ kind: "foreign" });
    fs.writeFileSync(file, JSON.stringify({ status: "completed", verdict: "pass" }));
    expect(readWorkerReport(file, hashToken(token))).toEqual({ kind: "foreign" });
    expect(readWorkerReport(path.join(dir, "none.json"), hashToken(token))).toEqual({ kind: "none" });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a report.json that is a symlink, a FIFO or over 1 MiB is refused without reading it whole", () => {
    const dir = tmp();
    const real = path.join(dir, "real.json");
    fs.writeFileSync(real, "{}");
    const link = path.join(dir, "link.json");
    fs.symlinkSync(real, link);
    expect(readWorkerReport(link, null)).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("symlink"),
    });
    const fifo = path.join(dir, "fifo.json");
    execFileSync("mkfifo", [fifo]);
    expect(readWorkerReport(fifo, null)).toMatchObject({
      kind: "refused",
      reason: "report.json is not a regular file",
    });
    const big = path.join(dir, "big.json");
    fs.writeFileSync(big, " ".repeat(MAX_REPORT_BYTES + 1));
    expect(readWorkerReport(big, null)).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("over"),
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test(
    "each worker gets its own token in its prompt; the store, the trace and a start error never hold it",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "Tokens" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const host = new FakeHost();
      await runMission(store, "m", { host, ...fast, wait: async () => {} });
      expect(store.getSlice("m", "a")?.status).toBe("integrated");
      const tokens = host.started.map((r) => tokenOf(r.prompt));
      expect(tokens.every((t) => t.length === 64)).toBe(true);
      expect(new Set(tokens).size).toBe(tokens.length);

      const refusing = new FakeHost();
      refusing.start = async (req: WorkerStartRequest) => {
        tokens.push(tokenOf(req.prompt));
        throw new Error(`hc run failed: ${req.prompt}`);
      };
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const r = await runStep(store, "m", { host: refusing, ...fast });
      const start = r.applied.find((a) => a.effect.kind === "startWorker");
      expect(String(start?.result.reason)).toContain("[token]");

      const mission = store.getMission("m");
      const files = [tracePath(mission as NonNullable<typeof mission>), store.dbPath, `${store.dbPath}-wal`];
      for (const f of files.filter((x) => fs.existsSync(x))) {
        const bytes = fs.readFileSync(f, "latin1");
        for (const t of tokens) expect(bytes.includes(t)).toBe(false);
      }
      expect(repo).toBeTruthy();
    }),
  );

  test(
    "a reviewer's report written without its token settles failed, so the review never passes",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Forged" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      await runMission(store, "m", {
        host: new FakeHost({ a: { forged: true } }),
        ...fast,
        wait: async () => {},
      });
      const a = store.getSlice("m", "a");
      expect(a?.status).toBe("blocked");
      expect(a?.reviews.map((r) => [r.lens, r.passed])).toEqual([["reviewer", false]]);
      expect(a?.reviews[0]?.findings).toContain(NOT_THIS_WORKER);
    }),
  );
});

describe("failures go through the judge and kernel.afterFailure", () => {
  test(
    "a failed builder the judge retries goes back to pending and builds again, until the retry cap escalates",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Retry" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const host = new FakeHost({ a: { builder: "failed" } });
      const judge = new FakeJudge([{ answer: "retry" }]);
      await runMission(store, "m", { host, judge, ...fast, wait: async () => {} });
      const a = store.getSlice("m", "a");
      expect([a?.status, a?.retryCount, a?.lastError]).toEqual(["blocked", 2, "Builder failed: a failed"]);
      expect(host.started.filter((r) => r.role === "builder").length).toBe(3);
      expect(store.failures.judgeRuns("m").map((j) => [j.sliceId, j.answer, j.tokens])).toEqual([
        ["a", "retry", 7],
        ["a", "retry", 7],
        ["a", "retry", 7],
      ]);
      expect(store.failures.escalations("m")).toMatchObject([
        { sliceId: "a", trigger: "failure", judge: "retry", cause: { kind: "work" }, status: "blocked" },
      ]);
    }),
  );

  test(
    "a split replaces the slice with parts, and a slice that depended on it waits for every part",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "Split" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "m", id: "c", title: "C", scopeGlobs: ["c/**"], dependsOn: ["a"] });
      const host = new FakeHost({ a: { builder: "failed" } });
      const judge = new FakeJudge([{ answer: "split", parts: parts("First", "Second") }]);
      await runMission(store, "m", { host, judge, ...fast, wait: async () => {} });
      const byId = Object.fromEntries(store.listSlices("m").map((s) => [s.id, s]));
      expect(["a", "a.1", "a.2", "c"].map((id) => byId[id]?.status)).toEqual([
        "split",
        "integrated",
        "integrated",
        "integrated",
      ]);
      expect([byId["a.1"]?.parentSliceId, byId["a.1"]?.scopeGlobs]).toEqual(["a", ["a/**"]]);
      expect(byId.c?.dependsOn).toEqual(["a.1", "a.2"]);
      const merged = execFileSync("git", ["log", "--first-parent", "--format=%s", "captain/m/integration"], {
        cwd: repo,
        encoding: "utf8",
      });
      expect(merged.indexOf("integrate c")).toBeLessThan(merged.indexOf("integrate a.2"));
    }),
  );

  test(
    "a part of a part can't split again: at depth 2 a split answer escalates",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Depth" });
      store.addSlice({ missionSlug: "m", id: "x", title: "X", scopeGlobs: ["x/**"] });
      store.addSlice({ missionSlug: "m", id: "x.1", title: "X1", scopeGlobs: ["x/**"], parentSliceId: "x" });
      store.addSlice({
        missionSlug: "m",
        id: "x.1.1",
        title: "X11",
        scopeGlobs: ["x/**"],
        parentSliceId: "x.1",
      });
      store.releaseSlice("m", "x", "split", "split");
      store.releaseSlice("m", "x.1", "split", "split");
      expect(splitDepth(store.listSlices("m"), store.getSlice("m", "x.1.1") as never)).toBe(2);
      const judge = new FakeJudge([{ answer: "split", parts: parts("P", "Q") }]);
      await runMission(store, "m", {
        host: new FakeHost({ "x.1.1": { builder: "failed" } }),
        judge,
        ...fast,
        wait: async () => {},
      });
      expect(store.getSlice("m", "x.1.1")?.status).toBe("blocked");
      expect(store.listSlices("m").length).toBe(3);
      expect(store.failures.escalations("m")).toMatchObject([
        { sliceId: "x.1.1", trigger: "failure", judge: "split" },
      ]);
    }),
  );

  test(
    "a malformed, refused or missing judge answer escalates",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Bad judges" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const host = new FakeHost({ a: { builder: "failed" } });
      const judge = new FakeJudge([
        { answer: "malformed", error: "no JSON" },
        new Error("pi-fabric exited 1"),
      ]);
      await runMission(store, "m", { host, judge, ...fast, maxSteps: 4, wait: async () => {} }).catch(
        () => {},
      );
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      expect(store.failures.judgeRuns("m").map((j) => [j.answer, j.error])).toEqual([
        ["malformed", "no JSON"],
      ]);

      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const throwing = new FakeJudge([new Error("pi-fabric exited 1")]);
      await runMission(store, "m", {
        host: new FakeHost({ b: { builder: "failed" } }),
        judge: throwing,
        ...fast,
        wait: async () => {},
      });
      expect(store.getSlice("m", "b")?.status).toBe("blocked");
      expect(store.failures.judgeRuns("m")[1]).toMatchObject({
        sliceId: "b",
        answer: "malformed",
        error: "Judge failed: pi-fabric exited 1",
      });

      store.addSlice({ missionSlug: "m", id: "c", title: "C", scopeGlobs: ["c/**"] });
      await runMission(store, "m", {
        host: new FakeHost({ c: { builder: "failed" } }),
        ...fast,
        wait: async () => {},
      });
      expect(store.getSlice("m", "c")?.status).toBe("blocked");
      expect(store.failures.escalations("m").map((e) => [e.sliceId, e.judge])).toEqual([
        ["a", "malformed"],
        ["b", "malformed"],
        ["c", "malformed"],
      ]);
    }),
  );

  test(
    "a failed security review escalates without asking the judge; a failed reviewer review asks it",
    withRepo(async (_repo, store) => {
      const mission = store.initMission({ slug: "m", goal: "Lenses" });
      for (const id of ["s", "r"]) {
        store.addSlice({ missionSlug: "m", id, title: id, scopeGlobs: [`${id}/**`] });
        store.claimSlice("m", id);
      }
      const judge = new FakeJudge([{ answer: "retry" }]);
      const ctx = { store, mission, judge, now: () => 5, newId: () => `j${judge.asked.length}` };
      const sec = await resolveFailure(ctx, {
        kind: "fail",
        sliceId: "s",
        cause: { kind: "review", lens: "security-reviewer" },
        reason: "leak",
      });
      expect(sec()).toMatchObject({ ok: true, next: "escalate" });
      expect(judge.asked.length).toBe(0);
      expect(store.getSlice("m", "s")?.status).toBe("blocked");
      const rev = await resolveFailure(ctx, {
        kind: "fail",
        sliceId: "r",
        cause: { kind: "review", lens: "reviewer" },
        reason: "bug",
      });
      expect(rev()).toMatchObject({ ok: true, next: "retry", judge: "retry" });
      expect(judge.asked.map((q) => q.sliceId)).toEqual(["r"]);
      expect(store.getSlice("m", "r")?.status).toBe("pending");
    }),
  );

  test(
    "a required lens whose template is missing escalates and starts no reviewer",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Templates" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const host = new FakeHost();
      host.templates = async () => ["builder"];
      await runMission(store, "m", { host, ...fast, wait: async () => {} });
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      expect(store.getSlice("m", "a")?.lastError).toBe(
        "No template for required lens: reviewer (template reviewer)",
      );
      expect(host.started.map((r) => r.role)).toEqual(["builder"]);
      expect(store.failures.escalations("m").map((e) => e.trigger)).toEqual(["template"]);
    }),
  );

  test("a reviewer that settles after its slice blocked, merged or went back to pending is discarded, not recorded", () => {
    for (const status of ["blocked", "integrated", "pending"] as const) {
      const done = worker("wr", "b", "reviewer", "p1", {
        endedAt: 5,
        outcome: "completed",
        verdict: "pass",
        summary: "ok",
      });
      const effects = decide({
        mission: missionFixture("p"),
        slices: [slice("b", status)],
        workers: [],
        settled: [done],
        observations: [],
        now: 10,
      });
      // A pending slice may be claimed again in the same step; only the reviewer's own effects matter here.
      const mine = effects.filter((e) => "workerId" in e && e.workerId === "wr");
      expect(effects.some((e) => e.kind === "recordReview")).toBe(false);
      expect(mine).toEqual([
        {
          kind: "discard",
          sliceId: "b",
          workerId: "wr",
          reason: `Reviewer completed, but slice b is ${status}`,
        },
      ]);
    }
  });
});
