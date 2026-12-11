import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_PROMPT_TEXT, resolveFailure } from "../src/captain/step/failure.js";
import { JUDGE_ASK, PiFabricJudgeHost, parseJudgeAnswer } from "../src/captain/step/judge.js";
import { FakeJudge, withRepo } from "./step-fixtures.js";

/** pi-fabric's real `-p --mode json` answer line. */
const answer = JSON.stringify({
  kind: "submission_settled",
  conversationId: "ephemeral-0",
  submissionId: 1,
  status: "done",
  text: '{"next":"retry"}',
  usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function script(body: (dir: string) => string): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-judge-host-"));
  dirs.push(dir);
  const file = path.join(dir, "pi-fabric");
  fs.writeFileSync(file, `#!/bin/sh\n${body(dir)}\n`, { mode: 0o755 });
  return { dir, file };
}

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    return fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.startsWith("Z") ?? false;
  } catch {
    return true;
  }
}

describe("the pi-fabric judge process", () => {
  test("a judge that ignores SIGTERM is killed with its process group after the grace, and the answer never waits past timeout plus grace", async () => {
    const { dir, file } = script(
      (dir) => `trap '' TERM\nsleep 30 &\necho "$$ $!" > '${dir}/pids'\nwait\nwait`,
    );
    const host = new PiFabricJudgeHost({ command: file, timeoutMs: 300, killGraceMs: 400 });
    const started = performance.now();
    const reply = await host.ask({ missionSlug: "m", sliceId: "a", cwd: dir, prompt: "judge" });
    const took = performance.now() - started;
    expect(reply).toMatchObject({ answer: "malformed" });
    expect(reply.error).toContain("timed out after 300 ms");
    expect(took).toBeGreaterThanOrEqual(650);
    expect(took).toBeLessThan(300 + 400 + 1_000);
    const pids = fs.readFileSync(path.join(dir, "pids"), "utf8").trim().split(" ").map(Number);
    expect(pids.length).toBe(2);
    const deadline = Date.now() + 2_000;
    while (!pids.every(gone) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(pids.every(gone)).toBe(true);
  });

  test("a timed-out judge whose leader dies on SIGTERM before the grace still has its group SIGKILLed: a grandchild that ignores SIGTERM is gone after timeout plus grace", async () => {
    const { dir, file } = script(
      (dir) => `(trap '' TERM; exec sleep 20) >/dev/null &\necho "$$ $!" > '${dir}/pids'\nexec sleep 20`,
    );
    const host = new PiFabricJudgeHost({ command: file, timeoutMs: 300, killGraceMs: 400 });
    const started = performance.now();
    const reply = await host.ask({ missionSlug: "m", sliceId: "a", cwd: dir, prompt: "judge" });
    expect(reply.error).toContain("timed out after 300 ms");
    const pids = fs.readFileSync(path.join(dir, "pids"), "utf8").trim().split(" ").map(Number);
    expect(pids.length).toBe(2);
    await sleep(300 + 400 + 600 - (performance.now() - started));
    expect(pids.filter((pid) => !gone(pid))).toEqual([]);
  });

  test("a judge that answers and exits leaves nothing in its group: a child that ignores SIGTERM is SIGKILLed after the grace, and the answer does not wait for it", async () => {
    const { dir, file } = script(
      (dir) =>
        `(trap '' TERM; exec sleep 20) >/dev/null &\necho "$!" > '${dir}/pids'\nprintf '%s\\n' '${answer}'`,
    );
    const host = new PiFabricJudgeHost({ command: file, killGraceMs: 400 });
    const started = performance.now();
    const reply = await host.ask({ missionSlug: "m", sliceId: "a", cwd: dir, prompt: "judge" });
    expect(reply).toMatchObject({ answer: "retry", error: null });
    expect(performance.now() - started).toBeLessThan(400);
    const pid = Number(fs.readFileSync(path.join(dir, "pids"), "utf8").trim());
    expect(gone(pid)).toBe(false);
    await sleep(400 + 600);
    expect(gone(pid)).toBe(true);
  });

  test("a timed-out pi-fabric judge has its daemon run aborted by the conversation id from its session line, and the aborted run's tokens are kept", async () => {
    const aborted = JSON.stringify({
      kind: "submission_settled",
      conversationId: "ephemeral-0123456789abcdef0123456789abcdef",
      submissionId: 1,
      status: "aborted",
      usage: { input: 9, output: 4, cacheRead: 0, cacheWrite: 0, cost: 0 },
    });
    const session = JSON.stringify({
      type: "session",
      conversation: { id: "ephemeral-0123456789abcdef0123456789abcdef" },
    });
    // Like the real client, the fake runs until the daemon run settles; only `daemon abort` settles it.
    const { dir, file } = script(
      (dir) =>
        `if [ "$1" = daemon ]; then printf '%s\\n' "$@" > '${dir}/abort.tmp'; mv '${dir}/abort.tmp' '${dir}/abort'; exit 0; fi\nprintf '%s\\n' '${session}'\nwhile [ ! -f '${dir}/abort' ]; do sleep 0.05; done\nprintf '%s\\n' '${aborted}'\nexit 1`,
    );
    const host = new PiFabricJudgeHost({ command: file, timeoutMs: 300, killGraceMs: 2_000 });
    const started = performance.now();
    const reply = await host.ask({ missionSlug: "m", sliceId: "a", cwd: dir, prompt: "judge" });
    expect(fs.readFileSync(path.join(dir, "abort"), "utf8").trim().split("\n")).toEqual([
      "daemon",
      "abort",
      "ephemeral-0123456789abcdef0123456789abcdef",
      "--json",
    ]);
    expect(reply).toMatchObject({ answer: "malformed", tokens: 13 });
    expect(reply.error).toContain("timed out after 300 ms");
    // It ends when the aborted run settles, well before the grace.
    expect(performance.now() - started).toBeLessThan(300 + 1_500);
  });

  test("a 1 MiB judge prompt goes by file: argv stays small and the judge reads all of it", async () => {
    const { dir, file } = script(
      (dir) =>
        `printf '%s\\n' "$@" > '${dir}/argv'\nfor a in "$@"; do case "$a" in @*) cp "\${a#@}" '${dir}/prompt';; esac; done\nprintf '%s\\n' '${answer}'`,
    );
    const prompt = `You judge ${"y".repeat(1024 * 1024)}`;
    const host = new PiFabricJudgeHost({ command: file });
    const reply = await host.ask({ missionSlug: "m", sliceId: "a", cwd: dir, prompt });
    expect(reply).toMatchObject({ answer: "retry", tokens: 3, error: null });
    expect(fs.readFileSync(path.join(dir, "argv")).length).toBeLessThan(4 * 1024);
    const argv = fs.readFileSync(path.join(dir, "argv"), "utf8").trim().split("\n");
    expect(argv.at(-1)).toBe(JUDGE_ASK);
    expect(argv.at(-2)).toMatch(/^@.*prompt\.md$/);
    expect(fs.readFileSync(path.join(dir, "prompt"), "utf8")).toBe(prompt);
    expect(fs.existsSync((argv.at(-2) as string).slice(1))).toBe(false);
  });

  test("the prompt file is 0600 in a 0700 dir, and the dir is gone after the run, even when the run throws", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-judge-host-tmp-"));
    dirs.push(tmp);
    const { dir, file } = script(
      (dir) =>
        `for a in "$@"; do case "$a" in @*) stat -c '%a' "\${a#@}" "$(dirname "\${a#@}")" > '${dir}/modes';; esac; done\nprintf '%s\\n' '${answer}'`,
    );
    const host = new PiFabricJudgeHost({ command: file });
    const before = process.env.TMPDIR;
    process.env.TMPDIR = tmp;
    try {
      const reply = await host.ask({ missionSlug: "m", sliceId: "a", cwd: dir, prompt: "judge" });
      expect(reply).toMatchObject({ answer: "retry", error: null });
      expect(fs.readFileSync(path.join(dir, "modes"), "utf8").trim().split("\n")).toEqual(["600", "700"]);
      expect(fs.readdirSync(tmp)).toEqual([]);
      // A cwd with a NUL byte makes spawn throw mid-run, after the prompt file is written.
      await expect(
        host.ask({ missionSlug: "m", sliceId: "a", cwd: `${dir}\0x`, prompt: "judge" }),
      ).rejects.toThrow();
      expect(fs.readdirSync(tmp)).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
    }
  });

  test("a judge that prints more than the output cap is stopped as too much output, not as timed out", async () => {
    const { dir, file } = script(() => "head -c 5000 /dev/zero | tr '\\0' x");
    const host = new PiFabricJudgeHost({ command: file, maxOutputBytes: 1000, killGraceMs: 200 });
    const reply = await host.ask({ missionSlug: "m", sliceId: "a", cwd: dir, prompt: "judge" });
    expect(reply.answer).toBe("malformed");
    expect(reply.error).toContain("gave too much output (over 1000 bytes)");
    expect(reply.error).not.toContain("timed out");
  });

  test("a fence that never closes over 60 KB of whitespace reads at once", () => {
    const started = performance.now();
    expect(parseJudgeAnswer(`\`\`\`json${" ".repeat(60_000)}`).answer).toBe("malformed");
    expect(performance.now() - started).toBeLessThan(200);
  });

  test(
    "a 1 MiB failure summary is cut in the judge prompt, keeping its end",
    withRepo(async (_repo, store) => {
      const mission = store.initMission({ slug: "m", goal: "Big summary" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.claimSlice("m", "a");
      const judge = new FakeJudge([{ answer: "escalate" }]);
      const reason = `${"z".repeat(1024 * 1024)} the last words`;
      const ctx = { store, mission, judge, now: () => 5, newId: () => "j" };
      await resolveFailure(ctx, { kind: "fail", sliceId: "a", cause: { kind: "work" }, reason });
      const prompt = judge.asked[0]?.prompt ?? "";
      expect(prompt.length).toBeLessThan(MAX_PROMPT_TEXT + 4 * 1024);
      expect(prompt).toContain("characters cut]");
      expect(prompt).toContain("the last words");
    }),
  );
});
