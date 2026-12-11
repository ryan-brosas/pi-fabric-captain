import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeOnSignal } from "../src/captain/service/lifecycle.js";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { HcEventWake } from "../src/captain/step/wake.js";
import { main } from "./cli-harness.js";
import { FakeHost, withRepo } from "./step-fixtures.js";

const ROOT = path.resolve(import.meta.dir, "..");
const dirs: string[] = [];
const pids: number[] = [];
afterEach(() => {
  for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(cond: () => boolean, ms = 5_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return cond();
}

/** A fake `hc` whose `events` child writes its pid, then sleeps as that same process. */
function pidHc(): { hcBin: string; pid: () => Promise<number> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-wake-close-"));
  dirs.push(dir);
  const hcBin = path.join(dir, "hc");
  const pidFile = path.join(dir, "pid");
  fs.writeFileSync(
    hcBin,
    `#!/bin/sh\necho $$ > '${pidFile}.tmp'\nmv '${pidFile}.tmp' '${pidFile}'\nexec sleep 30\n`,
    {
      mode: 0o755,
    },
  );
  return {
    hcBin,
    pid: async () => {
      expect(await until(() => fs.existsSync(pidFile))).toBe(true);
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      pids.push(pid);
      return pid;
    },
  };
}

const envFile = path.join(os.tmpdir(), `captain-wake-close-no-env-${process.pid}`, "env");

describe("review S3: the wake's hc events child never outlives run", () => {
  test("close() kills the hc events child", async () => {
    const hc = pidHc();
    const wake = new HcEventWake({ labels: { mission: "m" }, hcBin: hc.hcBin });
    const pid = await hc.pid();
    expect(alive(pid)).toBe(true);
    wake.close();
    expect(await until(() => !alive(pid))).toBe(true);
  });

  test(
    "the hc events child is gone once main returns",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const hc = pidHc();
      const wake = new HcEventWake({ labels: { mission: "m" }, hcBin: hc.hcBin });
      const pid = await hc.pid();
      // This wake never fires, so each wait is the whole interval: keep it short.
      const code = await main(["run", repo, "m", "--interval", "0.05"], {
        host: new FakeHost(),
        wake,
        envFile,
        wait: async () => {},
        out: () => {},
      });
      expect(code).toBe(RUN_EXIT.merged);
      expect(await until(() => !alive(pid))).toBe(true);
    }),
  );

  test(
    "SIGTERM to a run waiting on its workers closes the wake and the store, then ends the process by SIGTERM",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const hc = pidHc();
      const script = path.join(path.dirname(hc.hcBin), "run.ts");
      fs.writeFileSync(
        script,
        [
          `import { main } from ${JSON.stringify(path.join(ROOT, "test", "cli-harness.ts"))};`,
          `import { HcEventWake } from ${JSON.stringify(path.join(ROOT, "src", "captain", "step", "wake.ts"))};`,
          `import { FakeHost } from ${JSON.stringify(path.join(ROOT, "test", "step-fixtures.ts"))};`,
          "const [repo, hcBin, envFile] = process.argv.slice(2);",
          "const wake = new HcEventWake({ labels: { mission: 'm' }, hcBin });",
          "const host = new FakeHost({ a: { hang: true } });",
          "const code = await main(['run', repo, 'm', '--interval', '30'], { host, wake, envFile });",
          "console.log('main returned', code);",
        ].join("\n"),
      );
      const child = spawn(process.execPath, [script, repo, hc.hcBin, envFile], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", (c: string) => {
        stdout += c;
      });
      const exited = new Promise<NodeJS.Signals | null>((r) =>
        child.on("exit", (_code, signal) => r(signal)),
      );
      try {
        const pid = await hc.pid();
        // The worker started and the loop now waits on the wake (a hanging worker never settles).
        expect(await until(() => stdout.includes("startWorker a builder ok"), 15_000)).toBe(true);
        await new Promise((r) => setTimeout(r, 300));
        child.kill("SIGTERM");
        expect(await exited).toBe("SIGTERM");
        expect(stdout).not.toContain("main returned");
        expect(await until(() => !alive(pid))).toBe(true);
      } finally {
        child.kill("SIGKILL");
      }
    }),
  );

  test("closeOnSignal: the returned function removes both handlers", () => {
    const before = [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")];
    const remove = closeOnSignal(() => {});
    expect([process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")]).toEqual(
      before.map((n) => n + 1),
    );
    remove();
    expect([process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")]).toEqual(before);
  });
});
