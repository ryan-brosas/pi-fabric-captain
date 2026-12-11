import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FabricHostedReporter, FabricHostedRunContext } from "pi-fabric/runners";
import { getAgentRunner } from "pi-fabric/runners";
import { createHerdrHostedRunner } from "../src/herdr/runner-factory.js";
import { buildHerdrTaskPrompt, readHerdrReport } from "../src/herdr/settlement.js";
import { SPAWN_FENCE_FILE } from "../src/herdr/spawn-fence.js";
import type { HerdrClient, HerdrEvent, HerdrRunOptions, HerdrTerminalInfo } from "../src/herdr/types.js";
import { registerHerdrTemplateRunners } from "../src/herdr-runners.js";

class FakeHerdrClient implements HerdrClient {
  terminals = new Map<string, HerdrTerminalInfo>();
  runCalls: HerdrRunOptions[] = [];
  sentMessages: Array<{ target: string; text: string; ifStatus?: string }> = [];
  listeners: Array<(e: HerdrEvent) => void> = [];
  screenText = "all checks green";

  async run(options: HerdrRunOptions) {
    this.runCalls.push(options);
    const addr =
      options.machine && options.name ? `${options.machine}/${options.name}` : (options.name ?? "t1");
    const info: HerdrTerminalInfo = {
      address: addr,
      id: addr,
      name: options.name,
      state: "live",
      status: "working",
      labels: options.labels ?? {},
      cwd: options.cwd,
      firstMessageSent: true,
    };
    this.terminals.set(addr, info);
    return { address: addr, id: addr, name: options.name, firstMessageSent: true };
  }

  async get(target: string) {
    return this.terminals.get(target) ?? null;
  }

  async ls(options?: { all?: boolean; labels?: Record<string, string> }) {
    const all = Array.from(this.terminals.values());
    if (!options?.labels) return all;
    return all.filter((t) => Object.entries(options.labels ?? {}).every(([k, v]) => t.labels[k] === v));
  }

  async read() {
    return this.screenText;
  }

  async send(target: string, text: string, options?: { ifStatus?: "idle" | "working" }) {
    this.sentMessages.push({ target, text, ifStatus: options?.ifStatus });
  }

  async interrupt() {}
  async keys() {}

  async kill(target: string) {
    const cur = this.terminals.get(target);
    if (cur) this.terminals.set(target, { ...cur, state: "exited", exitCode: 143 });
  }

  async rm(target: string) {
    this.terminals.delete(target);
  }

  async label(target: string, labels: Record<string, string>) {
    const cur = this.terminals.get(target);
    if (cur) this.terminals.set(target, { ...cur, labels: { ...cur.labels, ...labels } });
  }

  async templates() {
    return [];
  }

  async machines() {
    return [];
  }

  subscribeEvents(options: { onEvent: (event: HerdrEvent) => void }) {
    this.listeners.push(options.onEvent);
    return () => {
      this.listeners = this.listeners.filter((fn) => fn !== options.onEvent);
    };
  }

  emit(event: HerdrEvent) {
    for (const fn of [...this.listeners]) fn(event);
  }
}

function makeRunContext(cwd: string, runDirectory: string, id = "run-123456"): FabricHostedRunContext {
  return {
    id,
    idempotencyKey: id,
    name: "test-worker",
    task: "Implement feature",
    cwd,
    runDirectory,
    residency: "durable",
    deadlineAt: Date.now() + 30_000,
    depth: 1,
    lineage: { rootSessionId: "s0", parentSessionId: "s0", chain: ["s0"] },
    tools: [],
  };
}

describe("herdr.* FabricHostedRunner", () => {
  test("refuses to start a worker at or below a spawn fence, through symlinks too", () => {
    const runner = createHerdrHostedRunner(
      {
        name: "builder",
        runnerId: "herdr.builder",
        filePath: "/tmp/builder.md",
        command: "pi",
        description: "Builder",
        ready: "status",
        body: "Work cleanly",
        readOnly: false,
      },
      { client: new FakeHerdrClient() },
    );
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-fence-"));
    try {
      const fenced = path.join(root, "repo", ".pi", "captains");
      const worktree = path.join(fenced, "m1", "worktrees", "s1");
      fs.mkdirSync(worktree, { recursive: true });
      fs.writeFileSync(path.join(fenced, SPAWN_FENCE_FILE), "only the Captain service starts workers here\n");
      const alias = path.join(root, "alias");
      fs.symlinkSync(worktree, alias);
      const unfenced = path.join(root, "other", ".pi", "captains", "m1", "worktrees", "s1");
      fs.mkdirSync(unfenced, { recursive: true });
      const prepare = (cwd: string, id: string) => () =>
        runner.prepare(makeRunContext(cwd, path.join(root, id)));

      expect(prepare(worktree, "run-a")).toThrow("only the Captain service starts workers here");
      expect(prepare(path.join(worktree, "not-yet"), "run-b")).toThrow("only the Captain service");
      expect(prepare(alias, "run-c")).toThrow("only the Captain service");
      expect(prepare(path.join(alias, "not-yet"), "run-d")).toThrow("only the Captain service");
      expect(prepare(unfenced, "run-e")).not.toThrow();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("settles on dual-condition receipt + OSC idle, handles blocked -> question, and prevents duplicate spawn on idempotencyKey", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-runner-"));
    const client = new FakeHerdrClient();
    try {
      const runner = createHerdrHostedRunner(
        {
          name: "builder",
          runnerId: "herdr.builder",
          filePath: "/tmp/builder.md",
          command: "pi --thinking medium",
          description: "Builder",
          ready: "status",
          body: "Work cleanly",
          readOnly: false,
        },
        { client, pollFallbackMs: 25, idleGraceMs: 50 },
      );

      const ctx = makeRunContext(dir, path.join(dir, "run1"), "run-abc123");
      const locator = runner.prepare(ctx) as { terminalName: string; reportPath: string };
      expect(locator.terminalName).toContain("cap-builder");

      let finished: { status: string; output: string } | null = null;
      const questions: string[] = [];
      const reporter: FabricHostedReporter = {
        progress: () => {},
        usage: () => {},
        transcript: () => {},
        question: async (q) => {
          questions.push(q.title);
          const cur = client.terminals.get(locator.terminalName);
          if (cur) client.terminals.set(locator.terminalName, { ...cur, status: "working" });
          return { cancelled: false, value: "yes proceed" };
        },
        finish: (res) => {
          finished = res;
        },
        fail: (err) => {
          throw new Error(`Unexpected fail: ${err.error}`);
        },
      };

      const startPromise = runner.start(locator, ctx, reporter);
      await new Promise((r) => setTimeout(r, 40));

      // Trigger blocked -> question -> sends human reply
      const live = client.terminals.get(locator.terminalName);
      if (!live) throw new Error("Expected live terminal");
      client.terminals.set(locator.terminalName, { ...live, status: "blocked" });
      client.emit({ type: "status", status: "blocked", raw: {} });
      await new Promise((r) => setTimeout(r, 60));
      expect(questions.length).toBe(1);
      expect(client.sentMessages.some((m) => m.text === "yes proceed")).toBe(true);

      // Write report.json AND transition OSC status to idle -> dual-condition settle!
      fs.writeFileSync(
        locator.reportPath,
        JSON.stringify({ status: "completed", summary: "Built cleanly", output: "Done!" }),
      );
      client.terminals.set(locator.terminalName, { ...live, status: "idle" });
      client.emit({ type: "status", status: "idle", raw: {} });

      await startPromise;
      expect(finished).toEqual({
        status: "completed",
        output: "Done!",
        structured: {
          status: "completed",
          summary: "Built cleanly",
          output: "Done!",
          files: undefined,
          checks: undefined,
          blockedReason: undefined,
        },
      });
      expect(client.runCalls.length).toBe(1);

      // Idempotent second start attaches instead of launching a second terminal
      await runner.start(locator, ctx, reporter);
      expect(client.runCalls.length).toBe(1);

      // Stop kills and removes cleanly
      const stopRes = await runner.stop(locator, "requested");
      expect(stopRes).toEqual({ confirmed: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces readOnly writePolicy on reviewer templates when git worktree is modified", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-ro-"));
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
    fs.writeFileSync(path.join(repo, "a.txt"), "clean\n");
    execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

    const client = new FakeHerdrClient();
    try {
      const runner = createHerdrHostedRunner(
        {
          name: "reviewer",
          runnerId: "herdr.reviewer",
          filePath: "/tmp/reviewer.md",
          command: "pi",
          description: "Read-only reviewer",
          ready: "status",
          body: "STRICT READ-ONLY",
          readOnly: true,
        },
        { client, pollFallbackMs: 25 },
      );

      const ctx = makeRunContext(repo, path.join(repo, ".run-ro"), "run-ro-1");
      const locator = runner.prepare(ctx) as { terminalName: string; reportPath: string };
      let finished: { status: string; output: string } | null = null;
      const reporter: FabricHostedReporter = {
        progress: () => {},
        usage: () => {},
        transcript: () => {},
        question: async () => ({ cancelled: true }),
        finish: (r) => {
          finished = r;
        },
        fail: () => {},
      };

      const p = runner.start(locator, ctx, reporter);
      await new Promise((r) => setTimeout(r, 35));
      // Simulate naughty reviewer mutating a tracked file
      fs.writeFileSync(path.join(repo, "a.txt"), "mutated!\n");
      fs.writeFileSync(locator.reportPath, JSON.stringify({ status: "completed", output: "PASS" }));
      const live = client.terminals.get(locator.terminalName);
      if (!live) throw new Error("Expected live terminal");
      client.terminals.set(locator.terminalName, { ...live, status: "idle" });
      client.emit({ type: "status", status: "idle", raw: {} });
      await p;

      expect(finished?.status).toBe("failed");
      expect(finished?.output).toContain("Read-only writePolicy violation");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("registerHerdrTemplateRunners registers into pi-fabric runner registry", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-reg-"));
    try {
      fs.writeFileSync(
        path.join(dir, "scratch-law-guard.md"),
        "---\ndescription: Scratch law guard\ncommand: pi\n---\nSTRICT READ-ONLY",
      );
      const reg = registerHerdrTemplateRunners({ templatesDir: dir, client: new FakeHerdrClient() });
      expect(reg.runnerIds).toEqual(["herdr.scratch-law-guard"]);
      const fetched = getAgentRunner("herdr.scratch-law-guard");
      expect(fetched?.kind).toBe("hosted");
      reg.unregister();
      expect(getAgentRunner("herdr.scratch-law-guard")).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("herdr report verdict", () => {
  test("readHerdrReport keeps only an exact pass or fail verdict", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-verdict-"));
    try {
      const read = (body: unknown) => {
        const file = path.join(dir, "report.json");
        fs.writeFileSync(file, JSON.stringify(body));
        return readHerdrReport(file);
      };
      expect(read({ status: "completed", verdict: "pass" })?.verdict).toBe("pass");
      expect(read({ status: "completed", verdict: "fail" })?.verdict).toBe("fail");
      for (const verdict of ["PASS", "ok", true, 1, null]) {
        expect(read({ status: "completed", verdict })?.verdict).toBeUndefined();
      }
      expect(read({ status: "completed" })?.verdict).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readHerdrReport settles a report.json over 1 MiB or a directory as failed without reading it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-big-"));
    try {
      const file = path.join(dir, "report.json");
      fs.writeFileSync(file, `{"status":"completed","summary":"${"x".repeat(1024 * 1024)}"}`);
      expect(readHerdrReport(file)).toMatchObject({ status: "failed" });
      fs.rmSync(file);
      fs.mkdirSync(file);
      expect(readHerdrReport(file)).toMatchObject({ status: "failed" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the reviewer prompt asks for the verdict; the builder prompt does not", () => {
    const review = buildHerdrTaskPrompt("Review it", "/tmp/r.json", { readOnly: true, review: true });
    expect(review).toContain('"verdict":"pass"|"fail"');
    expect(review).toContain("A receipt without a verdict counts as a fail.");
    expect(review).toContain("Read-only enforcement is active");
    expect(buildHerdrTaskPrompt("Build it", "/tmp/b.json")).not.toContain("verdict");
  });
});
