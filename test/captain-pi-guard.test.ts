import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FabricInvocationContext } from "pi-fabric/protocol";
import { MAX_NAT } from "../src/captain/kernel.js";
import { createCaptainProvider } from "../src/captain/provider.js";
import { runStep } from "../src/captain/step/runner.js";
import type { Observation } from "../src/captain/step/types.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { WorkerRecord } from "../src/captain/types.js";
import { harness, plan, systemctlCalls } from "./service-harness.js";
import { FakeHost, fast, initGitRepo, withRepo } from "./step-fixtures.js";

const context = (cwd: string): FabricInvocationContext => ({
  cwd,
  signal: undefined,
  parentToolCallId: "p",
  nestedToolCallId: "n",
  extensionContext: {} as FabricInvocationContext["extensionContext"],
  update: () => {},
});

function count(store: CaptainStore, kind: string): number {
  const db = new DatabaseSync(store.dbPath, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE mission_slug = 'm' AND kind = ?")
      .get(kind) as { n: number };
    return Number(row.n);
  } finally {
    db.close();
  }
}

function setStatus(store: CaptainStore, status: string): void {
  const db = new DatabaseSync(store.dbPath);
  try {
    db.prepare("UPDATE missions SET status = ? WHERE slug = 'm'").run(status);
  } finally {
    db.close();
  }
}

/** A host that pauses the mission from Pi inside `observe`: after the step's snapshot, before its effects. */
class PausingHost extends FakeHost {
  pauseNext = false;
  constructor(private readonly store: CaptainStore) {
    super();
  }
  override async observe(workers: readonly WorkerRecord[]): Promise<Observation[]> {
    if (this.pauseNext) {
      this.pauseNext = false;
      this.store.meter.pause("m", "pi", "Paused from Pi mid-step", Date.now(), "test");
    }
    return super.observe(workers);
  }
}

const refusals = (r: Awaited<ReturnType<typeof runStep>>, kind: string) =>
  r.applied.filter((a) => a.effect.kind === kind).map((a) => a.result);

describe("a pause from Pi that lands mid-step", () => {
  test(
    "a pause between the snapshot and the claim leaves the slice unclaimed and starts no worker",
    withRepo(async (_repo, store) => {
      plan(store);
      const host = new PausingHost(store);
      host.pauseNext = true;
      const r = await runStep(store, "m", { host, ...fast });
      expect(refusals(r, "claim")).toEqual([
        { ok: false, reason: "Mission m is paused, not active: no slice is claimed" },
      ]);
      expect(store.getSlice("m", "a")?.status).toBe("pending");
      expect(host.started).toEqual([]);
      expect(store.listUnsettledWorkers("m")).toEqual([]);
      expect(store.getMission("m")?.status).toBe("paused");
    }),
  );

  test(
    "a pause between the snapshot and a reviewer's start records and starts no reviewer",
    withRepo(async (_repo, store) => {
      plan(store);
      const host = new PausingHost(store);
      for (let i = 0; i < 10; i += 1) {
        const s = store.getSlice("m", "a");
        if (s?.status === "completed" && s.verifyReceipt?.passed) break;
        await runStep(store, "m", { host, ...fast });
      }
      expect(store.getSlice("m", "a")?.verifyReceipt?.passed).toBe(true);
      expect(host.started.map((s) => s.role)).toEqual(["builder"]);
      host.pauseNext = true;
      const r = await runStep(store, "m", { host, ...fast });
      const starts = refusals(r, "startWorker");
      expect(starts.length).toBeGreaterThan(0);
      for (const s of starts)
        expect(s).toEqual({ ok: false, reason: "Mission m is paused, not active: no worker starts" });
      expect(host.started.map((s) => s.role)).toEqual(["builder"]);
      expect(store.listUnsettledWorkers("m")).toEqual([]);
    }),
  );
});

const CONTROLS: [string, Record<string, unknown>][] = [
  ["start", { slug: "m", yes: true }],
  ["pause", { slug: "m" }],
  ["resume", { slug: "m" }],
  ["set_caps", { slug: "m", tokenCap: 5000 }],
];

describe("who may call Captain's controls", () => {
  test(
    "a caller whose cwd is under the Captain spawn fence is refused every control action",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const fenced = path.join(repo, ".pi", "captains", "m", "worktrees", "a");
        fs.mkdirSync(fenced, { recursive: true });
        const provider = createCaptainProvider({ start: h.deps });
        for (const [action, args] of CONTROLS) {
          await expect(provider.invoke(action, args, context(fenced))).rejects.toThrow(
            "Captain controls are refused inside a Captain mission folder",
          );
          // Pointing at the main repo doesn't help.
          await expect(provider.invoke(action, { ...args, repoRoot: repo }, context(fenced))).rejects.toThrow(
            "refused inside a Captain mission folder",
          );
        }
        expect(systemctlCalls(h)).toEqual([]);
        expect(store.getMission("m")?.status).toBe("active");
        expect(store.getMission("m")?.caps.tokens).toBe(1000);
        expect(count(store, "mission.paused") + count(store, "mission.caps")).toBe(0);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "a repoRoot that is not the caller's own repo is refused every control action",
    withRepo(async (repo, store) => {
      plan(store);
      const other = initGitRepo();
      const h = harness();
      try {
        const provider = createCaptainProvider({ start: h.deps });
        for (const [action, args] of CONTROLS) {
          await expect(provider.invoke(action, { ...args, repoRoot: repo }, context(other))).rejects.toThrow(
            "is not this session's repo",
          );
        }
        expect(systemctlCalls(h)).toEqual([]);
        expect(store.getMission("m")?.status).toBe("active");
        expect(count(store, "mission.paused") + count(store, "mission.caps")).toBe(0);
        // The caller's own repo, from a subdirectory, passes and acts on the repo root.
        const sub = path.join(repo, "docs");
        fs.mkdirSync(sub);
        const p = (await provider.invoke("pause", { slug: "m" }, context(sub))) as { paused: boolean };
        expect(p.paused).toBe(true);
        expect(fs.existsSync(path.join(sub, ".pi"))).toBe(false);
      } finally {
        h.cleanup();
        fs.rmSync(other, { recursive: true, force: true });
      }
    }),
  );

  test("pause, resume and set_caps never create a store in a repo that has none", async () => {
    const repo = initGitRepo();
    try {
      const provider = createCaptainProvider();
      for (const [action, args] of CONTROLS.slice(1)) {
        await expect(provider.invoke(action, args, context(repo))).rejects.toThrow(
          `No Captain store in ${fs.realpathSync(repo)}`,
        );
      }
      expect(fs.existsSync(path.join(repo, ".pi"))).toBe(false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("set_caps refusals", () => {
  for (const status of ["completed", "aborted"]) {
    test(
      `mission status ${status}: its caps can't change`,
      withRepo(async (repo, store) => {
        plan(store);
        setStatus(store, status);
        const provider = createCaptainProvider();
        await expect(
          provider.invoke("set_caps", { slug: "m", tokenCap: 5000 }, context(repo)),
        ).rejects.toThrow(`mission m is ${status}; its caps can't change`);
        expect(store.getMission("m")?.caps.tokens).toBe(1000);
        expect(count(store, "mission.caps")).toBe(0);
      }),
    );
  }

  // Each bad value and the refusal that names it (`wholeNumber` in caps.ts, or set_caps' own dollar check).
  const whole = (key: string) => `caps.${key} must be a whole number from 0 to ${MAX_NAT}`;
  const bad: [string, unknown, string][] = [
    ["tokenCap", Number.NaN, whole("tokens")],
    ["tokenCap", 1.5, whole("tokens")],
    ["tokenCap", MAX_NAT + 1, whole("tokens")],
    ["minuteCap", Number.NaN, whole("minutes")],
    ["minuteCap", 2.5, whole("minutes")],
    ["minuteCap", MAX_NAT + 1, whole("minutes")],
    ["dollarCap", Number.NaN, whole("dollarCents")],
    ["dollarCap", -0.004, "dollarCap must be at least 0"],
    ["dollarCap", -1, "dollarCap must be at least 0"],
  ];
  test(
    "NaN, fractional, past-MAX_NAT and negative caps are refused and change nothing",
    withRepo(async (repo, store) => {
      plan(store);
      const provider = createCaptainProvider();
      const before = store.getMission("m")?.caps;
      for (const [key, value, refusal] of bad) {
        let error = "accepted";
        try {
          await provider.invoke("set_caps", { slug: "m", [key]: value }, context(repo));
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
        }
        expect({ key, value, error }).toEqual({ key, value, error: expect.stringContaining(refusal) });
      }
      expect(store.getMission("m")?.caps).toEqual(before as NonNullable<typeof before>);
      expect(count(store, "mission.caps")).toBe(0);
    }),
  );
});
