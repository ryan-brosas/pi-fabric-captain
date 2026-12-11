import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { meters } from "../src/captain/caps.js";
import { scopesOverlap } from "../src/captain/scope.js";
import { CaptainStore } from "../src/captain/store.js";
import { refuseFencedCwd } from "../src/herdr/spawn-fence.js";

function tempRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "captain-store-"));
}

function pragma(dbPath: string, name: "user_version" | "journal_mode"): unknown {
  const db = new DatabaseSync(dbPath);
  try {
    return (db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[name];
  } finally {
    db.close();
  }
}

describe("CaptainStore spawn fence", () => {
  test("fences its mission folders against herdr.* workers started from Pi", () => {
    const repo = tempRepo();
    try {
      new CaptainStore(repo).close();
      const worktree = path.join(repo, ".pi", "captains", "alpha", "worktrees", "s1");
      fs.mkdirSync(worktree, { recursive: true });
      expect(() => refuseFencedCwd(worktree)).toThrow("only the Captain service");
      expect(() => refuseFencedCwd(repo)).not.toThrow();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("CaptainStore input checks", () => {
  test("scope leases overlap when an open glob continues a file name", () => {
    expect(scopesOverlap("src/foo*", "src/foo.ts")).toBe(true);
    expect(scopesOverlap("src/foo.ts", "src/foo*")).toBe(true);
    expect(scopesOverlap("src/*.ts", "src/a.ts")).toBe(true);
    expect(scopesOverlap("src/foo", "src/foo/bar.ts")).toBe(true);
    expect(scopesOverlap("src/foo", "src/foobar.ts")).toBe(false);
    expect(scopesOverlap("src/foo*", "src/fob.ts")).toBe(false);
    expect(scopesOverlap("src/a/**", "src/b/**")).toBe(false);
  });

  test("refuses caps the kernel can't hold once scaled, and slugs with dot segments, at init", () => {
    const repo = tempRepo();
    const store = new CaptainStore(repo);
    try {
      expect(() => store.initMission({ slug: "big", goal: "g", caps: { tokens: 3e13 } })).toThrow(
        "caps are too large for the kernel once scaled",
      );
      expect(() => store.initMission({ slug: "long", goal: "g", caps: { minutes: 5e12 } })).toThrow(
        "caps are too large for the kernel once scaled",
      );
      for (const slug of ["..", ".", "a..b", "-.."]) {
        expect(() => store.initMission({ slug, goal: "g" })).toThrow("Invalid mission slug");
      }
      for (const baseBranch of ["--exec=true", "-x", "a..b", "x.lock", "a b", "a//b"]) {
        expect(() => store.initMission({ slug: "base", goal: "g", baseBranch })).toThrow(
          "Invalid base branch",
        );
      }
      expect(store.listMissions()).toEqual([]);
      expect(store.initMission({ slug: ".hidden", goal: "g", baseBranch: "release/v0.2" }).slug).toBe(
        "hidden",
      );
      for (const id of ["../../escape", "-x", ".x", "a..b", "x.lock", "a/b", ""]) {
        expect(() => store.addSlice({ missionSlug: "hidden", id, title: "t" })).toThrow("Invalid slice id");
      }
      expect(store.listSlices("hidden")).toEqual([]);
      expect(store.addSlice({ missionSlug: "hidden", id: "s1.a_b-2", title: "t" }).id).toBe("s1.a_b-2");
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("CaptainStore schema version", () => {
  test("a fresh database gets schema version 2 and opens again", () => {
    const repo = tempRepo();
    try {
      const store = new CaptainStore(repo);
      store.initMission({ slug: "alpha", goal: "Ship alpha" });
      store.close();
      expect(pragma(store.dbPath, "user_version")).toBe(2);
      expect(pragma(store.dbPath, "journal_mode")).toBe("wal");

      const again = new CaptainStore(repo);
      expect(again.getMission("alpha")?.goal).toBe("Ship alpha");
      again.close();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("refuses a v0.1 database or another schema version, and changes nothing", () => {
    const repo = tempRepo();
    try {
      const dbPath = path.join(repo, ".pi", "captains", "captain.sqlite");
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const v01 = new DatabaseSync(dbPath);
      v01.exec("CREATE TABLE missions (slug TEXT PRIMARY KEY, target_branch TEXT, autonomy TEXT)");
      v01.close();

      expect(() => new CaptainStore(repo)).toThrow(
        `${dbPath} was written by Captain v0.1. Captain v0.2 can't open it, and nothing migrates. Move it aside to start fresh.`,
      );
      expect(pragma(dbPath, "user_version")).toBe(0);
      expect(pragma(dbPath, "journal_mode")).toBe("delete");

      const future = new DatabaseSync(dbPath);
      future.exec("PRAGMA user_version = 3");
      future.close();
      expect(() => new CaptainStore(repo)).toThrow(`${dbPath} has schema version 3, not 2`);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("CaptainStore (SQLite WAL + Capy Drive + kernel caps + scope leases)", () => {
  test("enforces DAG deps, exclusive file-scope leases, and kernel caps fed by addSpend", () => {
    const repo = tempRepo();
    const store = new CaptainStore(repo);
    try {
      const m = store.initMission({ slug: "alpha", goal: "Ship feature alpha", caps: { tokens: 1000 } });
      expect(m.integrationBranch).toBe("captain/alpha/integration");
      expect(m.caps).toEqual({
        tokens: 1000,
        minutes: null,
        dollarCents: null,
        gracePercent: 10,
        maxRetries: 2,
        maxSplitDepth: 2,
      });
      expect(m.spend).toEqual({ tokens: 0, workerSeconds: 0, dollarCents: 0 });
      for (const f of ["AGENTS.md", "CREW.md", "WORKFLOW.md", "snapshot.json"]) {
        expect(fs.existsSync(path.join(m.driveDir, f))).toBe(true);
      }
      const policy = fs.readFileSync(path.join(m.driveDir, "AGENTS.md"), "utf8");
      expect(policy).toContain("Integration branch: captain/alpha/integration");
      expect(policy).not.toContain("Autonomy");

      store.addSlice({ missionSlug: "alpha", id: "s1", title: "Auth core", scopeGlobs: ["src/auth/**"] });
      store.addSlice({
        missionSlug: "alpha",
        id: "s2",
        title: "Auth login",
        scopeGlobs: ["src/auth/login.ts"],
      });
      store.addSlice({ missionSlug: "alpha", id: "s3", title: "UI button", scopeGlobs: ["src/ui/**"] });
      store.addSlice({
        missionSlug: "alpha",
        id: "s4",
        title: "Wire auth into UI",
        scopeGlobs: ["src/app/**"],
        dependsOn: ["s1"],
      });

      expect(store.claimSlice("alpha", "s1").ok).toBe(true);
      const conflict = store.claimSlice("alpha", "s2");
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) expect(conflict.reason).toContain("Scope lease conflict with s1");

      const depBlocked = store.claimSlice("alpha", "s4");
      expect(depBlocked.ok).toBe(false);
      if (!depBlocked.ok) expect(depBlocked.reason).toContain("Unmet dependencies: s1");

      store.addSpend("alpha", { tokens: 999 });
      expect(store.claimSlice("alpha", "s3").ok).toBe(true);

      store.markSliceIntegrated("alpha", "s1", "abc123");
      const spent = store.addSpend("alpha", { tokens: 1, workerSeconds: 90 });
      expect(spent.spend).toEqual({ tokens: 1000, workerSeconds: 90, dollarCents: 0 });
      const capBlocked = store.claimSlice("alpha", "s4");
      expect(capBlocked.ok).toBe(false);
      if (!capBlocked.ok) expect(capBlocked.reason).toBe("Cap reached: tokens 1000/1000");
      expect(store.getSlice("alpha", "s4")?.status).toBe("pending");

      const snapshot = JSON.parse(fs.readFileSync(path.join(m.driveDir, "snapshot.json"), "utf8"));
      expect(snapshot.version).toBe(2);
      expect(snapshot.mission.spend.tokens).toBe(1000);
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the minute and dollar caps refuse a start by name; an unset cap never does", () => {
    const repo = tempRepo();
    const store = new CaptainStore(repo);
    try {
      store.initMission({ slug: "beta", goal: "Minutes", caps: { minutes: 2, dollarCents: 500 } });
      store.addSlice({ missionSlug: "beta", id: "s1", title: "One", scopeGlobs: ["a/**"] });
      const mission = store.addSpend("beta", { tokens: 10_000_000, workerSeconds: 119, dollarCents: 499 });
      expect(meters(mission)).toEqual({
        tokens: null,
        minutes: { spent: 119, cap: 120, grace: 12 },
        dollars: { spent: 499, cap: 500, grace: 50 },
      });
      store.addSpend("beta", { workerSeconds: 1, dollarCents: 1 });
      const refused = store.claimSlice("beta", "s1");
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.reason).toBe("Cap reached: minutes 2/2, dollars 5.00/5.00");
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("addSpend accepts only non-negative whole numbers for a known mission", () => {
    const repo = tempRepo();
    const store = new CaptainStore(repo);
    try {
      store.initMission({ slug: "gamma", goal: "Spend" });
      expect(() => store.addSpend("gamma", { tokens: -1 })).toThrow(RangeError);
      expect(() => store.addSpend("gamma", { workerSeconds: 1.5 })).toThrow(RangeError);
      expect(() => store.addSpend("gamma", { dollarCents: Number.NaN })).toThrow(RangeError);
      expect(() => store.addSpend("nope", { tokens: 1 })).toThrow("Unknown mission: nope");
      expect(store.getMission("gamma")?.spend).toEqual({ tokens: 0, workerSeconds: 0, dollarCents: 0 });
      expect(() => store.initMission({ slug: "delta", goal: "Bad", caps: { tokens: 2.5 } })).toThrow(
        RangeError,
      );
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("releaseSlice sets the status it is given", () => {
    const repo = tempRepo();
    const store = new CaptainStore(repo);
    try {
      store.initMission({ slug: "eps", goal: "Release" });
      store.addSlice({ missionSlug: "eps", id: "s1", title: "One", scopeGlobs: ["a/**"] });
      expect(store.claimSlice("eps", "s1").ok).toBe(true);
      const released = store.releaseSlice("eps", "s1", "judge: retry", "pending");
      expect(released.ok && released.slice.status).toBe("pending");
      expect(released.ok && released.slice.lastError).toBe("judge: retry");
      expect(store.claimSlice("eps", "s1").ok).toBe(true);
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
