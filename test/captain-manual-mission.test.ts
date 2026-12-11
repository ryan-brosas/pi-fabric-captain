import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { answerCard } from "../src/captain/cards.js";
import { readWriter } from "../src/captain/merge-writer.js";
import type { CommandRunner } from "../src/captain/service/exec.js";
import {
  driveRepo,
  repoMissions,
  serviceDrive,
  unfinishedMissions,
} from "../src/captain/service/lifecycle.js";
import { startMission } from "../src/captain/service/start.js";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { systemdWake } from "../src/captain/service/wake.js";
import { runMission } from "../src/captain/step/drive.js";
import type { CaptainStore } from "../src/captain/store.js";
import { main } from "./cli-harness.js";
import { type Child, end, endAll, holding, missions, settle, start, until } from "./driver-lock-harness.js";
import { harness, plan } from "./service-harness.js";
import { commitFile, FakeHost, fast, markStarted, withRepo } from "./step-fixtures.js";

const UNIT = "pi-fabric-captain@test.service";
const CHILD = path.join(import.meta.dir, "fixtures", "driver-child.ts");
const NO_ENV_FILE = path.join(os.tmpdir(), `captain-manual-no-env-${process.pid}`, "env");
const quiet: CommandRunner = () => ({ status: 0, stdout: "", stderr: "" });
const statuses = (store: CaptainStore, slug: string) => store.listSlices(slug).map((s) => s.status);
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

afterEach(endAll);

function plan2(store: CaptainStore): void {
  store.initMission({ slug: "k", goal: "k", caps: { tokens: 1000, minutes: 60 } });
  store.addSlice({ missionSlug: "k", id: "k1", title: "K", scopeGlobs: ["k/**"] });
}

/** One count from the store's file, read on its own connection. */
function count(store: CaptainStore, sql: string): number {
  const db = new DatabaseSync(store.dbPath, { readOnly: true });
  try {
    return Number((db.prepare(sql).get() as { n: number }).n);
  } finally {
    db.close();
  }
}
const marks = (store: CaptainStore) =>
  count(store, "SELECT count(*) AS n FROM events WHERE kind = 'mission.manual'");

/** A manual `run <repo> m` whose builder of slice a hangs, ended unfinished (as by a failure or Ctrl-C). */
async function manualRun(
  repo: string,
  host: FakeHost,
  errs: string[] = [],
  out: string[] = [],
): Promise<number> {
  return main(["run", repo, "m"], {
    host,
    envFile: NO_ENV_FILE,
    out: (l) => out.push(l),
    err: (l) => errs.push(l),
    wait: async () => {
      throw new Error("interrupted");
    },
  });
}

/** Effect lines plus waits a `unitRun` may take; every test here needs far fewer (n4). */
const UNIT_RUN_BOUND = 500;

/**
 * `run --unit` over the repo, bounded: a drive still going after UNIT_RUN_BOUND effect lines and waits
 * fails with that message instead of hanging (its waits resolve at once, so a test timeout never fires).
 */
async function unitRun(repo: string, host: FakeHost, lines: string[] = []): Promise<number> {
  let ticks = 0;
  const over = new Error(
    `unitRun: the unit still drove after ${UNIT_RUN_BOUND} effect lines and waits; does a watched mission start work?`,
  );
  const tick = () => {
    ticks += 1;
    if (ticks > UNIT_RUN_BOUND) throw over;
  };
  const code = await main(["run", "--unit", UNIT, repo], {
    host,
    run: quiet,
    envFile: NO_ENV_FILE,
    wait: async () => tick(),
    out: (l) => {
      tick();
      lines.push(l);
    },
    err: (l) => lines.push(l),
  });
  if (ticks > UNIT_RUN_BOUND) throw over;
  return code;
}

/** Finishes a hanging builder as its agent would: commits its file and writes its report with its token. */
function finishBuilder(host: FakeHost, sliceId: string): void {
  const req = host.started.find((r) => r.sliceId === sliceId && r.role === "builder");
  if (!req) throw new Error(`no builder for ${sliceId}`);
  commitFile(req.cwd, `${sliceId}/file.txt`, `${sliceId}\n`);
  const token = /"token":"([0-9a-f]+)"/.exec(req.prompt)?.[1];
  fs.writeFileSync(req.reportPath, JSON.stringify({ status: "completed", summary: "done", token }), "utf8");
}

/** systemdWake over an installed current unit, systemctl stubbed. */
function unitWake() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-manual-wake-"));
  const run: CommandRunner = (file) => ({
    status: 0,
    stdout: file === "systemd-escape" ? `${UNIT}\n` : "",
    stderr: "",
  });
  fs.writeFileSync(path.join(dir, UNIT), `ExecStart="/n" "/cli.js" "run" "--unit" "${UNIT}" "/r"\n`);
  const wake = systemdWake({
    run,
    paths: { unitDir: dir, envFile: path.join(dir, "env"), releasesRoot: dir },
  });
  return { wake, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe("Q50: a mission run by hand stays yours until start", () => {
  test(
    "start after a manual run hands the mission to the service, which drives it to the end",
    withRepo(async (repo, store) => {
      plan(store);
      const host = new FakeHost({ a: { hang: true } });
      const errs: string[] = [];
      expect(await manualRun(repo, host, errs)).toBe(RUN_EXIT.error);
      expect(store.meter.manualMissions()).toEqual(new Set(["m"]));
      expect(store.meter.startedMissions().has("m")).toBe(false);
      expect(serviceDrive(store, "m")).toBe("manual");
      expect(unfinishedMissions(store)).toEqual([]);
      // Its live builder is watched only; the next driver acts on it.
      expect(repoMissions(store)).toEqual(["m"]);
      const h = harness();
      try {
        expect((await startMission(repo, "m", h.deps)).code).toBe(0);
      } finally {
        h.cleanup();
      }
      expect(store.meter.manualMissions()).toEqual(new Set());
      expect(serviceDrive(store, "m")).toBe("drives");
      expect(unfinishedMissions(store)).toEqual(["m"]);
      finishBuilder(host, "a");
      const lines: string[] = [];
      expect(await unitRun(repo, host, lines)).toBe(RUN_EXIT.merged);
      expect(statuses(store, "m")).toEqual(["integrated"]);
      expect(lines).toContain("mission m: 1 integrated");
    }),
    60_000,
  );

  test(
    "a manual run of a mission the service drives writes no mark, and the service drives it after",
    withRepo(async (repo, store) => {
      plan(store);
      markStarted(store, "m");
      const host = new FakeHost({ a: { hang: true } });
      const errs: string[] = [];
      const out: string[] = [];
      expect(await manualRun(repo, host, errs, out)).toBe(RUN_EXIT.error);
      // N4's note is on stdout: neither stream says a started mission is yours.
      expect(errs).toEqual(["run m failed: interrupted"]);
      expect(out.join("\n")).not.toContain("run by hand");
      expect(errs.join("\n")).not.toContain("run by hand");
      expect(store.meter.manualMissions()).toEqual(new Set());
      expect(marks(store)).toBe(0);
      expect(serviceDrive(store, "m")).toBe("drives");
      finishBuilder(host, "a");
      expect(await unitRun(repo, host)).toBe(RUN_EXIT.merged);
      expect(statuses(store, "m")).toEqual(["integrated"]);
    }),
    60_000,
  );

  test(
    "a 4.5a-style mission (worker records, no mark) still counts: a manual run of it writes no mark",
    withRepo(async (repo, store) => {
      plan(store);
      const host = new FakeHost({ a: { hang: true } });
      // A worker record from an older driver (a library runMission writes no mark), and no mission.started.
      await runMission(store, "m", { host, ...fast, maxSteps: 1, wait: async () => {} }).catch(() => {});
      expect(store.listUnsettledWorkers("m").length).toBe(1);
      expect(store.meter.startedMissions().has("m")).toBe(true);
      const errs: string[] = [];
      const out: string[] = [];
      expect(await manualRun(repo, host, errs, out)).toBe(RUN_EXIT.error);
      expect(errs).toEqual(["run m failed: interrupted"]);
      expect(out.join("\n")).not.toContain("run by hand");
      expect(marks(store)).toBe(0);
      expect(serviceDrive(store, "m")).toBe("drives");
    }),
    60_000,
  );

  test(
    "a manual run that ends with its mission unfinished says it stays yours, just before where it stands",
    withRepo(async (repo, store) => {
      plan(store);
      const lines: string[] = [];
      const code = await main(["run", repo, "m"], {
        host: new FakeHost({ a: { builder: "failed" } }),
        envFile: NO_ENV_FILE,
        out: (l) => lines.push(l),
        err: (l) => lines.push(l),
        wait: async () => {},
      });
      expect(code).toBe(RUN_EXIT.blocked);
      const note = `m is run by hand, so it stays yours: the service drives it only after pi-fabric-captain start ${path.resolve(repo)} m`;
      expect(lines[lines.indexOf("mission m: 1 blocked") - 1]).toBe(note);
      expect(serviceDrive(store, "m")).toBe("manual");
      // N4: a run that ends with an error says so too, on stdout, so stderr keeps only the error.
      store.initMission({ slug: "e", goal: "e", caps: { tokens: 1000, minutes: 60 } });
      store.addSlice({ missionSlug: "e", id: "e1", title: "E", scopeGlobs: ["e/**"] });
      const out: string[] = [];
      const errs: string[] = [];
      const failed = await main(["run", repo, "e"], {
        host: new FakeHost({ e1: { hang: true } }),
        envFile: NO_ENV_FILE,
        out: (l) => out.push(l),
        err: (l) => errs.push(l),
        wait: async () => {
          throw new Error("interrupted");
        },
      });
      expect(failed).toBe(RUN_EXIT.error);
      expect(errs).toEqual(["run e failed: interrupted"]);
      expect(out.at(-1)).toBe(
        `e is run by hand, so it stays yours: the service drives it only after pi-fabric-captain start ${path.resolve(repo)} e`,
      );
      // A run that finishes the mission says nothing of the kind.
      plan2(store);
      const done: string[] = [];
      await main(["run", repo, "k"], {
        host: new FakeHost(),
        envFile: NO_ENV_FILE,
        out: (l) => done.push(l),
        err: (l) => done.push(l),
        wait: async () => {},
      });
      expect(done.at(-1)).toBe("mission k: 1 integrated");
      expect(done.join("\n")).not.toContain("run by hand");
    }),
    60_000,
  );

  test(
    "markManual writes the mark only when the mission doesn't count for the service and has none",
    withRepo(async (_repo, store) => {
      plan(store);
      store.initMission({ slug: "s", goal: "started" });
      markStarted(store, "s");
      store.initMission({ slug: "w", goal: "4.5a, a worker record" });
      store.addSlice({ missionSlug: "w", id: "x", title: "X", scopeGlobs: ["x/**"] });
      await runMission(store, "w", {
        host: new FakeHost({ x: { hang: true } }),
        ...fast,
        maxSteps: 1,
        wait: async () => {},
      }).catch(() => {});
      expect(store.meter.markManual("s", { pid: 1, at: 1 })).toBe(false);
      expect(store.meter.markManual("w", { pid: 1, at: 1 })).toBe(false);
      expect(marks(store)).toBe(0);
      expect(store.meter.markManual("m", { pid: 1, at: 1 })).toBe(true);
      expect(store.meter.markManual("m", { pid: 1, at: 2 })).toBe(false);
      expect(marks(store)).toBe(1);
      expect(store.meter.startedMissions()).toEqual(new Set(["s", "w"]));
      expect(store.meter.manualMissions()).toEqual(new Set(["m"]));
    }),
    60_000,
  );

  test(
    "the unit only watches a manual mission's live worker: metered, held to its caps (pause, then stop at cap + grace), nothing starts",
    withRepo(async (repo, store) => {
      plan(store, { minutes: 1 });
      const host = new FakeHost({ a: { hang: true } });
      expect(await manualRun(repo, host)).toBe(RUN_EXIT.error);
      // N1: a pending slice with no deps, added after the run (as by slice_add): watch mode must not start it.
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const [w] = store.listUnsettledWorkers("m");
      if (!w) throw new Error("expected the manual builder");
      const startedBefore = host.started.length;
      let clock = w.startedAt;
      const kinds: string[] = [];
      const ofB: string[] = [];
      const drive = driveRepo(store, {
        ...fast,
        host,
        now: () => clock,
        wait: async () => {
          clock += 30_000;
        },
        unit: UNIT,
        run: quiet,
        out: () => {},
        err: () => {},
        onStep: (r) => {
          kinds.push(...r.applied.map((a) => a.effect.kind));
          for (const a of r.applied)
            if ("sliceId" in a.effect && a.effect.sliceId === "b") ofB.push(a.effect.kind);
        },
      });
      // Checked before the drive's own result, so a watch step that starts workers fails here, not on a loop.
      const code = await drive.catch((e: unknown) => e);
      expect(host.started.length).toBe(startedBefore);
      expect(ofB).not.toContain("claim");
      expect(ofB).toEqual([]);
      expect(code).toBe(RUN_EXIT.merged);
      expect(new Set(kinds)).toEqual(new Set(["meter", "pause", "stopWorker"]));
      expect(host.stopped.length).toBe(1);
      const seconds = store.meter.charged("m")[w.id]?.seconds ?? 0;
      // cap 60 s + 10% grace + one observation (30 s).
      expect(seconds).toBeGreaterThan(60);
      expect(seconds).toBeLessThanOrEqual(66 + 30);
      expect(store.getMission("m")?.status).toBe("paused");
      expect(statuses(store, "m")).toEqual(["in_progress", "pending"]);
      expect(serviceDrive(store, "m")).toBe("manual");
    }),
    60_000,
  );

  test(
    "the unit applies no card answer of a manual mission it watches: the answer waits for the next driver",
    withRepo(async (repo, store) => {
      plan(store);
      const host = new FakeHost({ a: { hang: true } });
      expect(await manualRun(repo, host)).toBe(RUN_EXIT.error);
      expect(store.meter.pause("m", "caps", "Cap reached: test", Date.now())).toBe(true);
      const card = store.cards.forPause("m");
      if (!card) throw new Error("expected the pause card");
      const answered = answerCard(store, {
        slug: "m",
        cardId: card.id,
        option: "resume",
        answeredBy: "me",
        via: "cli",
      });
      expect(answered.ok).toBe(true);
      let waits = 0;
      let steps = 0;
      const kinds: string[] = [];
      const run = driveRepo(store, {
        ...fast,
        host,
        unit: UNIT,
        run: quiet,
        out: () => {},
        err: () => {},
        onStep: (r) => {
          steps += 1;
          kinds.push(...r.applied.map((a) => a.effect.kind));
        },
        wait: async () => {
          waits += 1;
          if (waits >= 2) throw new Error("enough");
        },
      });
      await expect(run).rejects.toThrow("enough");
      expect(kinds).not.toContain("applyAnswer");
      expect(steps).toBe(2);
      expect(store.getMission("m")?.status).toBe("paused");
      expect(store.cards.get("m", card.id)?.appliedAt).toBeNull();
    }),
    60_000,
  );

  test(
    "a Ctrl-C'd manual run's live worker: the unit settles and meters it, starts and merges nothing, and leaves its result to the next driver",
    withRepo(async (repo, store) => {
      missions(store);
      const done = path.join(repo, ".adopt-done");
      let holder: Child | undefined;
      let unit: Child | undefined;
      const w = unitWake();
      try {
        holder = await holding(repo);
        // While the run lives it drives m, and m stays yours after it.
        expect(w.wake(repo, "m", serviceDrive(store, "m")).reason).toBe(
          `started ${UNIT} (a no-op if it was running); the manual run (pid ${holder.pid}) drives m now and picks this up itself; it stays yours when that run ends: run start m to have the service drive it`,
        );
        unit = start(process.execPath, [CHILD, "unit", repo], {
          CAPTAIN_TEST_PLANS: "{}",
          CAPTAIN_TEST_ADOPT: done,
        });
        await until("the unit's waiting line", () =>
          (unit as Child).out().includes("waiting for the Captain"),
        );
        holder.proc.kill("SIGINT");
        expect((await holder.exit).signal).toBe("SIGINT");
        expect(w.wake(repo, "m", serviceDrive(store, "m")).reason).toBe(
          `started ${UNIT} (a no-op if it was running); run start m to have the service drive it`,
        );
        const [worker] = store.listUnsettledWorkers("m");
        if (!worker) throw new Error("expected the manual builder still running");
        const before = store.meter.charged("m")[worker.id]?.seconds ?? 0;
        await until("the unit to meter m", () => /\bm step \d+ meter a /.test((unit as Child).out()));
        await until("a later charge", () => (store.meter.charged("m")[worker.id]?.seconds ?? 0) > before);
        await settle(200);
        fs.writeFileSync(done, "");
        await until("the unit's end", () => (unit as Child).out().includes("no unfinished missions left"));
        expect(await unit.exit).toEqual({ code: 0, signal: null });
        const text = unit.out();
        // 4.6: no verify, so no proof check and no proof-base checkout, for a watched mission.
        const mission = store.getMission("m");
        if (!mission) throw new Error("no mission m");
        expect(store.listSlices("m")[0]?.verifyReceipt).toBeNull();
        expect(fs.existsSync(path.join(mission.driveDir, "proof-base"))).toBe(false);
        const artifacts = path.join(mission.driveDir, "artifacts");
        const logs = fs.existsSync(artifacts) ? fs.readdirSync(artifacts) : [];
        expect(logs.filter((n) => /^a-(verify|proof)/.test(n))).toEqual([]);
        expect(text).toMatch(/\bm step \d+ settle a builder completed /);
        expect(text).not.toMatch(
          /\bm step \d+ (claim|prepare|startWorker|complete|verify|merge|fail|escalate) /,
        );
        expect(text).not.toMatch(/^mission m: /m);
        expect(count(store, "SELECT count(*) AS n FROM workers WHERE mission_slug = 'm'")).toBe(1);
        const settled = store.getWorker(worker.id);
        expect(settled?.outcome).toBe("completed");
        // The result waits for the mission's next driver: you, or the service after start.
        expect(settled?.appliedAt).toBeNull();
        expect(statuses(store, "m")).toEqual(["in_progress"]);
        expect(serviceDrive(store, "m")).toBe("manual");
      } finally {
        w.cleanup();
        await end(holder);
        await end(unit);
      }
    }),
    60_000,
  );

  test(
    "N2: a manual mission's half-done merge waits under watch mode, harms no started mission, and start then recovers it",
    withRepo(async (repo, store) => {
      plan(store);
      const host = new FakeHost({ a: { hang: true } });
      expect(await manualRun(repo, host)).toBe(RUN_EXIT.error);
      finishBuilder(host, "a");
      const m = store.getMission("m");
      if (!m) throw new Error("no mission m");
      // A merge of slice a left on m's integration branch by a writer that died before recording it.
      const preHead = git(m.integrationDir, "rev-parse", "HEAD");
      git(m.integrationDir, "checkout", "-q", "-b", "half");
      commitFile(m.integrationDir, "a/half.txt", "half\n");
      const sliceHead = git(m.integrationDir, "rev-parse", "HEAD");
      git(m.integrationDir, "checkout", "-q", m.integrationBranch);
      git(m.integrationDir, "merge", "-q", "--no-ff", "-m", "half", "half");
      const mergeSha = git(m.integrationDir, "rev-parse", "HEAD");
      const dead = { ...readWriter(process.pid), pid: 2_000_000_000 };
      store.merges.begin({ missionSlug: "m", sliceId: "a", preHead, sliceHead, startedAt: 1, writer: dead });
      // A started mission beside it, whose slice has m's scope.
      store.initMission({ slug: "n", goal: "n", caps: { tokens: 1000, minutes: 60 } });
      store.addSlice({ missionSlug: "n", id: "b", title: "B", scopeGlobs: ["a/**"] });
      markStarted(store, "n");
      expect(await unitRun(repo, host)).toBe(RUN_EXIT.merged);
      expect(statuses(store, "n")).toEqual(["integrated"]);
      // Watch mode recovers no merge: m's half-done merge and its row wait for m's next driver.
      expect(store.merges.list("m").length).toBe(1);
      expect(git(m.integrationDir, "rev-parse", "HEAD")).toBe(mergeSha);
      expect(statuses(store, "m")).toEqual(["in_progress"]);
      const h = harness();
      try {
        expect((await startMission(repo, "m", h.deps)).code).toBe(0);
      } finally {
        h.cleanup();
      }
      expect(await unitRun(repo, host)).toBe(RUN_EXIT.merged);
      expect(store.merges.list("m").length).toBe(0);
      expect(statuses(store, "m")).toEqual(["integrated"]);
      // The half-done merge commit is on the integration branch no more (exit 1: not an ancestor).
      const onBranch = spawnSync("git", ["merge-base", "--is-ancestor", mergeSha, m.integrationBranch], {
        cwd: m.integrationDir,
      });
      expect(onBranch.status).toBe(1);
    }),
    60_000,
  );

  test(
    "N5: beside a live manual run of the same mission, a done or ended mission's note says only that nothing is left",
    withRepo(async (repo, store) => {
      missions(store);
      const w = unitWake();
      let holder: Child | undefined;
      try {
        holder = await holding(repo);
        const note = (drive: Parameters<typeof w.wake>[2]) => w.wake(repo, "m", drive).reason;
        const started = `started ${UNIT} (a no-op if it was running)`;
        expect(note("done")).toBe(
          `${started}; every slice of m is done, so the service has nothing left to drive`,
        );
        expect(note("ended")).toBe(
          `${started}; mission m has ended, so the service has nothing left to drive`,
        );
        // A started mission keeps its note: the run drives it now, and the service waits.
        expect(note("drives")).toBe(
          `${started}; the manual run (pid ${holder.pid}) drives m now and picks this up itself, and the service waits until it ends`,
        );
      } finally {
        w.cleanup();
        await end(holder);
      }
    }),
    60_000,
  );
});
