import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureDaemon } from "../src/captain/step/daemon.js";
import { PiFabricJudgeHost } from "../src/captain/step/judge.js";
import { judgeFor } from "../src/cli.js";

const answer = JSON.stringify({
  kind: "submission_settled",
  status: "done",
  text: '{"next":"retry"}',
  usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 },
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A fake `pi-fabric`: logs each call's argv to `calls`, answers `daemon start` with `daemon`. */
function fakePiFabric(daemon: string): { dir: string; file: string; calls: () => string[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-daemon-"));
  dirs.push(dir);
  const file = path.join(dir, "pi-fabric");
  const log = path.join(dir, "calls");
  fs.writeFileSync(
    file,
    `#!/bin/sh\necho "$1 $2 $3" >> '${log}'\nif [ "$1" = daemon ]; then\n${daemon}\nfi\nprintf '%s\\n' '${answer}'\n`,
    { mode: 0o755 },
  );
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
  return { dir, file, calls };
}

describe("Captain keeps the pi-fabric daemon up for judges", () => {
  test("each judge first runs pi-fabric daemon start --json, then pi-fabric -p", async () => {
    const pf = fakePiFabric(`echo '{"running": true, "pid": 1}'; exit 0`);
    const host = new PiFabricJudgeHost({ command: pf.file, ensureDaemon: true });
    for (const _ of [1, 2]) {
      const reply = await host.ask({ missionSlug: "m", sliceId: "a", cwd: pf.dir, prompt: "judge" });
      expect(reply).toMatchObject({ answer: "retry", error: null });
    }
    expect(pf.calls()).toEqual([
      "daemon start --json",
      "-p --mode json",
      "daemon start --json",
      "-p --mode json",
    ]);
  });

  test("a daemon that won't start makes the answer malformed, and no judge runs", async () => {
    const pf = fakePiFabric(`echo 'socket in use' >&2; exit 1`);
    const host = new PiFabricJudgeHost({ command: pf.file, ensureDaemon: true });
    const reply = await host.ask({ missionSlug: "m", sliceId: "a", cwd: pf.dir, prompt: "judge" });
    expect(reply.answer).toBe("malformed");
    expect(reply.error).toBe(`pi-fabric daemon did not start (${pf.file} daemon start): socket in use`);
    expect(pf.calls()).toEqual(["daemon start --json"]);
  });

  test("a daemon start that hangs is given up after its timeout", async () => {
    const pf = fakePiFabric("exec sleep 20");
    const started = performance.now();
    const down = await ensureDaemon(pf.file, pf.dir, 300);
    expect(down).toStartWith("pi-fabric daemon did not start");
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("a daemon start that doesn't say it runs is not trusted", async () => {
    expect(await ensureDaemon(fakePiFabric(`echo '{"running": false}'; exit 0`).file, os.tmpdir())).toContain(
      "did not say it runs",
    );
  });

  test("the service's judge ensures the daemon; a judge without the option does not", () => {
    expect((judgeFor({}) as PiFabricJudgeHost).ensuresDaemon).toBe(true);
    expect(new PiFabricJudgeHost().ensuresDaemon).toBe(false);
  });
});
