import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HcWorkerHost, isRecoveryShell } from "../src/captain/step/hc-host.js";
import { runStep } from "../src/captain/step/runner.js";
import { parseTerminalInfo } from "../src/herdr/hc-client.js";
import type { HerdrClient, HerdrRunOptions, HerdrRunResult, HerdrTerminalInfo } from "../src/herdr/types.js";
import { commitFile, FakeJudge, fast, git, kinds, TEST_TOKEN, withRepo, worker } from "./step-fixtures.js";

const unused = async (): Promise<never> => {
  throw new Error("not used");
};

/** An in-memory `hc` that outlives a Captain restart: the test makes a new host over the same client. */
class KeptHc implements HerdrClient {
  readonly terminals = new Map<string, HerdrTerminalInfo>();
  readonly killed: string[] = [];
  private n = 0;
  async run(o: HerdrRunOptions): Promise<HerdrRunResult> {
    const address = `t${++this.n}`;
    const argv = ["sh", "-c", o.argv.join(" ")];
    this.terminals.set(address, {
      address,
      id: address,
      state: "live",
      status: "working",
      labels: { ...o.labels },
      argv,
      template: o.argv[0] ?? null,
    });
    return { address, id: address, firstMessageSent: true };
  }
  async get(t: string) {
    return this.terminals.get(t) ?? null;
  }
  async ls(o?: { labels?: Record<string, string> }) {
    const want = Object.entries(o?.labels ?? {});
    return [...this.terminals.values()].filter((t) => want.every(([k, v]) => t.labels[k] === v));
  }
  async read() {
    return "";
  }
  async kill(t: string) {
    const term = this.terminals.get(t);
    if (term?.state !== "live") throw new Error(`hc kill failed: ${t} not_found`);
    this.killed.push(t);
    term.state = "finished";
  }
  async templates() {
    return ["builder", "reviewer"].map((name) => ({ name, command: name, description: "" }));
  }
  /** The token Captain put in a terminal's prompt, for a fake worker's report.json. */
  token(t: string): string {
    return /"token":"([^"]+)"/.exec(this.terminals.get(t)?.argv?.join(" ") ?? "")?.[1] ?? "";
  }
  /** What `hc --keep` does to a lost worker it can't resume: a bare shell in its place. */
  loseToShell(t: string): void {
    const term = this.terminals.get(t) as HerdrTerminalInfo;
    Object.assign(term, { state: "live", status: null, argv: ["/usr/bin/bash"], template: null });
  }
  send = unused;
  interrupt = unused;
  keys = unused;
  rm = unused;
  label = unused;
  machines = unused;
  subscribeEvents(): () => void {
    throw new Error("not used");
  }
}

describe("after a restart: a worker hc --keep could not resume", () => {
  test("hc get's argv and template are parsed; a recovery shell is a live lone shell with template null", () => {
    const parsed = parseTerminalInfo({
      address: "t1",
      state: "live",
      argv: ["/usr/bin/bash"],
      template: null,
    });
    expect([parsed.argv, parsed.template]).toEqual([["/usr/bin/bash"], null]);
    expect(parseTerminalInfo({ address: "t1", argv: ["x", 3] }).argv).toBeUndefined();
    expect(parseTerminalInfo({ address: "t1", template: "direct" }).template).toBe("direct");
    expect("template" in parseTerminalInfo({ address: "t1", template: 7 })).toBe(false);
    const live = (argv: string[], template: string | null = null) => ({
      address: "t",
      id: "t",
      state: "live",
      status: null,
      labels: {},
      argv,
      template,
    });
    for (const shell of ["/usr/bin/bash", "bash", "sh", "/bin/zsh", "fish", "dash", "/usr/local/bin/nu"])
      expect([shell, isRecoveryShell(live([shell]))]).toEqual([shell, true]);
    const never: [string[], string | null][] = [
      [["pi", "--mode", "json"], null],
      [["/x/script"], null],
      [["sleep", "301"], null],
      [["node", "--check", "x"], null],
      [["nu", "--login"], null],
      [["sh", "-c", "pi --task x"], null],
      [["/usr/bin/bash", "-ic", '"$1" __resume "$2"', "x"], null],
      [["/usr/bin/bash"], "builder"],
      [["/usr/bin/bash"], "direct"],
    ];
    for (const [argv, template] of never)
      expect([argv, template, isRecoveryShell(live(argv, template))]).toEqual([argv, template, false]);
    expect(isRecoveryShell({ ...live(["/usr/bin/bash"]), state: "finished" })).toBe(false);
    expect(isRecoveryShell({ ...live([]), argv: undefined })).toBe(false);
    // An hc that does not report template at all: not read as a recovery shell (fail open to the normal rules).
    const { template: _, ...noTemplate } = live(["/usr/bin/bash"]);
    expect(isRecoveryShell(noTemplate)).toBe(false);
  });

  test("a recovery shell with no report.json settles failed and the shell is killed; a fresh host (restart) sees it", async () => {
    const client = new KeptHc();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-restart-"));
    try {
      client.terminals.set("t1", {
        address: "t1",
        id: "t1",
        state: "live",
        status: null,
        labels: {},
        argv: ["/usr/bin/bash"],
        template: null,
      });
      const w = worker("w1", "a", "builder", null, {
        terminal: "t1",
        reportPath: path.join(dir, "none.json"),
      });
      const [obs] = await new HcWorkerHost({ client }).observe([w]);
      expect(obs).toEqual({
        workerId: "w1",
        state: "settled",
        outcome: "failed",
        verdict: null,
        summary: "Could not resume after a restart: hc --keep opened /usr/bin/bash in its place",
      });
      expect(client.killed).toEqual(["t1"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a worker that finished its report.json before the loss is read again and trusted like any report", async () => {
    const client = new KeptHc();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-restart-"));
    try {
      const file = path.join(dir, "report.json");
      fs.writeFileSync(file, JSON.stringify({ token: TEST_TOKEN, status: "completed", summary: "built" }));
      client.terminals.set("t1", {
        address: "t1",
        id: "t1",
        state: "live",
        status: null,
        labels: {},
        argv: ["bash"],
        template: null,
      });
      const w = worker("w1", "a", "builder", null, { terminal: "t1", reportPath: file });
      const [obs] = await new HcWorkerHost({ client }).observe([w]);
      expect(obs).toMatchObject({ state: "settled", outcome: "completed", summary: "built" });
      // A forged report (another token) is not this worker's: failed, as everywhere.
      fs.writeFileSync(file, JSON.stringify({ token: "f".repeat(64), status: "completed" }));
      client.terminals.set("t2", {
        address: "t2",
        id: "t2",
        state: "live",
        status: null,
        labels: {},
        argv: ["bash"],
        template: null,
      });
      const [forged] = await new HcWorkerHost({ client }).observe([{ ...w, terminal: "t2" }]);
      expect(forged).toMatchObject({ state: "settled", outcome: "failed" });
      expect(client.killed).toEqual(["t1", "t2"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(
    "the unresumed builder is a failed attempt: it goes through the judge, retries, and a new builder starts",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Restart" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const client = new KeptHc();
      const judge = new FakeJudge([{ answer: "retry" }]);
      expect(
        kinds(await runStep(store, "m", { host: new HcWorkerHost({ client }), judge, ...fast })),
      ).toEqual(["claim", "prepare", "startWorker"]);
      client.loseToShell("t1");
      // Captain restarts: a new host over the same hc core.
      const host = new HcWorkerHost({ client });
      expect(kinds(await runStep(store, "m", { host, judge, ...fast }))).toEqual(["settle", "fail"]);
      expect(judge.asked.map((r) => r.sliceId)).toEqual(["a"]);
      expect(store.failures.judgeRuns("m").map((j) => j.answer)).toEqual(["retry"]);
      const a = store.getSlice("m", "a");
      expect([a?.status, a?.retryCount]).toEqual(["pending", 1]);
      expect(a?.lastError).toContain("Could not resume after a restart");
      expect(client.killed).toEqual(["t1"]);
      expect(kinds(await runStep(store, "m", { host, judge, ...fast }))).toContain("startWorker");
      expect(client.terminals.get("t2")?.labels.slice).toBe("a");
    }),
  );

  test(
    "a builder that finished before the loss is trusted only through its report.json, and verify reads git HEAD as it is now",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Restart" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const client = new KeptHc();
      await runStep(store, "m", { host: new HcWorkerHost({ client }), ...fast });
      const w = store.listUnsettledWorkers("m")[0];
      const wt = store.getSlice("m", "a")?.worktreePath as string;
      commitFile(wt, "a/file.txt", "a\n");
      fs.writeFileSync(
        w?.reportPath as string,
        JSON.stringify({ token: client.token("t1"), status: "completed", summary: "built" }),
      );
      client.loseToShell("t1");
      // While Captain was down the branch moved on; the receipt must bind to HEAD as it is now.
      commitFile(wt, "a/more.txt", "more\n");
      const host = new HcWorkerHost({ client });
      expect(kinds(await runStep(store, "m", { host, ...fast }))).toEqual(["settle", "complete", "verify"]);
      const receipt = store.getSlice("m", "a")?.verifyReceipt;
      expect(receipt?.passed).toBe(true);
      expect(receipt?.headSha).toBe(git(wt, ["rev-parse", "HEAD"]));
      expect(client.killed).toEqual(["t1"]);
    }),
  );
});
