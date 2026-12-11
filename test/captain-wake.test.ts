import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { runMission } from "../src/captain/step/drive.js";
import { HcEventWake, type Wake, type WakeReason, wakesStep } from "../src/captain/step/wake.js";
import { main } from "./cli-harness.js";
import { FakeHost, fast, withRepo } from "./step-fixtures.js";

const ev = (type: string, data: Record<string, unknown> = {}) =>
  JSON.stringify({ jsonrpc: "2.0", method: "event", params: { type, terminal: "t1", seq: 1, data } });
const SNAPSHOT = JSON.stringify({ channel: null, seq: 0, terminals: [{ address: "t1", state: "finished" }] });

const dirs: string[] = [];
const wakes: HcEventWake[] = [];
afterEach(() => {
  for (const w of wakes.splice(0)) w.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A fake `hc`: logs argv, then runs `body` (printing event lines). */
function fakeHc(body: string): { file: string; calls: () => string[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-wake-"));
  dirs.push(dir);
  const file = path.join(dir, "hc");
  const log = path.join(dir, "calls");
  fs.writeFileSync(file, `#!/bin/sh\necho "$*" >> '${log}'\n${body}\n`, { mode: 0o755 });
  return { file, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []) };
}

const say = (line: string) => `printf '%s\\n' '${line}'`;

function wake(file: string): HcEventWake {
  const w = new HcEventWake({ labels: { mission: "m" }, hcBin: file, minGapMs: 0 });
  wakes.push(w);
  return w;
}

describe("the step wakes when a worker finishes (hc events), with the timer as backup", () => {
  test("facts that can settle a worker wake the step; the snapshot, heartbeats and other facts don't", () => {
    for (const type of ["finished", "lost", "restarted", "removed", "turn"])
      expect(wakesStep(ev(type))).toBe(true);
    expect(wakesStep(ev("status", { status: { state: "done" } }))).toBe(true);
    expect(wakesStep(ev("status", { state: "blocked" }))).toBe(true);
    expect(wakesStep(ev("status", { status: { state: "working" } }))).toBe(false);
    for (const type of ["created", "foreground", "title", "labels", "size", "keep", "heartbeat"])
      expect(wakesStep(ev(type))).toBe(false);
    expect(wakesStep(SNAPSHOT)).toBe(false);
    expect(wakesStep("not json")).toBe(false);
    expect(wakesStep(JSON.stringify({ method: "heartbeat" }))).toBe(false);
  });

  test("a finished worker wakes the wait long before the backup timer, through hc events on the mission label", async () => {
    const hc = fakeHc(
      `${say(SNAPSHOT)}\nsleep 0.3\n${say(ev("title"))}\n${say(ev("finished"))}\nexec sleep 30`,
    );
    const w = wake(hc.file);
    const started = performance.now();
    expect(await w.next(20_000)).toBe("woken");
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(hc.calls()).toEqual(["events --json --label mission=m"]);
  });

  test("with no settling fact the timer ends the wait", async () => {
    const hc = fakeHc(`${say(SNAPSHOT)}\n${say(ev("created"))}\n${say(ev("foreground"))}\nexec sleep 30`);
    expect(await wake(hc.file).next(400)).toBe("timer");
  });

  test("a fact that arrives while a step runs makes the next wait return at once", async () => {
    const hc = fakeHc(`${say(ev("finished"))}\nexec sleep 30`);
    const w = wake(hc.file);
    await new Promise((r) => setTimeout(r, 500));
    const started = performance.now();
    expect(await w.next(20_000)).toBe("woken");
    expect(performance.now() - started).toBeLessThan(200);
    expect(await w.next(300)).toBe("timer");
  });

  test("an hc events child that dies is started again on the next wait", async () => {
    const hc = fakeHc("exit 1");
    const w = wake(hc.file);
    expect(await w.next(300)).toBe("timer");
    expect(await w.next(300)).toBe("timer");
    expect(hc.calls().length).toBeGreaterThanOrEqual(2);
  });

  test(
    "runMission waits on the wake, not the plain timer, when it has one",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const asked: number[] = [];
      const fake: Wake = {
        next: async (ms): Promise<WakeReason> => {
          asked.push(ms);
          return "woken";
        },
        close: () => {},
      };
      const err = await runMission(store, "m", {
        host: new FakeHost({ a: { hang: true } }),
        ...fast,
        intervalMs: 60_000,
        maxSteps: 3,
        wake: fake,
        wait: async () => {
          throw new Error("the plain timer ran");
        },
      }).catch((e: Error) => e);
      expect(String(err)).toContain("still had work after 3 steps");
      expect(asked).toEqual([60_000, 60_000]);
    }),
  );

  test(
    "run hands its wake to the mission and closes it at the end",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      let closed = 0;
      const fake: Wake = { next: async () => "timer", close: () => void closed++ };
      const envFile = path.join(os.tmpdir(), `captain-wake-no-env-${process.pid}`, "env");
      const code = await main(["run", repo, "m"], {
        host: new FakeHost(),
        wake: fake,
        envFile,
        out: () => {},
      });
      // An empty mission is never "merged" (review M2).
      expect(code).toBe(RUN_EXIT.blocked);
      expect(closed).toBe(1);

      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const asked: number[] = [];
      const stops: Wake = {
        next: async (ms) => {
          asked.push(ms);
          throw new Error("stop here");
        },
        close: () => void closed++,
      };
      const host = new FakeHost({ a: { hang: true } });
      const again = await main(["run", repo, "m", "--interval", "7"], {
        host,
        wake: stops,
        envFile,
        out: () => {},
        err: () => {},
      });
      expect([again, asked, closed]).toEqual([RUN_EXIT.error, [7_000], 2]);
    }),
  );
});
