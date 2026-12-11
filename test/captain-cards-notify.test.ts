import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { FabricInvocationContext } from "pi-fabric/protocol";
import { commandNotifier, NOTIFY_ENV } from "../src/captain/notify.js";
import { createCaptainProvider } from "../src/captain/provider.js";
import type { CommandRunner } from "../src/captain/service/exec.js";
import { systemdWake, type WakeResult } from "../src/captain/service/wake.js";
import { runMission } from "../src/captain/step/drive.js";
import { runStep } from "../src/captain/step/runner.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { DecisionCard, MissionRecord } from "../src/captain/types.js";
import { registerCaptainUi } from "../src/tui/captain-ui.js";
import { main } from "./cli-harness.js";
import { FakeHost, fast, withRepo } from "./step-fixtures.js";

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

/** A fake program in `dir` that runs `body` under /bin/sh. */
function tool(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

/** A fake that writes each of its arguments on its own line to `log`. */
const recorder = (dir: string, name: string, log: string) =>
  tool(
    dir,
    name,
    `for a in "$@"; do printf '%s\\n' "$a"; done >> '${log}'; printf -- '--end--\\n' >> '${log}'`,
  );

const calls = (log: string): string[][] =>
  fs.existsSync(log)
    ? fs
        .readFileSync(log, "utf8")
        .split("--end--\n")
        .filter(Boolean)
        .map((c) => c.trimEnd().split("\n"))
    : [];

function events(store: CaptainStore, kind: string): Record<string, unknown>[] {
  const db = new DatabaseSync(store.dbPath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT payload FROM events WHERE kind = ? ORDER BY seq").all(kind) as {
      payload: string;
    }[];
    return rows.map((r) => JSON.parse(r.payload));
  } finally {
    db.close();
  }
}

const card = (extra: Partial<DecisionCard> = {}): DecisionCard => ({
  id: "c1",
  missionSlug: "m",
  sliceId: "a",
  kind: "slice",
  title: "Slice a is blocked",
  summary: "Its builder stopped and asked for help.",
  changesSummary: "",
  checksSummary: "",
  proofPaths: [],
  terminalAddress: "fake:1",
  fabricDecisionId: null,
  patchId: null,
  options: [
    { id: "retry", label: "Retry" },
    { id: "drop", label: "Drop" },
  ],
  status: "open",
  answer: null,
  appliedAt: null,
  result: null,
  notifiedAt: null,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});
const mission = { slug: "m", repoRoot: "/repo" } as MissionRecord;
const TITLE = "Captain m: Slice a is blocked";

describe("notify command", () => {
  test("default: omarchy-notification-send, critical and sticky, with Open and Keep (the blocked worker's terminal)", async () => {
    const bin = tmp("captain-bin-");
    const log = path.join(bin, "log");
    const send = recorder(bin, "omarchy-notification-send", log);
    const open = tool(bin, "omarchy-launch-terminal-herdr", "exit 0");
    const herdr = tool(bin, "herdr-app", "exit 0");
    tool(bin, "notify-send", "exit 9");
    const out = await commandNotifier({ env: { PATH: bin } })(card(), mission);
    expect(out.ok).toBe(true);
    const [argv] = calls(log);
    const body = `Its builder stopped and asked for help.\nCard c1: pi-fabric-captain cards answer /repo m c1 --option retry|drop`;
    const keep = [herdr, "do", "terminal.keep", '{"terminal":"fake:1","place":"right"}'];
    expect(out.command).toEqual([
      send,
      "-u",
      "critical",
      "--sticky",
      TITLE,
      body,
      "--action",
      "Open",
      open,
      "--action",
      "Keep",
      ...keep,
    ]);
    expect(argv?.slice(0, 4)).toEqual(["-u", "critical", "--sticky", TITLE]);
    // With no terminal (or no herdr-app), Keep does what Open does.
    const noTerm = await commandNotifier({ env: { PATH: bin } })(card({ terminalAddress: null }), mission);
    expect(noTerm.command.slice(-6)).toEqual(["--action", "Open", open, "--action", "Keep", open]);
    const unsafe = await commandNotifier({ env: { PATH: bin } })(
      card({ terminalAddress: "t 1; rm" }),
      mission,
    );
    expect(unsafe.command.slice(-2)).toEqual(["Keep", open]);
    fs.rmSync(bin, { recursive: true, force: true });
  });

  test("falls back to notify-send -u critical; neither tool, a failing one, or a timeout is a failure with a reason", async () => {
    const bin = tmp("captain-bin-");
    const log = path.join(bin, "log");
    const ns = recorder(bin, "notify-send", log);
    const fallback = await commandNotifier({ env: { PATH: bin } })(card(), mission);
    expect(fallback.ok).toBe(true);
    expect(fallback.command.slice(0, 7)).toEqual([
      ns,
      "-u",
      "critical",
      "-a",
      "pi-fabric-captain",
      "--",
      TITLE,
    ]);
    expect(calls(log)).toHaveLength(1);

    const empty = tmp("captain-bin-");
    const missing = await commandNotifier({ env: { PATH: empty } })(card(), mission);
    expect(missing).toEqual({
      ok: false,
      command: [],
      reason: "no notify tool on PATH: omarchy-notification-send and notify-send are both missing",
    });

    tool(empty, "notify-send", "echo boom >&2; exit 3");
    const failed = await commandNotifier({ env: { PATH: empty } })(card(), mission);
    expect(failed).toMatchObject({ ok: false, reason: "exit 3: boom" });

    const slow = tmp("captain-bin-");
    tool(slow, "notify-send", "exec /bin/sleep 5");
    const at = Date.now();
    const timedOut = await commandNotifier({ env: { PATH: slow }, timeoutMs: 200 })(card(), mission);
    expect(timedOut).toMatchObject({ ok: false, reason: "timed out after 200 ms" });
    expect(Date.now() - at).toBeLessThan(3000);
    for (const d of [bin, empty, slow]) fs.rmSync(d, { recursive: true, force: true });
  });

  test(`${NOTIFY_ENV} sets the argv (card id and title appended), turns it off, or is refused when malformed`, async () => {
    const bin = tmp("captain-bin-");
    const log = path.join(bin, "log");
    const mine = recorder(bin, "my-notify", log);
    const env = (v: string) => ({ PATH: bin, [NOTIFY_ENV]: v });
    const custom = await commandNotifier({ env: env('["my-notify","--loud"]') })(card(), mission);
    expect(custom).toEqual({ ok: true, command: [mine, "--loud", "c1", TITLE] });
    expect(calls(log)).toEqual([["--loud", "c1", TITLE]]);
    expect(await commandNotifier({ env: env("off") })(card(), mission)).toMatchObject({
      ok: true,
      command: [],
    });
    expect(calls(log)).toHaveLength(1);
    const bad = await commandNotifier({ env: env("my-notify --loud") })(card(), mission);
    expect(bad).toMatchObject({
      ok: false,
      reason: expect.stringContaining("must be a JSON list of strings"),
    });
    const gone = await commandNotifier({ env: env('["not-there"]') })(card(), mission);
    expect(gone).toMatchObject({ ok: false, reason: "notify command not-there is not on PATH" });
    fs.rmSync(bin, { recursive: true, force: true });
  });

  test(
    "in a step, a new card notifies once; a failing command is logged as an event and the step carries on; it never answers",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Notify" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "m", id: "b", title: "B", scopeGlobs: ["b/**"] });
      const bin = tmp("captain-bin-");
      const log = path.join(bin, "log");
      recorder(bin, "notify-send", log);
      const host = new FakeHost({ a: { builder: "blocked" } });
      const notify = commandNotifier({ env: { PATH: bin } });
      await runMission(store, "m", { host, ...fast, notify, wait: async () => {} });
      await runStep(store, "m", { host, ...fast, notify });
      expect(calls(log)).toHaveLength(1);
      expect(store.getSlice("m", "b")?.status).toBe("integrated");
      const c = store.cards.open("m")[0] as DecisionCard;
      expect(c.notifiedAt).not.toBeNull();
      expect(c.status).toBe("open");
      expect(events(store, "card.notified")).toEqual([expect.objectContaining({ id: c.id, ok: true })]);

      store.addSlice({ missionSlug: "m", id: "d", title: "D", scopeGlobs: ["d/**"] });
      const broken = async () => ({ ok: false, command: ["x"], reason: "exit 1" });
      const failing = new FakeHost({ d: { builder: "blocked" } });
      const steps = await runMission(store, "m", {
        host: failing,
        ...fast,
        notify: broken,
        wait: async () => {},
      });
      const sent = steps.flatMap((s) => s.applied).filter((a) => a.effect.kind === "notify");
      expect(sent).toEqual([
        expect.objectContaining({ result: { ok: false, reason: "exit 1", command: ["x"] } }),
      ]);
      expect(events(store, "card.notify_failed")).toEqual([
        expect.objectContaining({ ok: false, reason: "exit 1" }),
      ]);
      expect(store.getSlice("m", "d")?.status).toBe("blocked");
      fs.rmSync(bin, { recursive: true, force: true });
    }),
  );
});

describe("wake", () => {
  function fakeRun(): { run: CommandRunner; calls: string[][] } {
    const calls: string[][] = [];
    const run: CommandRunner = (file, args) => {
      calls.push([file, ...args]);
      if (file === "systemd-escape")
        return { status: 0, stdout: "pi-fabric-captain@r.service\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    return { run, calls };
  }

  test("starts the repo's unit only when it is installed and drives that mission", () => {
    const dir = tmp("captain-units-");
    const paths = { unitDir: dir, envFile: path.join(dir, "env"), releasesRoot: dir };
    const f = fakeRun();
    const wake = systemdWake({ run: f.run, paths });
    expect(wake(dir, "m")).toMatchObject({
      woke: false,
      unit: null,
      reason: expect.stringContaining("no Captain unit installed"),
    });
    fs.writeFileSync(
      path.join(dir, "pi-fabric-captain@r.service"),
      'ExecStart="/n" "/cli.js" "run" "/r" "other"\n',
    );
    expect(wake(dir, "m")).toMatchObject({
      woke: false,
      reason: expect.stringContaining("drives mission other, not m"),
    });
    expect(f.calls.some((c) => c[0] === "systemctl")).toBe(false);
    fs.writeFileSync(
      path.join(dir, "pi-fabric-captain@r.service"),
      'ExecStart="/n" "/cli.js" "run" "/r" "m"\n',
    );
    expect(wake(dir, "m")).toMatchObject({ woke: true, unit: "pi-fabric-captain@r.service" });
    expect(f.calls.at(-1)).toEqual(["systemctl", "--user", "start", "pi-fabric-captain@r.service"]);
    // The current unit names no mission: it drives every started mission of its repo (4.5c).
    fs.writeFileSync(
      path.join(dir, "pi-fabric-captain@r.service"),
      'ExecStart="/n" "/cli.js" "run" "--unit" "pi-fabric-captain@r.service" "--interval" "60" "/r"\n',
    );
    f.calls.length = 0;
    expect(wake(dir, "m")).toMatchObject({ woke: true, unit: "pi-fabric-captain@r.service" });
    expect(f.calls.at(-1)).toEqual(["systemctl", "--user", "start", "pi-fabric-captain@r.service"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("answering from the CLI and from Pi", () => {
  const blocked = async (store: CaptainStore) => {
    store.initMission({ slug: "m", goal: "Answer" });
    store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
    await runMission(store, "m", {
      host: new FakeHost({ a: { builder: "blocked" } }),
      ...fast,
      wait: async () => {},
    });
  };
  const wakes: string[] = [];
  const wake = (_root: string, slug: string): WakeResult => {
    wakes.push(slug);
    return { woke: true, unit: "u", reason: "started u" };
  };

  test(
    "cards list and cards answer, in the CLI's style",
    withRepo(async (repo, store) => {
      await blocked(store);
      const out: string[] = [];
      const err: string[] = [];
      const io = {
        out: (l: string) => out.push(l),
        err: (l: string) => err.push(l),
        serviceWake: wake,
        cwd: repo,
      };
      expect(await main(["cards", "list", repo, "m"], io)).toBe(0);
      expect(out[0]).toBe("m c1 [slice, open] slice a: Slice a is blocked");
      expect(await main(["cards", "list", repo, "m", "--json"], io)).toBe(0);
      expect(JSON.parse(out.at(-1) as string)[0]).toMatchObject({ id: "c1", kind: "slice" });
      expect(await main(["cards", "answer", repo, "m", "c1"], io)).toBe(2);
      expect(await main(["cards", "answer", repo, "m", "c1", "--option", "retry", "--tokens", "x"], io)).toBe(
        2,
      );
      expect(await main(["cards", "answer", repo, "m", "c1", "--option", "bogus"], io)).toBe(1);
      expect(err.at(-1)).toContain("has no option bogus");
      const ok = await main(
        ["cards", "answer", repo, "m", "c1", "--option", "retry", "--answered-by", "ann", "--json"],
        io,
      );
      expect(ok).toBe(0);
      expect(JSON.parse(out.at(-1) as string)).toMatchObject({
        ok: true,
        card: { answer: { option: "retry", answeredBy: "ann", via: "cli" } },
      });
      expect(wakes).toEqual(["m"]);
      expect(await main(["cards", "answer", repo, "m", "c1", "--option", "drop"], io)).toBe(1);
      expect(err.at(-1)).toBe("answer refused: Card c1 is answered, not open");
    }),
  );

  const context = (cwd: string): FabricInvocationContext =>
    ({
      cwd,
      signal: undefined,
      parentToolCallId: "p",
      nestedToolCallId: "n",
      extensionContext: { sessionManager: { getSessionId: () => "s-9" } },
      update: () => {},
    }) as unknown as FabricInvocationContext;

  test(
    "captain.card_answer works from Pi (ADR 0001) and wakes the service; decision_record writes only notes",
    withRepo(async (repo, store) => {
      await blocked(store);
      wakes.length = 0;
      const provider = createCaptainProvider({ wake });
      expect(provider.notPermitted("card_answer")).toBeUndefined();
      expect(await provider.describe("card_answer")).toBeDefined();
      const r = (await provider.invoke(
        "card_answer",
        { slug: "m", cardId: "c1", option: "drop" },
        context(repo),
      )) as {
        ok: boolean;
      };
      expect(r.ok).toBe(true);
      expect(store.cards.get("m", "c1")?.answer).toMatchObject({
        option: "drop",
        answeredBy: "pi session s-9",
        via: "pi",
      });
      expect(wakes).toEqual(["m"]);
      await expect(
        provider.invoke(
          "decision_record",
          { slug: "m", id: "c1", title: "x", summary: "y", status: "cancelled" },
          context(repo),
        ),
      ).rejects.toThrow(
        "Card c1 is a slice card from the Captain service; answer it with captain.card_answer",
      );
      await provider.invoke(
        "decision_record",
        { slug: "m", id: "n1", title: "Note", summary: "FYI", status: "open" },
        context(repo),
      );
      expect(store.cards.get("m", "n1")).toMatchObject({
        kind: "note",
        status: "open",
        options: [{ id: "ack" }],
      });
    }),
  );

  test(
    "captain.card_answer goes through the caller guard: refused inside a mission folder or for another repo",
    withRepo(async (repo, store) => {
      await blocked(store);
      wakes.length = 0;
      const provider = createCaptainProvider({ wake });
      const args = { slug: "m", cardId: "c1", option: "drop" };
      const inside = path.join(repo, ".pi", "captains", "m");
      await expect(provider.invoke("card_answer", args, context(inside))).rejects.toThrow(
        "Captain controls are refused inside a Captain mission folder",
      );
      const other = tmp("captain-other-");
      await expect(
        provider.invoke("card_answer", { ...args, repoRoot: other }, context(repo)),
      ).rejects.toThrow("is not this session's repo");
      expect(store.cards.get("m", "c1")?.status).toBe("open");
      expect(wakes).toEqual([]);
      fs.rmSync(other, { recursive: true, force: true });
    }),
  );

  test(
    "captain.resume and /captain resume wake the service after recording the resume",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "Resume" });
      wakes.length = 0;
      const provider = createCaptainProvider({ wake });
      await provider.invoke("pause", { slug: "m" }, context(repo));
      const r = (await provider.invoke("resume", { slug: "m" }, context(repo))) as {
        message: string;
        wake: WakeResult;
      };
      expect(r.wake).toMatchObject({ woke: true });
      expect(r.message).toContain("Service: started u.");
      expect(wakes).toEqual(["m"]);
      const again = (await provider.invoke("resume", { slug: "m" }, context(repo))) as {
        wake: WakeResult | null;
      };
      expect(again.wake).toBeNull();
      expect(wakes).toEqual(["m"]);

      let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
      const fakePi = {
        registerCommand(_name: string, opts: { handler: typeof handler }) {
          handler = opts.handler;
        },
      } as unknown as ExtensionAPI;
      registerCaptainUi(fakePi, undefined, undefined, wake);
      const notes: string[] = [];
      const ctx = {
        cwd: repo,
        hasUI: true,
        ui: { notify: (t: string) => notes.push(t) },
      } as unknown as ExtensionCommandContext;
      await handler?.("pause m", ctx);
      await handler?.("resume m", ctx);
      expect(wakes).toEqual(["m", "m"]);
      expect(notes.at(-1)).toContain("Service: started u.");
    }),
  );
});
