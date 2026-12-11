import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HcWorkerHost } from "../src/captain/step/hc-host.js";
import type { WorkerStartRequest } from "../src/captain/step/types.js";
import type { HerdrClient, HerdrRunOptions, HerdrRunResult, HerdrTerminalInfo } from "../src/herdr/types.js";
import { TEST_TOKEN, worker } from "./step-fixtures.js";

const unused = async (): Promise<never> => {
  throw new Error("not used by the hc host");
};

/** An in-memory `hc`: terminals by address, label filters, and kill that throws on a gone terminal. */
class FakeHerdrClient implements HerdrClient {
  readonly terminals = new Map<string, HerdrTerminalInfo>();
  readonly runs: HerdrRunOptions[] = [];
  readonly killed: string[] = [];
  firstMessageSent: boolean | undefined = true;
  /** The terminal ends on its own just before `kill` reaches it. */
  exitBeforeKill = false;

  add(address: string, info: Partial<HerdrTerminalInfo> = {}): void {
    this.terminals.set(address, {
      address,
      id: address,
      state: "live",
      status: "working",
      labels: {},
      ...info,
    });
  }

  async run(options: HerdrRunOptions): Promise<HerdrRunResult> {
    this.runs.push(options);
    const address = `t${this.runs.length}`;
    this.add(address, { name: options.name, labels: { ...options.labels } });
    return { address, id: address, firstMessageSent: this.firstMessageSent, firstMessageReason: "not ready" };
  }

  async get(target: string): Promise<HerdrTerminalInfo | null> {
    return this.terminals.get(target) ?? null;
  }

  async ls(options?: { all?: boolean; labels?: Record<string, string> }): Promise<HerdrTerminalInfo[]> {
    const want = Object.entries(options?.labels ?? {});
    return [...this.terminals.values()].filter((t) => want.every(([k, v]) => t.labels[k] === v));
  }

  /** What `read` returns as the terminal's screen. */
  screen = "screen tail";

  async read(): Promise<string> {
    return this.screen;
  }

  async kill(target: string): Promise<void> {
    const t = this.terminals.get(target);
    if (this.exitBeforeKill && t) t.state = "exited";
    if (t?.state !== "live") throw new Error(`hc kill failed: ${target} not_found`);
    this.killed.push(target);
    t.state = "exited";
  }

  send = unused;
  interrupt = unused;
  keys = unused;
  rm = unused;
  label = unused;
  templates = unused;
  machines = unused;
  subscribeEvents(): () => void {
    throw new Error("not used by the hc host");
  }
}

function setup() {
  const client = new FakeHerdrClient();
  const host = new HcWorkerHost({ client });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-hc-host-"));
  const report = (id: string, body?: Record<string, unknown>): string => {
    const file = path.join(dir, id, "report.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (body) fs.writeFileSync(file, JSON.stringify({ token: TEST_TOKEN, ...body }));
    return file;
  };
  return { client, host, report };
}

const request: WorkerStartRequest = {
  missionSlug: "m",
  sliceId: "a",
  role: "reviewer",
  template: "reviewer",
  cwd: "/repo/.pi/captains/m/worktrees/a",
  prompt: "Review slice a",
  reportPath: "/drive/workers/w1/report.json",
  labels: { mission: "m", slice: "a", role: "reviewer", worker: "w1" },
  readOnly: true,
};

describe("hc worker host", () => {
  test("start runs the template with its task in the worktree, in the background, kept, with the worker labels", async () => {
    const { client, host } = setup();
    expect(await host.start(request)).toEqual({ terminal: "t1" });
    const run = client.runs[0] as HerdrRunOptions;
    expect(run.argv).toEqual(["reviewer", "Review slice a"]);
    expect(run.cwd).toBe(request.cwd);
    expect(run.labels).toEqual({ mission: "m", slice: "a", role: "reviewer", worker: "w1" });
    expect([run.background, run.keep, run.noParent, run.outliveParent, run.noNotify]).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(run.name).toMatch(/^[a-z0-9_-]{1,32}$/);
  });

  test("a terminal that did not take its task is stopped and start throws", async () => {
    const { client, host } = setup();
    client.firstMessageSent = false;
    await expect(host.start(request)).rejects.toThrow("did not take its task");
    expect(client.killed).toEqual(["t1"]);
  });

  test("settles on report.json plus terminal state", async () => {
    const { client, host, report } = setup();
    const pass = { status: "completed", verdict: "pass", summary: "looks good" };
    client.add("working", { status: "working" });
    client.add("idle-no-report", { status: "idle" });
    client.add("idle-pass", { status: "idle" });
    client.add("exited-pass", { state: "exited", status: null, exitCode: 0 });
    client.add("exited-bad-code", { state: "exited", status: null, exitCode: 2 });
    client.add("exited-no-report", { state: "exited", status: null, exitCode: 0 });
    client.add("asks", { status: "blocked" });
    client.add("error", { status: "error" });
    client.add("blocked-report", { status: "idle" });
    const ws = [
      worker("w1", "a", "builder", null, { terminal: "working", reportPath: report("w1", pass) }),
      worker("w2", "a", "builder", null, { terminal: "idle-no-report", reportPath: report("w2") }),
      worker("w3", "a", "reviewer", "p1", { terminal: "idle-pass", reportPath: report("w3", pass) }),
      worker("w4", "a", "reviewer", "p1", { terminal: "exited-pass", reportPath: report("w4", pass) }),
      worker("w5", "a", "reviewer", "p1", { terminal: "exited-bad-code", reportPath: report("w5", pass) }),
      worker("w6", "a", "builder", null, { terminal: "exited-no-report", reportPath: report("w6") }),
      worker("w7", "a", "builder", null, { terminal: "asks", reportPath: report("w7") }),
      worker("w8", "a", "builder", null, { terminal: "error", reportPath: report("w8") }),
      worker("w9", "a", "builder", null, {
        terminal: "blocked-report",
        reportPath: report("w9", { status: "blocked", summary: "needs a key" }),
      }),
    ];
    const seen = (await host.observe(ws)).map((o) =>
      o.state === "running" ? [o.workerId, "running"] : [o.workerId, o.outcome, o.verdict],
    );
    expect(seen).toEqual([
      ["w1", "running"],
      ["w2", "running"],
      ["w3", "completed", "pass"],
      ["w4", "completed", "pass"],
      ["w5", "failed", "pass"],
      ["w6", "failed", null],
      ["w7", "blocked", null],
      ["w8", "failed", null],
      ["w9", "blocked", null],
    ]);
  });

  test("a builder settles completed only when report.json says status completed", async () => {
    const { client, host, report } = setup();
    client.add("done", { state: "exited", status: null, exitCode: 0 });
    const raw = (id: string, text: string): string => {
      const file = report(id);
      fs.writeFileSync(file, text);
      return file;
    };
    const obs = await host.observe([
      worker("w1", "a", "builder", null, { terminal: "done", reportPath: report("w1", {}) }),
      worker("w2", "a", "builder", null, { terminal: "done", reportPath: raw("w2", "I gave up") }),
      worker("w3", "a", "builder", null, {
        terminal: "done",
        reportPath: report("w3", { status: "failure" }),
      }),
      worker("w4", "a", "builder", null, {
        terminal: "done",
        reportPath: report("w4", { status: "completed" }),
      }),
    ]);
    expect(obs.map((o) => (o.state === "settled" ? o.outcome : o.state))).toEqual([
      "failed",
      "failed",
      "failed",
      "completed",
    ]);
  });

  test("a live terminal at done without report.json settles failed after the grace period", async () => {
    const client = new FakeHerdrClient();
    let clock = 1_000;
    const host = new HcWorkerHost({ client, doneGraceMs: 2_500, now: () => clock });
    const { report } = setup();
    client.add("done", { status: "done" });
    client.add("done-with-report", { status: "done" });
    const ws = [
      worker("w1", "a", "builder", null, { terminal: "done", reportPath: report("w1") }),
      worker("w2", "a", "builder", null, {
        terminal: "done-with-report",
        reportPath: report("w2", { status: "completed", summary: "built" }),
      }),
    ];
    const first = await host.observe(ws);
    expect(first[0]).toEqual({ workerId: "w1", state: "running" });
    expect(first[1]).toMatchObject({ workerId: "w2", state: "settled", outcome: "completed" });
    clock += 2_499;
    expect((await host.observe([ws[0] as never]))[0]).toEqual({ workerId: "w1", state: "running" });
    clock += 1;
    expect((await host.observe([ws[0] as never]))[0]).toMatchObject({
      workerId: "w1",
      state: "settled",
      outcome: "failed",
      summary: "Ended without report.json: screen tail",
    });
  });

  test("a failed hc call leaves that worker running for the next step", async () => {
    const { client, host, report } = setup();
    client.add("ok", { state: "exited", status: null, exitCode: 0 });
    client.get = async (target: string) => {
      if (target === "flaky") throw new Error("hc get timed out");
      return client.terminals.get(target) ?? null;
    };
    client.ls = async () => {
      throw new Error("hc ls timed out");
    };
    const obs = await host.observe([
      worker("w1", "a", "builder", null, { terminal: "flaky", reportPath: report("w1") }),
      worker("w2", "a", "builder", null, { terminal: null, reportPath: report("w2") }),
      worker("w3", "a", "builder", null, {
        terminal: "ok",
        reportPath: report("w3", { status: "completed" }),
      }),
    ]);
    expect(obs).toEqual([
      { workerId: "w1", state: "running" },
      { workerId: "w2", state: "running" },
      expect.objectContaining({ workerId: "w3", state: "settled", outcome: "completed" }),
    ]);
  });

  test("a gone terminal settles failed without a report, and by its report with one", async () => {
    const { host, report } = setup();
    const [noReport, withReport] = await host.observe([
      worker("w1", "a", "builder", null, { terminal: "gone", reportPath: report("w1") }),
      worker("w2", "a", "builder", null, {
        terminal: "gone",
        reportPath: report("w2", { status: "completed", summary: "built" }),
      }),
    ]);
    expect(noReport).toMatchObject({ workerId: "w1", state: "settled", outcome: "failed" });
    expect(withReport).toMatchObject({
      workerId: "w2",
      state: "settled",
      outcome: "completed",
      summary: "built",
    });
  });

  test("a worker recorded without a terminal is found by its worker label, or settles failed", async () => {
    const { client, host, report } = setup();
    await host.start(request);
    client.add("other", { labels: { worker: "w9" } });
    const obs = await host.observe([
      worker("w1", "a", "reviewer", "p1", { terminal: null, reportPath: report("w1") }),
      worker("w2", "a", "builder", null, { terminal: null, reportPath: report("w2") }),
    ]);
    expect(obs[0]).toEqual({ workerId: "w1", state: "running", terminal: "t1" });
    expect(obs[1]).toMatchObject({ workerId: "w2", state: "settled", outcome: "failed", verdict: null });
  });

  test("a worker that settles at OSC error or blocked is killed before it settles; a failed kill leaves it running", async () => {
    const { client, host, report } = setup();
    client.add("err", { status: "error" });
    client.add("asks", { status: "blocked" });
    const ws = [
      worker("w1", "a", "builder", null, { terminal: "err", reportPath: report("w1") }),
      worker("w2", "a", "builder", null, { terminal: "asks", reportPath: report("w2") }),
    ];
    expect((await host.observe(ws)).map((o) => o.state)).toEqual(["settled", "settled"]);
    expect(client.killed).toEqual(["err", "asks"]);
    client.add("stuck", { status: "error" });
    client.kill = async () => {
      throw new Error("hc kill failed: timeout");
    };
    const stuck = worker("w3", "a", "builder", null, { terminal: "stuck", reportPath: report("w3") });
    expect(await host.observe([stuck])).toEqual([{ workerId: "w3", state: "running" }]);
  });

  test("a report.json with another worker's token settles failed as not this worker's", async () => {
    const { client, host, report } = setup();
    client.add("idle", { status: "idle" });
    const file = report("w1", { status: "completed", verdict: "pass" });
    fs.writeFileSync(file, JSON.stringify({ token: "f".repeat(64), status: "completed", verdict: "pass" }));
    const [obs] = await host.observe([
      worker("w1", "a", "reviewer", "p1", { terminal: "idle", reportPath: file }),
    ]);
    expect(obs).toEqual({
      workerId: "w1",
      state: "settled",
      outcome: "failed",
      verdict: null,
      summary: "report.json is not this worker's: its token is missing or wrong",
    });
  });

  test("observe throws an error that isn't an hc call failure instead of reading it as running", async () => {
    const { client, host, report } = setup();
    client.get = async () =>
      ({
        get state(): never {
          throw new TypeError("bug in the host");
        },
      }) as unknown as HerdrTerminalInfo;
    const w = worker("w1", "a", "builder", null, { terminal: "t", reportPath: report("w1") });
    await expect(host.observe([w])).rejects.toThrow("bug in the host");
  });

  test("stop kills that terminal only, and a gone or ended terminal stops quietly", async () => {
    const { client, host } = setup();
    client.add("live");
    client.add("bystander");
    client.add("ended", { state: "exited" });
    await host.stop("live");
    expect(client.killed).toEqual(["live"]);
    await host.stop("live");
    await host.stop("ended");
    await host.stop("gone");
    client.add("racing");
    client.exitBeforeKill = true;
    await host.stop("racing");
    expect(client.killed).toEqual(["live"]);
    expect(client.terminals.get("bystander")?.state).toBe("live");
  });

  test("stop throws when kill fails and the terminal is still live", async () => {
    const { client, host } = setup();
    client.add("stuck");
    client.kill = async () => {
      throw new Error("hc kill failed: timeout");
    };
    await expect(host.stop("stuck")).rejects.toThrow("timeout");
  });
});

describe("screen text a worker leaves behind", () => {
  test("screen text is cleaned before it becomes a summary: the token is redacted and at most 1200 characters stay", async () => {
    const { client, host, report } = setup();
    client.add("ended", { state: "exited", exitCode: 1 });
    const half = TEST_TOKEN.slice(0, 32);
    client.screen = [
      "x".repeat(5_000),
      `Write a compact JSON file with shape: {"token":"${TEST_TOKEN}","status":"completed"}`,
      `wrapped: ${TEST_TOKEN.slice(0, 40)}`,
      `${TEST_TOKEN.slice(40)} and bare ${TEST_TOKEN}`,
      'echo {"token": "not-hex-secret"}',
      "the end",
    ].join("\n");
    const [obs] = await host.observe([
      worker("w1", "a", "builder", null, { terminal: "ended", reportPath: report("w1") }),
    ]);
    expect(obs).toMatchObject({ state: "settled", outcome: "failed" });
    const summary = obs?.state === "settled" ? obs.summary : "";
    expect(summary).toStartWith("Ended without report.json: ");
    expect(summary).toEndWith("the end");
    expect(summary).toContain('"token":"[redacted]"');
    expect(summary.includes(TEST_TOKEN) || summary.includes(half)).toBe(false);
    expect(summary).not.toContain("not-hex-secret");
    expect(summary.length).toBeLessThanOrEqual("Ended without report.json: ".length + 1200);
  });

  const HEX_RUN = /[0-9a-fA-F]{6,}/;
  const ended = async (screen: string, token?: string) => {
    const { client, host, report } = setup();
    await host.start({ ...request, token });
    client.add("ended", { state: "exited", exitCode: 1 });
    client.screen = screen;
    const [obs] = await host.observe([
      worker("w1", "a", "builder", null, { terminal: "ended", reportPath: report("w1") }),
    ]);
    return obs?.state === "settled" ? obs.summary : "";
  };

  test("the worker's exact token is redacted from its screen even when a 20-column wrap splits it into short pieces or a bold ANSI code sits inside it", async () => {
    const line = `Write: {"token":"${TEST_TOKEN}","status":"completed"}`;
    const wrapped = (line.match(/.{1,20}/g) ?? []).join("\n");
    const bold = `bare ${TEST_TOKEN.slice(0, 20)}\x1b[1m${TEST_TOKEN.slice(20)}\x1b[0m done`;
    const summary = await ended(`${wrapped}\n${bold}\nthe end`, TEST_TOKEN);
    expect(summary).toEndWith("the end");
    expect(summary).not.toContain("\x1b");
    expect(summary.replace(/\s/g, "")).not.toContain(TEST_TOKEN);
    expect(summary).not.toMatch(HEX_RUN);
    expect(summary).toContain("bare [redacted] done");
  });

  test("without the exact token, ANSI is stripped before the hex rule, and a single-quoted 'token' value is redacted", async () => {
    const screen = [
      `bold ${TEST_TOKEN.slice(0, 20)}\x1b[1m${TEST_TOKEN.slice(20)}\x1b[0m`,
      "echo {'token': 'not-hex-secret'}",
      "the end",
    ].join("\n");
    const summary = await ended(screen);
    expect(summary).not.toMatch(HEX_RUN);
    expect(summary).toContain("bold [redacted]");
    expect(summary).toContain("'token':'[redacted]'");
    expect(summary).not.toContain("not-hex-secret");
  });

  test("an OSC escape is stripped whole, title text included, so a token split by OSC titles into short pieces is still redacted", async () => {
    const osc = "\x1b]0;pane title\x07";
    const screen = `seen ${TEST_TOKEN.slice(0, 20)}${osc}${TEST_TOKEN.slice(20, 40)}\x1b]2;t\x1b\\${TEST_TOKEN.slice(40)} done`;
    const summary = await ended(screen, TEST_TOKEN);
    expect(summary).toEndWith("seen [redacted] done");
    expect(summary).not.toContain("pane title");
  });

  test("a token wrapped with JSON-escaped \\u000a, \\u000d or \\f breaks (as text) is still redacted", async () => {
    const t = TEST_TOKEN;
    const screen = `seen ${t.slice(0, 20)}\\u000a${t.slice(20, 40)}\\u000D\\u000a${t.slice(40, 55)}\\f${t.slice(55)} done`;
    const summary = await ended(screen, TEST_TOKEN);
    expect(summary).toEndWith("seen [redacted] done");
    expect(summary).not.toContain(t.slice(0, 20));
  });

  test("a token right at the 1200-character edge is redacted before the screen is cut, so no piece of it stays", async () => {
    const screen = `${"x".repeat(3_000)}\n${TEST_TOKEN}${"y".repeat(1200 - 20)}`;
    const summary = await ended(screen);
    expect(summary).not.toMatch(HEX_RUN);
    expect(summary).toContain("[redacted]yyy");
  });

  test("report.json summary, output and blocked reason are redacted too: a worker that echoes its prompt there leaves no token", async () => {
    const { client, host, report } = setup();
    await host.start({ ...request, token: TEST_TOKEN });
    client.add("t-done", { state: "exited", exitCode: 0 });
    const wrapped = (TEST_TOKEN.match(/.{1,20}/g) ?? []).join("\n");
    const failedReport = report("w1", { status: "failed", summary: `echo ${wrapped} {'token': 'sekrit'}` });
    const outputOnly = report("w2", { status: "failed", output: `out ${TEST_TOKEN}` });
    const blocked = report("w3", { status: "blocked", blockedReason: `why "token": "${TEST_TOKEN}"` });
    const obs = await host.observe([
      worker("w1", "a", "builder", null, { terminal: "t-done", reportPath: failedReport }),
      worker("w2", "a", "builder", null, { terminal: "t-done", reportPath: outputOnly }),
      worker("w3", "a", "builder", null, { terminal: "t-done", reportPath: blocked }),
    ]);
    const summaries = obs.map((o) => (o.state === "settled" ? o.summary : ""));
    expect(summaries).toEqual([
      "echo [redacted] {'token':'[redacted]'}",
      "out [redacted]",
      expect.stringContaining('why \\"token\\": \\"[redacted]\\"'),
    ]);
    for (const s of summaries) expect(s).not.toMatch(HEX_RUN);
  });

  test("a blocked reason gets the exact-token rule too: a token wrapped into short pieces, with no token key, is redacted, also inside report.json's JSON when it has no output", async () => {
    const { client, host, report } = setup();
    for (const id of ["w4", "w5"])
      await host.start({ ...request, labels: { ...request.labels, worker: id }, token: TEST_TOKEN });
    client.add("asks", { status: "blocked" });
    client.add("t-done", { state: "exited", exitCode: 0 });
    const wrapped = (TEST_TOKEN.match(/.{1,20}/g) ?? []).join("\n  ");
    const asks = report("w4", { status: "blocked", blockedReason: `need ${wrapped} ok`, output: "out" });
    const noOutput = report("w5", { status: "blocked", blockedReason: `need ${wrapped} ok` });
    const obs = await host.observe([
      worker("w4", "a", "builder", null, { terminal: "asks", reportPath: asks }),
      worker("w5", "a", "builder", null, { terminal: "t-done", reportPath: noOutput }),
    ]);
    const [live, ended] = obs.map((o) => (o.state === "settled" ? o.summary : ""));
    expect(live).toBe("need [redacted] ok");
    expect(ended).toContain("need [redacted] ok");
    for (const s of [live, ended]) expect(s).not.toContain(TEST_TOKEN.slice(0, 20));
  });
});
