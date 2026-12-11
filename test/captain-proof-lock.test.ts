import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { driverHolder } from "../src/captain/service/driver-lock.js";
import { runMission } from "../src/captain/step/drive.js";
import { fakes } from "./proof-fixtures.js";
import { commitFile, FakeHost, fast, git, withRepo } from "./step-fixtures.js";

describe("the proof-base checkout exists only while the step holds the driver lock (4.6 after 4.5d)", () => {
  test(
    "runMission: while the base re-run runs in proof-base, this process holds the repo's lock for the mission",
    withRepo(async (repo, store) => {
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const f = fakes();
      // bend fails in the slice; in proof-base it waits for `go`, so the test can look while it is there.
      f.mode("bend", "basewait");
      store.initMission({ slug: "m", goal: "Lock" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["**"] });
      const host = new FakeHost({
        a: { onBuild: (req) => commitFile(req.cwd, "k/main.bend", "def main():\n") },
      });
      const seen: unknown[] = [];
      const look = async () => {
        const until = Date.now() + 30_000;
        while (!fs.existsSync(path.join(f.bin, "at-base")) && Date.now() < until) await Bun.sleep(25);
        seen.push(driverHolder(repo), git(repo, ["worktree", "list"]).includes("proof-base"));
        fs.writeFileSync(path.join(f.bin, "go"), "");
      };
      await Promise.all([
        runMission(store, "m", { host, ...fast, proof: f.options, wait: async () => {} }),
        look(),
      ]);
      expect(seen).toEqual([{ pid: process.pid, unit: false, slug: "m", since: expect.any(Number) }, true]);
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      // The lock and the checkout end together with the run.
      expect(driverHolder(repo)).toBeNull();
      expect(git(repo, ["worktree", "list"])).not.toContain("proof-base");
    }),
    60_000,
  );

  test("only the step verifies, and only verify makes the proof-base checkout", () => {
    const src = path.resolve(import.meta.dir, "..", "src");
    const walk = (d: string): string[] =>
      fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(d, e.name);
        return e.isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
      });
    const names = ["verifySlice", "blameIntegration", "checkBase"];
    const callers: Record<string, string[]> = Object.fromEntries(names.map((n) => [n, []]));
    for (const file of walk(src)) {
      const text = fs.readFileSync(file, "utf8");
      for (const n of names)
        if (new RegExp(`(?<!function )\\b${n}\\(`).test(text)) callers[n]?.push(path.relative(src, file));
    }
    for (const n of names) callers[n]?.sort();
    // runStep (runner.ts) runs only under the driver lock (captain-driver-lock.test.ts), so the checkout that
    // verifySlice -> blameIntegration -> checkBase adds is made only while that lock is held. A new caller
    // must hold the lock and be added here on purpose.
    expect(callers).toEqual({
      verifySlice: ["captain/step/runner.ts"],
      blameIntegration: ["captain/git-refinery.ts"],
      checkBase: ["captain/proof-blame.ts"],
    });
  });
});
