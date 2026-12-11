import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { proofBaseDir } from "../src/captain/proof-base.js";
import { driverHolder } from "../src/captain/service/driver-lock.js";
import { sweepAtBoot } from "../src/captain/service/lifecycle.js";
import { startMission } from "../src/captain/service/start.js";
import { main } from "./cli-harness.js";
import { type Child, captain, end, endAll, until } from "./driver-lock-harness.js";
import { harness, plan } from "./service-harness.js";
import { FakeHost, git, withRepo } from "./step-fixtures.js";

afterEach(endAll);

/** What a driver killed mid-verify leaves: a registered, detached `<drive>/proof-base/a` checkout. */
function leftover(repo: string): string {
  const dir = proofBaseDir(path.join(repo, ".pi", "captains", "m"), "a");
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  git(repo, ["worktree", "add", "--detach", dir, "HEAD"]);
  expect(git(repo, ["worktree", "list"])).toContain(dir);
  return dir;
}

const registered = (repo: string) => git(repo, ["worktree", "list"]).includes("proof-base");

describe("stale proof-base checkouts are swept only under the driver lock (4.6b N4)", () => {
  test(
    "start removes a leftover registered proof-base worktree, folder and registration",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = leftover(repo);
      const h = harness();
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.refusals).toEqual([]);
        expect(r.code).toBe(0);
        expect(fs.existsSync(path.dirname(dir))).toBe(false);
        expect(registered(repo)).toBe(false);
        expect(h.lines).toContain(
          `removed ${path.dirname(dir)}, a proof check's checkout a stopped Captain left`,
        );
        // Start lets go of the lock before systemctl.
        expect(driverHolder(repo)).toBeNull();
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "start leaves it alone while another process holds the lock",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = leftover(repo);
      const h = harness();
      let holder: Child | undefined;
      try {
        holder = captain(["lock", repo]);
        await until("the holder", () => (holder as Child).out().includes("ready"));
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        expect(fs.existsSync(dir)).toBe(true);
        expect(registered(repo)).toBe(true);
        expect(h.lines.join("\n")).not.toContain("removed");
      } finally {
        await end(holder);
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "the unit sweeps at boot once it has the lock, and not while it waits for another holder",
    withRepo(async (repo, store) => {
      plan(store);
      const dir = leftover(repo);
      let holder: Child | undefined;
      let unit: Child | undefined;
      try {
        holder = captain(["lock", repo]);
        await until("the holder", () => (holder as Child).out().includes("ready"));
        unit = captain(["unit", repo]);
        await until("the unit's waiting line", () => (unit as Child).out().includes("waiting for"));
        expect(fs.existsSync(dir)).toBe(true);
        expect(registered(repo)).toBe(true);
        await end(holder);
        // No started mission: the unit takes the lock, sweeps, finds nothing to drive and exits.
        const { code } = await unit.exit;
        expect(code).toBe(0);
        expect(unit.out()).toContain(
          `removed ${path.dirname(dir)}, a proof check's checkout a stopped Captain left`,
        );
        expect(fs.existsSync(path.dirname(dir))).toBe(false);
        expect(registered(repo)).toBe(false);
      } finally {
        await end(holder);
        await end(unit);
      }
    }),
    60_000,
  );

  /** A foreground run of mission m, which has no slice: it boots (and sweeps), then ends with code 1. */
  async function bootRun(repo: string): Promise<{ code: number; out: string[]; err: string[] }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(["run", repo, "m", "--interval", "0.05"], {
      host: new FakeHost({}),
      envFile: "/nonexistent-captain-test-env",
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });
    return { code, out, err };
  }

  test(
    "nit 6: a proof-base the boot sweep can't remove is a warning, and the run goes on",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      const stuck = path.join(repo, ".pi", "captains", "m", "proof-base", "a");
      fs.mkdirSync(stuck, { recursive: true });
      fs.writeFileSync(path.join(stuck, "f"), "x");
      fs.chmodSync(stuck, 0o500);
      try {
        const r = await bootRun(repo);
        expect(
          r.err.some((l) => l.startsWith("warning: can't remove ") && l.endsWith("; the run goes on")),
        ).toBe(true);
        expect(r.err.join("\n")).not.toContain("failed");
        expect(r.code).toBe(1);
      } finally {
        fs.chmodSync(stuck, 0o700);
      }
    }),
    60_000,
  );

  test(
    "nit 6: a failing git worktree prune is a warning, never a throw",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      fs.mkdirSync(path.join(repo, ".pi", "captains", "m", "proof-base", "a"), { recursive: true });
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-git-"));
      const badGit = path.join(tmp, "git");
      fs.writeFileSync(badGit, "#!/bin/sh\necho 'prune broke' >&2\nexit 1\n", { mode: 0o755 });
      const out: string[] = [];
      const err: string[] = [];
      try {
        sweepAtBoot(
          store,
          repo,
          (l) => out.push(l),
          (l) => err.push(l),
          badGit,
        );
        expect(out).toHaveLength(1);
        expect(err).toEqual([`warning: git worktree prune in ${repo} failed: prune broke; the run goes on`]);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }),
    60_000,
  );

  for (const where of ["outside the repo", "inside the repo"])
    test(
      `nit 8: a symlinked drive folder (to ${where}) is never followed by the boot sweep`,
      withRepo(async (repo, store) => {
        store.initMission({ slug: "m", goal: "g" });
        const drive = path.join(repo, ".pi", "captains", "m");
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-drive-"));
        const target =
          where === "inside the repo" ? path.join(repo, "elsewhere") : path.join(tmp, "elsewhere");
        fs.mkdirSync(path.join(target, "proof-base", "a"), { recursive: true });
        fs.rmSync(drive, { recursive: true, force: true });
        fs.symlinkSync(target, drive);
        try {
          const r = await bootRun(repo);
          expect(fs.existsSync(path.join(target, "proof-base", "a"))).toBe(true);
          expect(
            r.err.some((l) => l.startsWith("warning: left mission m's proof-base checkouts alone: ")),
          ).toBe(true);
          expect(r.out.join("\n")).not.toContain("removed");
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      }),
      60_000,
    );
});
