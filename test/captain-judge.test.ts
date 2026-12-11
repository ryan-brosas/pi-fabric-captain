import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  JUDGE_ASK,
  PiFabricJudgeHost,
  parseJudgeAnswer,
  parsePiJsonOutput,
  sessionId,
} from "../src/captain/step/judge.js";

/** pi-fabric's real `-p --mode json` shape: view lines, then one `submission_settled` with the answer. */
const settled = (text: string, input: number, output: number, extra: Record<string, unknown> = {}) =>
  [
    JSON.stringify({ type: "session", conversation: { id: "ephemeral-0" } }),
    JSON.stringify({ kind: "view_delta", ops: [["s", ["docs", "pi.live", "generation"], { attempt: 1 }]] }),
    JSON.stringify({
      kind: "submission_settled",
      conversationId: "ephemeral-0",
      submissionId: 1,
      status: "done",
      text,
      usage: { input, output, cacheRead: 0, cacheWrite: 0, cost: 0 },
      ...extra,
    }),
  ].join("\n");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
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

  test("pi-fabric json output: the last submission_settled is the answer with its total tokens; a status other than done is an error", () => {
    const out = ["not json", settled("looking", 100, 7), settled('{"next":"retry"}', 50, 3)].join("\n");
    expect(parsePiJsonOutput(out)).toEqual({ text: '{"next":"retry"}', tokens: 53, error: null });
    expect(parsePiJsonOutput(settled("", 5, 1, { status: "error", error: "refused" }))).toEqual({
      text: null,
      tokens: 6,
      error: "The judge stopped (error: refused)",
    });
    expect(parsePiJsonOutput(settled("half", 5, 1, { status: "aborted" }))).toEqual({
      text: null,
      tokens: 6,
      error: "The judge stopped (aborted)",
    });
    expect(parsePiJsonOutput(settled("", 1, 1, { status: undefined })).error).toBe(
      "The judge stopped (no status)",
    );
    // An assistant message_end line is not pi-fabric's answer; only submission_settled is.
    const messageEnd = JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: '{"next":"retry"}' }] },
    });
    expect(parsePiJsonOutput(messageEnd)).toEqual({
      text: null,
      tokens: 0,
      error: "The judge gave no answer",
    });
    expect(parsePiJsonOutput("")).toMatchObject({ text: null, error: "The judge gave no answer" });
  });

  test("only a line whose own kind is submission_settled is an answer: one nested inside a view line is not", () => {
    const nested = JSON.stringify({
      kind: "view_delta",
      ops: [{ kind: "submission_settled", status: "done", text: '{"next":"retry"}', usage: { input: 9 } }],
    });
    expect(parsePiJsonOutput(nested)).toEqual({ text: null, tokens: 0, error: "The judge gave no answer" });
    const real = settled('{"next":"escalate"}', 2, 1);
    expect(parsePiJsonOutput([real, nested].join("\n"))).toEqual({
      text: '{"next":"escalate"}',
      tokens: 3,
      error: null,
    });
  });

  test("judge tokens are what Fabric's ledger charges: always input + output + cacheRead + cacheWrite, whatever totalTokens says", () => {
    const line = (usage: Record<string, unknown>) =>
      JSON.stringify({ kind: "submission_settled", status: "done", text: "x", usage });
    expect(
      parsePiJsonOutput(line({ input: 5, output: 100, cacheRead: 90_000, cacheWrite: 4_000 })).tokens,
    ).toBe(94_105);
    expect(
      parsePiJsonOutput(
        line({ input: 5, output: 100, cacheRead: 90_000, cacheWrite: 4_000, totalTokens: 94_105 }),
      ).tokens,
    ).toBe(94_105);
    expect(parsePiJsonOutput(line({ input: 5, output: 1, cacheRead: 7, totalTokens: 20 })).tokens).toBe(13);
    expect(parsePiJsonOutput(line({ input: 500, output: 20, totalTokens: 0 })).tokens).toBe(520);
    expect(
      parsePiJsonOutput(line({ input: 500, output: 20, cacheRead: 9_000, cacheWrite: 7, totalTokens: 520 }))
        .tokens,
    ).toBe(9_527);
  });

  test("only the client's own ephemeral-<32 hex> id is taken from the session line; all, --all or any other id is not", () => {
    const first = (id: unknown) => `${JSON.stringify({ type: "session", conversation: { id } })}\n{}`;
    const valid = `ephemeral-${"0123456789abcdef".repeat(2)}`;
    expect(sessionId(first(valid))).toBe(valid);
    for (const id of [
      "all",
      "--all",
      "",
      "-h",
      "work-session",
      "ephemeral-7",
      `${valid}0`,
      valid.toUpperCase(),
      7,
    ])
      expect(sessionId(first(id))).toBeNull();
  });

  test("a recorded live pi-fabric -p --mode json run parses to its answer and a token count above 0", () => {
    const live = fs.readFileSync(
      path.join(import.meta.dir, "fixtures", "pi-fabric-judge-live.jsonl"),
      "utf8",
    );
    const out = parsePiJsonOutput(live);
    expect(out).toEqual({ text: "quizzlewhomp", tokens: 3565 + 23, error: null });
    expect(out.tokens).toBeGreaterThan(0);
  });

  test("the pi-fabric judge runs headless, read-only and sessionless, and a failed run is malformed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-judge-"));
    dirs.push(dir);
    const argvFile = path.join(dir, "argv");
    const script = path.join(dir, "pi-fabric");
    const line = settled('{"next":"split","parts":[{"title":"A"},{"title":"B"}]}', 40, 2);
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
    }
  });
});
