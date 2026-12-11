import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { FabricInvocationContext } from "pi-fabric/protocol";
import { createCaptainProvider } from "../src/captain/provider.js";
import { runStep } from "../src/captain/step/runner.js";
import type { CaptainStore } from "../src/captain/store.js";
import { registerCaptainUi } from "../src/tui/captain-ui.js";
import { harness, plan, systemctlCalls } from "./service-harness.js";
import { FakeHost, fast, kinds, withRepo } from "./step-fixtures.js";

interface Dialog {
  asked: { title: string; message: string }[];
  answer: boolean;
}

/** A Fabric call context; with `dialog` it has a UI whose confirm records what it showed. */
function context(cwd: string, dialog?: Dialog): FabricInvocationContext {
  const ext = dialog
    ? {
        hasUI: true,
        ui: {
          confirm: async (title: string, message: string) => {
            dialog.asked.push({ title, message });
            return dialog.answer;
          },
        },
        sessionManager: { getSessionId: () => "s-1" },
      }
    : {};
  return {
    cwd,
    signal: undefined,
    parentToolCallId: "p",
    nestedToolCallId: "n",
    extensionContext: ext as unknown as FabricInvocationContext["extensionContext"],
    update: () => {},
  };
}

interface Started {
  started: boolean;
  code: number;
  refusals: { rule: string; reason: string }[];
  message: string;
  unitPath?: string;
}

function events(store: CaptainStore, kind: string): Record<string, unknown>[] {
  const db = new DatabaseSync(store.dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT payload FROM events WHERE mission_slug = 'm' AND kind = ? ORDER BY rowid")
      .all(kind) as { payload: string }[];
    return rows.map((r) => JSON.parse(r.payload));
  } finally {
    db.close();
  }
}

const CONTROLS = ["start", "pause", "resume", "set_caps"];

describe("captain.start from Pi", () => {
  test(
    "with a UI the confirm dialog shows the exact unit file, and it asks even when yes is passed",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const dialog: Dialog = { asked: [], answer: true };
        const provider = createCaptainProvider({ start: h.deps });
        const r = (await provider.invoke(
          "start",
          { slug: "m", yes: true },
          context(repo, dialog),
        )) as Started;
        expect(r.refusals).toEqual([]);
        expect(r.started).toBe(true);
        expect(dialog.asked).toHaveLength(1);
        const unit = fs.readFileSync(r.unitPath ?? "", "utf8");
        expect(dialog.asked[0]?.message).toContain(unit);
        expect(dialog.asked[0]?.title).toMatch(/^Install and start pi-fabric-captain@.*\.service\?$/);
        expect(systemctlCalls(h).some((c) => c.includes("start") || c.includes("restart"))).toBe(true);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "with a UI, declining the dialog changes nothing",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const dialog: Dialog = { asked: [], answer: false };
        const provider = createCaptainProvider({ start: h.deps });
        const r = (await provider.invoke("start", { slug: "m" }, context(repo, dialog))) as Started;
        expect(r.started).toBe(false);
        expect(r.refusals.map((x) => x.rule)).toEqual(["not-confirmed"]);
        expect(systemctlCalls(h)).toEqual([]);
        expect(fs.existsSync(h.deps.paths.unitDir)).toBe(false);
        expect(fs.existsSync(h.deps.paths.releasesRoot)).toBe(false);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "with no UI the first start needs yes: true, then starts",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const provider = createCaptainProvider({ start: h.deps });
        const no = (await provider.invoke("start", { slug: "m" }, context(repo))) as Started;
        expect(no.started).toBe(false);
        expect(no.code).toBe(1);
        expect(no.message).toContain("not-confirmed: a non-interactive start needs yes: true");
        expect(systemctlCalls(h)).toEqual([]);
        expect(fs.existsSync(h.deps.paths.unitDir)).toBe(false);
        const yes = (await provider.invoke("start", { slug: "m", yes: true }, context(repo))) as Started;
        expect(yes.started).toBe(true);
        expect(yes.code).toBe(0);
        expect(fs.existsSync(yes.unitPath ?? "")).toBe(true);
        expect(systemctlCalls(h).some((c) => c.includes("start") || c.includes("restart"))).toBe(true);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "a refused start surfaces its pre-flight reason and asks nothing",
    withRepo(async (repo, store) => {
      plan(store, { tokens: null });
      const h = harness();
      try {
        const dialog: Dialog = { asked: [], answer: true };
        const provider = createCaptainProvider({ start: h.deps });
        const r = (await provider.invoke("start", { slug: "m" }, context(repo, dialog))) as Started;
        expect(r.started).toBe(false);
        expect(r.code).toBe(1);
        expect(r.refusals.map((x) => x.rule)).toContain("caps-unset");
        expect(r.message).toContain("caps-unset: mission m needs a token cap and a minute cap");
        expect(dialog.asked).toEqual([]);
        expect(systemctlCalls(h)).toEqual([]);
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "/captain start uses the session's confirm dialog, and with no UI needs --yes",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
        const fakePi = {
          registerCommand(_name: string, opts: { handler: typeof handler }) {
            handler = opts.handler;
          },
        } as unknown as ExtensionAPI;
        registerCaptainUi(fakePi, undefined, h.deps);
        const notes: { text: string; level: string }[] = [];
        const asked: string[] = [];
        const ctx = (hasUI: boolean) =>
          ({
            cwd: repo,
            hasUI,
            ui: {
              notify: (text: string, level: string) => notes.push({ text, level }),
              confirm: async (_t: string, message: string) => {
                asked.push(message);
                return true;
              },
            },
          }) as unknown as ExtensionCommandContext;
        await handler?.("start m", ctx(false));
        expect(notes.at(-1)?.level).toBe("error");
        expect(notes.at(-1)?.text).toContain("needs --yes");
        expect(asked).toEqual([]);
        await handler?.("start m", ctx(true));
        expect(asked).toHaveLength(1);
        expect(notes.at(-1)).toMatchObject({ level: "info" });
        expect(notes.at(-1)?.text).toContain("started pi-fabric-captain@");
      } finally {
        h.cleanup();
      }
    }),
  );
});

describe("captain.pause, captain.resume and captain.set_caps from Pi", () => {
  test("ADR 0001: every control action works from Pi; loop actions stay refused", async () => {
    const provider = createCaptainProvider();
    const names = (await provider.list({}, context("/"))).map((a) => a.name);
    for (const action of CONTROLS) {
      expect(names).toContain(action);
      expect(await provider.describe(action, context("/"))).toBeDefined();
      expect(provider.notPermitted(action)).toBeUndefined();
    }
    for (const action of ["slice_claim", "integrate"]) {
      expect(provider.notPermitted(action)).toContain("only by the Captain service");
      await expect(provider.invoke(action, { slug: "m" }, context("/"))).rejects.toThrow(
        "only by the Captain service",
      );
    }
  });

  test(
    "pause records who and why, and the service starts nothing; resume lets the next step claim",
    withRepo(async (repo, store) => {
      plan(store);
      const provider = createCaptainProvider();
      const ctx = context(repo, { asked: [], answer: true });
      const p = (await provider.invoke("pause", { slug: "m", reason: "lunch" }, ctx)) as { paused: boolean };
      expect(p.paused).toBe(true);
      expect(store.getMission("m")?.status).toBe("paused");
      expect(store.meter.lastPause("m")).toMatchObject({
        cause: "pi",
        reason: "Paused from Pi by pi session s-1: lunch",
      });
      expect(events(store, "mission.paused")).toEqual([
        expect.objectContaining({
          cause: "pi",
          by: "pi session s-1",
          reason: expect.stringContaining("lunch"),
        }),
      ]);
      // Pausing again is a no-op that says so.
      const again = (await provider.invoke("pause", { slug: "m" }, ctx)) as { paused: boolean };
      expect(again.paused).toBe(false);

      const host = new FakeHost();
      const idle = await runStep(store, "m", { host, ...fast });
      expect(kinds(idle)).not.toContain("claim");
      expect(host.started).toEqual([]);

      const r = (await provider.invoke("resume", { slug: "m", reason: "back" }, ctx)) as { resumed: boolean };
      expect(r.resumed).toBe(true);
      expect(store.getMission("m")?.status).toBe("active");
      expect(events(store, "mission.resumed")).toEqual([
        expect.objectContaining({ by: "pi session s-1", reason: "back", pausedFor: "pi" }),
      ]);
      const step = await runStep(store, "m", { host, ...fast });
      expect(kinds(step)).toContain("claim");
      expect(host.started.map((s) => s.role)).toEqual(["builder"]);
      const twice = (await provider.invoke("resume", { slug: "m" }, ctx)) as { resumed: boolean };
      expect(twice.resumed).toBe(false);
    }),
  );

  test(
    "resume with a cap still reached: the next step pauses it again for the caps",
    withRepo(async (repo, store) => {
      plan(store, { tokens: 100 });
      store.addSpend("m", { tokens: 100 });
      const provider = createCaptainProvider();
      const ctx = context(repo);
      await provider.invoke("pause", { slug: "m" }, ctx);
      await provider.invoke("resume", { slug: "m" }, ctx);
      const host = new FakeHost();
      const step = await runStep(store, "m", { host, ...fast });
      expect(kinds(step)).toContain("pause");
      expect(host.started).toEqual([]);
      expect(store.getMission("m")?.status).toBe("paused");
      expect(store.meter.lastPause("m")).toMatchObject({
        cause: "caps",
        reason: "Cap reached: tokens 100/100",
      });
    }),
  );

  test(
    "set_caps raises a cap and records it; raise then resume clears a cap pause",
    withRepo(async (repo, store) => {
      plan(store, { tokens: 100 });
      store.addSpend("m", { tokens: 100 });
      const host = new FakeHost();
      await runStep(store, "m", { host, ...fast });
      expect(store.getMission("m")?.status).toBe("paused");
      const provider = createCaptainProvider();
      const ctx = context(repo, { asked: [], answer: true });
      const set = (await provider.invoke("set_caps", { slug: "m", tokenCap: 500, dollarCap: 1.5 }, ctx)) as {
        message: string;
      };
      expect(set.message).toContain("still paused");
      expect(store.getMission("m")?.caps).toMatchObject({ tokens: 500, minutes: 60, dollarCents: 150 });
      expect(events(store, "mission.caps")).toEqual([
        {
          by: "pi session s-1",
          at: expect.any(Number),
          before: { tokens: 100, minutes: 60, dollarCents: null },
          after: { tokens: 500, minutes: 60, dollarCents: 150 },
        },
      ]);
      expect(store.getMission("m")?.status).toBe("paused");
      await provider.invoke("resume", { slug: "m" }, ctx);
      const step = await runStep(store, "m", { host, ...fast });
      expect(kinds(step)).not.toContain("pause");
      expect(kinds(step)).toContain("claim");
    }),
  );

  test(
    "set_caps keeps the token and minute caps set, and needs a cap to change",
    withRepo(async (repo, store) => {
      plan(store);
      const provider = createCaptainProvider();
      const ctx = context(repo);
      await expect(provider.invoke("set_caps", { slug: "m", tokenCap: 0 }, ctx)).rejects.toThrow(
        "caps.tokens must stay set",
      );
      await expect(provider.invoke("set_caps", { slug: "m", minuteCap: null }, ctx)).rejects.toThrow(
        "caps.minutes must stay set",
      );
      await expect(provider.invoke("set_caps", { slug: "m" }, ctx)).rejects.toThrow("needs tokenCap");
      expect(store.getMission("m")?.caps).toMatchObject({ tokens: 1000, minutes: 60 });
      expect(events(store, "mission.caps")).toEqual([]);
    }),
  );

  test(
    "/captain pause and /captain resume record the session",
    withRepo(async (repo, store) => {
      plan(store);
      let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
      const fakePi = {
        registerCommand(_name: string, opts: { handler: typeof handler }) {
          handler = opts.handler;
        },
      } as unknown as ExtensionAPI;
      registerCaptainUi(fakePi);
      const notes: string[] = [];
      const ctx = {
        cwd: repo,
        hasUI: true,
        sessionManager: { getSessionId: () => "s-2" },
        ui: { notify: (text: string) => notes.push(text) },
      } as unknown as ExtensionCommandContext;
      await handler?.("pause m out for a bit", ctx);
      expect(store.getMission("m")?.status).toBe("paused");
      expect(store.meter.lastPause("m")?.reason).toBe("Paused from Pi by pi session s-2: out for a bit");
      await handler?.("resume m", ctx);
      expect(store.getMission("m")?.status).toBe("active");
      expect(notes[1]).toContain("resumed m");
    }),
  );
});
