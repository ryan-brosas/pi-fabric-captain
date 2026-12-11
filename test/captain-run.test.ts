import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runStep } from "../src/captain/step/runner.js";
import { main } from "../src/cli.js";
import { FakeHost, fast, git, withRepo } from "./step-fixtures.js";

describe("pi-fabric-captain run", () => {
  test(
    "runs the mission to the end, prints one line per applied effect, and exits 0",
    withRepo(async (repo, store) => {
      const mainBefore = git(repo, ["rev-parse", "main"]);
      store.initMission({ slug: "m", goal: "Two slices" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const lines: string[] = [];
      const waits: number[] = [];
      const code = await main(["run", repo, "m", "--interval", "2"], {
        host: new FakeHost(),
        out: (l) => lines.push(l),
        wait: async (ms) => {
          waits.push(ms);
        },
      });
      expect(code).toBe(0);
      expect(lines.filter((l) => / merge [ab] ok$/.test(l)).length).toBe(2);
      expect(lines[0]).toMatch(/^step 1 claim [ab] ok$/);
      expect(lines.at(-1)).toBe("mission m: 2 integrated");
      expect(lines.every((l) => l.length < 200)).toBe(true);
      expect(waits.every((ms) => ms === 2000)).toBe(true);
      expect(store.listSlices("m").map((s) => s.status)).toEqual(["integrated", "integrated"]);
      expect(git(repo, ["rev-parse", "main"])).toBe(mainBefore);
    }),
  );

  test(
    "exits 1 and names the slice when a slice ends blocked",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "One bad slice" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const lines: string[] = [];
      const code = await main(["run", repo, "m"], {
        host: new FakeHost({ b: { builder: "failed" } }),
        out: (l) => lines.push(l),
        wait: async () => {},
      });
      expect(code).toBe(1);
      expect(lines).toContain("blocked b: Builder failed: b failed");
      expect(lines.some((l) => /^step \d+ block b/.test(l))).toBe(true);
    }),
  );

  test(
    "exits 1 and names the slice when a slice is left unmerged, not only blocked",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "Waits on a bad slice" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"], dependsOn: ["a"] });
      const lines: string[] = [];
      const code = await main(["run", repo, "m"], {
        host: new FakeHost({ a: { builder: "failed" } }),
        out: (l) => lines.push(l),
        wait: async () => {},
      });
      expect(code).toBe(1);
      expect(lines).toContain("pending b: no reason recorded");
    }),
  );

  test("usage and unknown repos exit 2 without creating a store", async () => {
    const errs: string[] = [];
    const err = (l: string) => errs.push(l);
    expect(await main(["run", "/tmp"], { err })).toBe(2);
    expect(await main(["run", "/tmp", "m", "--interval", "0"], { err })).toBe(2);
    expect(await main(["run", "/nonexistent-captain-repo", "m"], { err })).toBe(2);
    expect(errs.at(-1)).toBe("No Captain store in /nonexistent-captain-repo");
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "captain-no-store-"));
    try {
      expect(await main(["run", empty, "m"], { err })).toBe(2);
      expect(fs.readdirSync(empty)).toEqual([]);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("pi-fabric-captain run, store errors", () => {
  test("a store that can't be opened exits 2 with the reason", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "captain-bad-store-"));
    try {
      fs.mkdirSync(path.join(repo, ".pi", "captains"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".pi", "captains", "captain.sqlite"), "not a database");
      const errs: string[] = [];
      expect(await main(["run", repo, "m"], { err: (l) => errs.push(l) })).toBe(2);
      expect(errs.at(-1)).toStartWith("run m failed: ");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("step speed", () => {
  test(
    "one step on a 20-slice mission with the fake host takes under 500 ms",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Twenty slices" });
      for (let i = 0; i < 20; i += 1) {
        const id = `s${String(i).padStart(2, "0")}`;
        store.addSlice({ missionSlug: "m", id, title: id, scopeGlobs: [`${id}/**`] });
      }
      const host = new FakeHost();
      const timings: Array<[number, number, number]> = [];
      for (let i = 0; i < 4; i += 1) {
        const t0 = performance.now();
        const r = await runStep(store, "m", { host, ...fast });
        timings.push([r.step, r.applied.length, Math.round(performance.now() - t0)]);
      }
      console.log(`step speed, 20 slices [step, effects, ms]: ${JSON.stringify(timings)}`);
      expect(timings[0]?.[1]).toBeGreaterThanOrEqual(60);
      for (const [, , ms] of timings) expect(ms).toBeLessThan(500);
    }),
  );
});
