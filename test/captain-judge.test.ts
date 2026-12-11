import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  JUDGE_ASK,
  PiFabricJudgeHost,
  parseJudgeAnswer,
  parsePiJsonOutput,
} from "../src/captain/step/judge.js";

const assistant = (text: string, totalTokens: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }], usage: { totalTokens }, ...extra },
  });

describe("judge answers", () => {
  test("a judge answer is retry, split with 2-6 titled parts, or escalate; anything else is malformed", () => {
    expect(parseJudgeAnswer('Thinking.\n{"next":"retry","reason":"flaky"}')).toMatchObject({
      answer: "retry",
      reason: "flaky",
    });
    expect(parseJudgeAnswer('```json\n{"next":"escalate"}\n```')).toMatchObject({ answer: "escalate" });
    const split = '{"next":"split","parts":[{"title":"One","scopeGlobs":["a/**"]},{"title":"Two"}]}';
    expect(parseJudgeAnswer(split)).toMatchObject({
      answer: "split",
      parts: [
        { title: "One", description: "", scopeGlobs: ["a/**"] },
        { title: "Two", description: "", scopeGlobs: [] },
      ],
    });
    for (const bad of [
      "I can't help with that.",
      '{"next":"ship-it"}',
      '{"next":"split","parts":[{"title":"Only"}]}',
      '{"next":"split","parts":[{"title":""},{"title":"B"}]}',
      '{"next":"split","parts":[{"title":"A","scopeGlobs":[1]},{"title":"B"}]}',
    ]) {
      expect(parseJudgeAnswer(bad).answer).toBe("malformed");
    }
  });

  test("reading an answer stops: text that starts with { or has no } and a long run of braces return at once", () => {
    expect(parseJudgeAnswer('{"next":"ship-it"}').answer).toBe("malformed");
    expect(parseJudgeAnswer("{").answer).toBe("malformed");
    expect(parseJudgeAnswer("{".repeat(200_000)).answer).toBe("malformed");
    expect(parseJudgeAnswer(`${"{".repeat(200_000)}{"next":"retry"}`).answer).toBe("retry");
    expect(parseJudgeAnswer(`${"x}".repeat(200_000)}{"next":"escalate"}`).answer).toBe("escalate");
  });

  test("reading an answer looks only at the tail: many unclosed fences and megabytes of text return at once", () => {
    const started = performance.now();
    expect(parseJudgeAnswer("```".repeat(300_000)).answer).toBe("malformed");
    expect(parseJudgeAnswer(`${"```json\n".repeat(300_000)}{"next":"retry"}`).answer).toBe("retry");
    expect(parseJudgeAnswer(`${"a".repeat(8 * 1024 * 1024)}\n{"next":"escalate"}`).answer).toBe("escalate");
    // A fenced answer more than 64 KiB before the end is not read: the answer ends the text.
    expect(parseJudgeAnswer(`\`\`\`json\n{"next":"retry"}\n\`\`\`${"a".repeat(70 * 1024)}`).answer).toBe(
      "malformed",
    );
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test("pi-fabric json output: the last assistant message is the answer, tokens add up, an error stop has no answer", () => {
    const out = [
      "not json",
      assistant("looking", 100),
      JSON.stringify({ type: "agent_end" }),
      assistant('{"next":"retry"}', 50),
    ].join("\n");
    expect(parsePiJsonOutput(out)).toEqual({ text: '{"next":"retry"}', tokens: 150, error: null });
    expect(parsePiJsonOutput(assistant("", 5, { stopReason: "error", errorMessage: "refused" }))).toEqual({
      text: null,
      tokens: 5,
      error: "The judge stopped: refused",
    });
    expect(parsePiJsonOutput("")).toMatchObject({ text: null, error: "The judge gave no answer" });
  });

  test("the pi-fabric judge runs headless, read-only and sessionless, and a failed run is malformed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-judge-"));
    const argvFile = path.join(dir, "argv");
    const script = path.join(dir, "pi-fabric");
    const line = assistant('{"next":"split","parts":[{"title":"A"},{"title":"B"}]}', 42);
    fs.writeFileSync(
      script,
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\nprintf '%s\\n' '${line}'\n[ -z "$JUDGE_FAIL" ]\n`,
      { mode: 0o755 },
    );
    const host = new PiFabricJudgeHost({ command: script, model: "p/m", maxTurns: 3 });
    const reply = await host.ask({ missionSlug: "m", sliceId: "a", cwd: dir, prompt: "judge this" });
    expect(reply).toMatchObject({ answer: "split", tokens: 42, error: null });
    const argv = fs.readFileSync(argvFile, "utf8").trim().split("\n");
    expect(argv.slice(-2)).toEqual([expect.stringMatching(/^@.*prompt\.md$/), JUDGE_ASK]);
    expect(argv.slice(0, -2)).toEqual([
      "-p",
      "--mode",
      "json",
      "--no-session",
      "--read-only",
      "--max-turns",
      "3",
      "--cwd",
      dir,
      "--model",
      "p/m",
    ]);
    process.env.JUDGE_FAIL = "1";
    try {
      const failed = await host.ask({ missionSlug: "m", sliceId: "a", cwd: dir, prompt: "judge this" });
      expect(failed).toMatchObject({ answer: "malformed", tokens: 42 });
      expect(failed.error).toContain("exited 1");
    } finally {
      delete process.env.JUDGE_FAIL;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
