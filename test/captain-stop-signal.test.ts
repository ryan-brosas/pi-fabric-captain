import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type Child, endAll, start, until } from "./driver-lock-harness.js";
import { plan } from "./service-harness.js";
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
