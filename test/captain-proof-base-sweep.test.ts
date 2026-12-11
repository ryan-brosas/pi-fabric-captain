import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { proofBaseDir } from "../src/captain/proof-base.js";
import { driverHolder } from "../src/captain/service/driver-lock.js";
import { startMission } from "../src/captain/service/start.js";
import { type Child, captain, end, endAll, until } from "./driver-lock-harness.js";
import { harness, plan } from "./service-harness.js";
import { git, withRepo } from "./step-fixtures.js";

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
});
