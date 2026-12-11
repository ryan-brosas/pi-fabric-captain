import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { killLiveGroups, runInGroup } from "../src/captain/process-group.js";
import { firstLine } from "../src/captain/service/exec.js";
import { startMission } from "../src/captain/service/start.js";
import { toolNames } from "../src/captain/service/tools.js";
import { PiFabricJudgeHost } from "../src/captain/step/judge.js";
import { type Child, endAll, start, until } from "./driver-lock-harness.js";
import { harness, plan } from "./service-harness.js";
import { commitFile, withRepo } from "./step-fixtures.js";

afterEach(endAll);

const CHILD = path.join(import.meta.dir, "fixtures", "signal-child.ts");
const child = (args: string[], env: Record<string, string> = {}) =>
  start(process.execPath, [CHILD, ...args], env);

/** True while any process is left in the group `pgid` leads (a zombie not yet reaped counts as gone soon after). */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True once `pid` has exited (a zombie counts as gone). */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    return /^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}

const readPid = (file: string) => Number(fs.readFileSync(file, "utf8").trim());
const preflights = (dir: string) =>
  fs.readdirSync(dir).filter((f) => f.startsWith("captain-proof-preflight-"));

describe("a stop signal kills the running check's group and ends the process by it (MF1)", () => {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    test(
      `${signal} to start during its proof pre-flight: the check's group is gone, the temp folder removed`,
      withRepo(async (repo, store) => {
        plan(store);
        commitFile(repo, "k/PROOF.bend", "# proofs\n");
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-signal-"));
        const pidfile = path.join(tmp, "bend.pid");
        let c: Child | undefined;
        let pgid = 0;
        try {
          c = child(["start", repo, pidfile], { TMPDIR: tmp });
          await until("the fake bend", () => fs.existsSync(pidfile));
          pgid = readPid(pidfile);
          expect(groupAlive(pgid)).toBe(true);
          expect(preflights(tmp)).toHaveLength(1);
          expect((c as Child).out()).toContain("checking proofs at main");
          c.proc.kill(signal);
          expect(await c.exit).toEqual({ code: null, signal });
          expect(c.out()).not.toContain("start returned");
          await until("the check's group to go", () => !groupAlive(pgid), 5000);
          expect(preflights(tmp)).toEqual([]);
        } finally {
          if (pgid > 0 && groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      }),
      60_000,
    );

  test("run's closeOnSignal: SIGINT kills verify's check group too, closes, and ends by SIGINT", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-signal-"));
    const [pidfile, marker] = [path.join(tmp, "check.pid"), path.join(tmp, "closed")];
    let pgid = 0;
    try {
      const c = child(["run", pidfile, marker, "signal"]);
      await until("the check", () => c.out().includes("ready"));
      pgid = readPid(pidfile);
      expect(groupAlive(pgid)).toBe(true);
      c.proc.kill("SIGINT");
      expect(await c.exit).toEqual({ code: null, signal: "SIGINT" });
      expect(fs.readFileSync(marker, "utf8")).toBe("closed");
      await until("the check's group to go", () => !groupAlive(pgid), 5000);
    } finally {
      if (pgid > 0 && groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("a process that exits while a check runs takes the check's group with it", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-signal-"));
    const pidfile = path.join(tmp, "check.pid");
    let pgid = 0;
    try {
      const c = child(["run", pidfile, path.join(tmp, "closed"), "exit"]);
      expect(await c.exit).toEqual({ code: 2, signal: null });
      pgid = readPid(pidfile);
      await until("the check's group to go", () => !groupAlive(pgid), 5000);
      expect(fs.existsSync(path.join(tmp, "closed"))).toBe(false);
    } finally {
      if (pgid > 0 && groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("re-check nits 1, 2 and 4: no group outlives a stop", () => {
  test("nit 1: a terminal's SIGINT that kills the checkout's git ends start by SIGINT, with no temp folder left", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-signal-"));
    const pidfile = path.join(tmp, "git.pid");
    let pgid = 0;
    try {
      await withRepo(async (r, store) => {
        plan(store);
        commitFile(r, "k/PROOF.bend", "# proofs\n");
        // A foreground group of its own, as a terminal runs start: Ctrl-C reaches start and its git alike.
        const proc = spawn(process.execPath, [CHILD, "start-git", r, pidfile], {
          env: { ...process.env, TMPDIR: tmp },
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        proc.stdout?.on("data", (d) => {
          out += String(d);
        });
        proc.stderr?.on("data", (d) => {
          out += String(d);
        });
        const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
          proc.on("exit", (code, signal) => resolve({ code, signal })),
        );
        pgid = proc.pid ?? 0;
        await until("the checkout's git", () => fs.existsSync(pidfile));
        expect(preflights(tmp)).toHaveLength(1);
        process.kill(-pgid, "SIGINT");
        expect({ exit: await exit, out }).toEqual({ exit: { code: null, signal: "SIGINT" }, out });
        expect(out).not.toContain("start returned");
        expect(preflights(tmp)).toEqual([]);
      })();
    } finally {
      if (pgid > 0 && groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test("re-check 2 (a): a stop signal to the checkout's git alone fails start (exit 2) and the host lives on", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-signal-"));
    const pidfile = path.join(tmp, "git.pid");
    let pgid = 0;
    try {
      await withRepo(async (r, store) => {
        plan(store);
        commitFile(r, "k/PROOF.bend", "# proofs\n");
        // A long-lived host (Pi running /captain start): `pkill git` reaches git, not the host.
        const proc = spawn(process.execPath, [CHILD, "start-git", r, pidfile], {
          env: { ...process.env, TMPDIR: tmp },
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        proc.stdout?.on("data", (d) => {
          out += String(d);
        });
        proc.stderr?.on("data", (d) => {
          out += String(d);
        });
        const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
          proc.on("exit", (code, signal) => resolve({ code, signal })),
        );
        pgid = proc.pid ?? 0;
        await until("the checkout's git", () => fs.existsSync(pidfile));
        process.kill(Number(fs.readFileSync(pidfile, "utf8")), "SIGTERM");
        expect({ exit: await exit, out }).toEqual({ exit: { code: 0, signal: null }, out });
        expect(out).toMatch(
          /start m failed: git read-tree [0-9a-f]{40} was killed by SIGTERM, which this process did not get; start stopped/,
        );
        expect(out).toContain("start returned 2");
        expect(preflights(tmp)).toEqual([]);
      })();
    } finally {
      if (pgid > 0 && groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test(
    "re-check 2 (b): a checkout git killed by a signal names it, not exit null",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      expect(firstLine({ status: null, stdout: "", stderr: "", signal: "SIGKILL" })).toBe(
        "killed by SIGKILL",
      );
      const h = harness(toolNames(true));
      const base = h.deps.run;
      h.deps.run = (file, args, opts) =>
        args.includes("checkout-index")
          ? { status: null, stdout: "", stderr: "", signal: "SIGKILL" }
          : base(file, args, opts);
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(h.lines).toContain("start m failed: git checkout-index --all failed: killed by SIGKILL");
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test("nit 2: a member that ignores SIGTERM, left after its leader exits, is still killed by a stop within the grace", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-signal-"));
    const pidfile = path.join(tmp, "member.pid");
    fs.writeFileSync(
      path.join(tmp, "member.sh"),
      `trap '' TERM\necho $$ > '${pidfile}.tmp' && mv '${pidfile}.tmp' '${pidfile}'\nexec sleep 30\n`,
    );
    // The member's stdio goes elsewhere: one holding the pipes would keep the command running until its timeout.
    const leader = `sh member.sh </dev/null >/dev/null 2>&1 & while [ ! -s '${pidfile}' ]; do sleep 0.05; done; exit 0`;
    let member = 0;
    try {
      const r = await runInGroup(
        { argv: ["sh", "-c", leader], cwd: tmp, env: process.env },
        { timeoutMs: 30_000, killGraceMs: 20_000, maxOutputBytes: 1 << 20 },
      );
      expect(r.exitCode).toBe(0);
      member = readPid(pidfile);
      await new Promise((res) => setTimeout(res, 300));
      // The leader's exit sent SIGTERM to the group; the member ignored it and waits for the SIGKILL.
      expect(gone(member)).toBe(false);
      killLiveGroups();
      await until("the member to go", () => gone(member), 3000);
    } finally {
      if (member > 0 && !gone(member)) process.kill(member, "SIGKILL");
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  test("nit 4: a stop of this process kills the judge's group too, as it kills a check's", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-signal-"));
    const pidfile = path.join(tmp, "judge.pid");
    const file = path.join(tmp, "judge");
    fs.writeFileSync(
      file,
      `#!/bin/sh\necho $$ > '${pidfile}.tmp' && mv '${pidfile}.tmp' '${pidfile}'\nexec sleep 30\n`,
      {
        mode: 0o755,
      },
    );
    let pid = 0;
    try {
      const host = new PiFabricJudgeHost({ command: file, timeoutMs: 10_000, killGraceMs: 200 });
      const answer = host.ask({ missionSlug: "m", sliceId: "a", cwd: tmp, prompt: "judge" });
      await until("the judge", () => fs.existsSync(pidfile));
      pid = readPid(pidfile);
      killLiveGroups();
      await until("the judge to go", () => gone(pid), 3000);
      expect(await answer).toMatchObject({ answer: "malformed" });
    } finally {
      if (pid > 0 && !gone(pid)) process.kill(pid, "SIGKILL");
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
