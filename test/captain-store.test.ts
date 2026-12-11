import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CaptainStore } from "../src/captain/store.js";

describe("CaptainStore (SQLite WAL + Capy Drive + proven budget/lease gates)", () => {
  test("enforces DAG deps, exclusive file-scope leases, budget caps, snapshots, and legacy issues.json import", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "captain-store-"));
    const store = new CaptainStore(repo);
    try {
      const m = store.initMission({
        slug: "alpha",
        goal: "Ship feature alpha",
        budget: { maxDispatches: 3, maxConcurrent: 2, maxRetries: 1, maxCostUsd: 10 },
      });
      expect(fs.existsSync(path.join(m.driveDir, "AGENTS.md"))).toBe(true);
      expect(fs.existsSync(path.join(m.driveDir, "CREW.md"))).toBe(true);
      expect(fs.existsSync(path.join(m.driveDir, "WORKFLOW.md"))).toBe(true);
      expect(fs.existsSync(path.join(m.driveDir, "snapshot.json"))).toBe(true);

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
      // Scope conflict with active s1
      const conflict = store.claimSlice("alpha", "s2");
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) expect(conflict.reason).toContain("Scope lease conflict");

      // Unmet dependency s1
      const depBlocked = store.claimSlice("alpha", "s4");
      expect(depBlocked.ok).toBe(false);
      if (!depBlocked.ok) expect(depBlocked.reason).toContain("Unmet dependencies");

      // Non-overlapping slice claims slot 2
      expect(store.claimSlice("alpha", "s3").ok).toBe(true);

      // Retry respects maxRetries (1) and increments dispatches (3/3)
      expect(store.retrySlice("alpha", "s3", "flake").ok).toBe(true);
      const retryBlocked = store.retrySlice("alpha", "s3", "second flake");
      expect(retryBlocked.ok).toBe(false);

      // Integrate s1 frees slot & satisfies s4 dep, but budget (3/3 dispatches) blocks new dispatch!
      store.markSliceIntegrated("alpha", "s1", "abc123");
      const budgetBlocked = store.claimSlice("alpha", "s4");
      expect(budgetBlocked.ok).toBe(false);
      if (!budgetBlocked.ok) expect(budgetBlocked.reason).toContain("Dispatch budget exhausted");

      // Legacy issues.json import
      const legacyPath = path.join(repo, "legacy-issues.json");
      fs.writeFileSync(
        legacyPath,
        JSON.stringify({ issues: [{ id: "legacy-1", title: "Imported", scope: ["docs/**"] }] }),
      );
      expect(store.importLegacyIssuesJson("alpha", legacyPath)).toBe(1);
      expect(store.getSlice("alpha", "legacy-1")?.title).toBe("Imported");
    } finally {
      store.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
