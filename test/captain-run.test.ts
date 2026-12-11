import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { runStep } from "../src/captain/step/runner.js";
import type { WorkerHost } from "../src/captain/step/types.js";
import type { CliDeps } from "../src/cli.js";
import { main as cliMain } from "./cli-harness.js";
import { FakeHost, fast, git, kinds, withRepo } from "./step-fixtures.js";

/** A missing env file: a developer's real ~/.config/pi-fabric-captain/env must not change these tests. */
const NO_ENV_FILE = path.join(os.tmpdir(), `captain-run-no-env-${process.pid}`, "env");

/** `main` with the env file defaulted to NO_ENV_FILE; a test that sets `envFile` still wins. */
const main = (argv: readonly string[], deps: CliDeps = {}) =>
  cliMain(argv, { envFile: NO_ENV_FILE, ...deps });

/**
 * A `wait` that fails the run after 100 idle waits, so a run that never ends (for example a regression in
 * `awaitingTokens`) fails its test instead of spinning: these waits never yield to the test timeout.
 */
const bounded =
  (waits: number[] = []) =>
  async (ms: number) => {
    waits.push(ms);
    if (waits.length > 100) throw new Error("runMission did not end after 100 waits");
  };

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
        wait: bounded(waits),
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
    "security S1: a failing token source is recorded as a meter.token_error event and printed in the CLI trace",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "One slice" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const lines: string[] = [];
      const code = await main(["run", repo, "m"], {
        host: new FakeHost(),
        out: (l) => lines.push(l),
        wait: bounded(),
        tokenSources: [
          {
            name: "ledger",
            async read() {
              throw new Error(`ledger down ${"x".repeat(1_000)}`);
            },
          },
        ],
      });
      expect(code).toBe(0);
      const printed = lines.filter((l) => / tokens - ledger refused: ledger down x+$/.test(l));
      expect(printed.length).toBeGreaterThan(0);
      expect(printed.every((l) => l.length < 260)).toBe(true);
      const db = new DatabaseSync(store.dbPath);
      try {
        const rows = db
          .prepare("SELECT payload FROM events WHERE mission_slug = 'm' AND kind = 'meter.token_error'")
          .all() as { payload: string }[];
        expect(rows.length).toBe(printed.length);
        const errors = JSON.parse(rows[0]?.payload ?? "{}").errors as { source: string; error: string }[];
        expect(errors[0]?.source).toBe("ledger");
        expect(errors[0]?.error.length).toBeLessThanOrEqual(200);
      } finally {
        db.close();
      }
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
        wait: bounded(),
      });
      expect(code).toBe(1);
      expect(lines).toContain("blocked b: Builder failed: b failed");
      expect(lines.some((l) => /^step \d+ fail b/.test(l))).toBe(true);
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
        wait: bounded(),
      });
      expect(code).toBe(1);
      expect(lines).toContain("pending b: no reason recorded");
    }),
  );

  test(
    "a mission that pauses at a token cap mid-run exits RUN_EXIT.paused, which the unit does not restart",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "Capped", caps: { tokens: 100 } });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"], dependsOn: ["a"] });
      const host = new FakeHost();
      const lines: string[] = [];
      const code = await main(["run", repo, "m"], {
        host,
        out: (l) => lines.push(l),
        wait: async () => {},
        tokenSources: [
          { name: "ledger", read: async (ws) => new Map(ws.map((w) => [w.id, 1_000] as [string, number])) },
        ],
      });
      expect(code).toBe(RUN_EXIT.paused);
      expect(RUN_EXIT.paused).not.toBe(RUN_EXIT.error);
      expect(store.getMission("m")?.status).toBe("paused");
      expect(lines.at(-1)).toMatch(/^paused m: Cap reached: tokens /);
      expect(host.started.filter((r) => r.sliceId === "b")).toEqual([]);
    }),
  );

  test(
    "should-fix 5: run (what start's unit execs) on a paused mission starts no worker and exits RUN_EXIT.paused",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "Paused" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      expect(store.meter.pause("m", "caps", "Cap reached: tokens 1000/1000", Date.now())).toBe(true);
      const host = new FakeHost();
      const lines: string[] = [];
      const code = await main(["run", repo, "m"], { host, out: (l) => lines.push(l), wait: async () => {} });
      expect(host.started).toEqual([]);
      expect(lines.some((l) => / startWorker /.test(l))).toBe(false);
      expect(code).toBe(RUN_EXIT.paused);
      expect(lines.at(-1)).toBe("paused m: Cap reached: tokens 1000/1000");
      expect(store.listSlices("m").map((s) => s.status)).toEqual(["pending"]);
    }),
  );

  test(
    "a failing token source does not change a blocked run's exit code",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "One bad slice" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const code = await main(["run", repo, "m"], {
        host: new FakeHost({ a: { builder: "failed" } }),
        out: () => {},
        wait: async () => {},
        tokenSources: [{ name: "ledger", read: async () => Promise.reject(new Error("ledger down")) }],
      });
      expect(code).toBe(RUN_EXIT.blocked);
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

describe("fix7: run re-checks the env file at boot", () => {
  test(
    "an env file that sets PATH makes run exit RUN_EXIT.blocked with the reason, before any worker starts",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-run-env-"));
      const envFile = path.join(tmp, "env");
      try {
        fs.writeFileSync(envFile, "FOO=1\n  PATH=/tmp/evil:/usr/bin\n");
        const host = new FakeHost();
        const errs: string[] = [];
        const opts = { host, envFile, out: () => {}, err: (l: string) => errs.push(l), wait: async () => {} };
        const code = await main(["run", repo, "m"], opts);
        expect(code).toBe(RUN_EXIT.blocked);
        expect(errs.join("\n")).toContain(`run refused: env-sets-path: ${envFile} sets PATH`);
        expect(host.started).toEqual([]);
        expect(store.listSlices("m").map((s) => s.status)).toEqual(["pending"]);

        // N5: systemd skips `export PATH=...` (an invalid name), so it is no PATH override.
        fs.writeFileSync(envFile, "FOO=1\nMYPATH=/x\nexport PATH=/x\n");
        errs.length = 0;
        expect(await main(["run", repo, "m"], { ...opts, host: new FakeHost() })).toBe(RUN_EXIT.merged);
        expect(errs).toEqual([]);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }),
  );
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
    "Captain's own work in one step on a 20-slice mission takes under 50 ms (git and the host aren't counted)",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Twenty slices" });
      for (let i = 0; i < 20; i += 1) {
        const id = `s${String(i).padStart(2, "0")}`;
        store.addSlice({ missionSlug: "m", id, title: id, scopeGlobs: [`${id}/**`] });
      }
      const host = new FakeHost();
      const timings: Array<[number, number, number, number]> = [];
      for (let i = 0; i < 4; i += 1) {
        const r = await runStep(store, "m", { host, ...fast });
        timings.push([r.step, r.applied.length, Math.round(r.ms.total), Math.round(r.ms.own)]);
      }
      console.log(`step speed, 20 slices [step, effects, total ms, own ms]: ${JSON.stringify(timings)}`);
      expect(timings[0]?.[1]).toBeGreaterThanOrEqual(60);
      for (const [, , , own] of timings) expect(own).toBeLessThan(50);
    }),
  );

  test(
    "time in the host and in effects isn't counted as Captain's own",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Slow host" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const fake = new FakeHost();
      const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      const slow: WorkerHost = {
        start: async (req) => {
          await sleep(60);
          return fake.start(req);
        },
        observe: async (ws) => {
          await sleep(60);
          return fake.observe(ws);
        },
        stop: (terminal) => fake.stop(terminal),
      };
      const r = await runStep(store, "m", { host: slow, ...fast });
      expect(kinds(r)).toEqual(["claim", "prepare", "startWorker"]);
      expect(r.ms.total).toBeGreaterThanOrEqual(110);
      expect(r.ms.own).toBeLessThan(50);
      expect(r.ms.own).toBeGreaterThan(0);
    }),
  );
});
