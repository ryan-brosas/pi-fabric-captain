import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { FabricInvocationContext } from "pi-fabric/protocol";
import { createCaptainProvider } from "../src/captain/provider.js";
import { startMission } from "../src/captain/service/start.js";
import { resolveTools, toolNames } from "../src/captain/service/tools.js";
import { parseEnvFile, parseManagerEnv } from "../src/captain/service/unit-env.js";
import type { Wake } from "../src/captain/service/wake.js";
import type { CaptainStore } from "../src/captain/store.js";
import { registerCaptainUi } from "../src/tui/captain-ui.js";
import { type Harness, harness, override, plan, writeTools } from "./service-harness.js";
import { commitFile, git, withRepo } from "./step-fixtures.js";

const tmpPreflights = () =>
  fs
    .readdirSync(os.tmpdir())
    .filter((f) => f.startsWith("captain-proof-preflight-"))
    .sort();

const GO_LAW = "package lim\n\n// gdp: law capped: Used <= Limit\ntype L struct{ Used, Limit uint }\n";

const showEnv = (h: Harness, stdout: string) => {
  h.deps.run = override(h.deps.run, (file, args) =>
    file === "systemctl" && args.includes("show-environment") ? stdout : null,
  );
};

describe("Q53 A: the service's environment, read as systemd writes it", () => {
  test("show-environment: plain values and systemd's $'...' quoting", () => {
    const text = [
      "HOME=/home/u",
      "LANG=en_US.UTF-8",
      "Q=$'a\\tb\\nc\\\\d\\'e'",
      "SPACE=$'x y'",
      "EMPTY=",
      "1BAD=x",
      "no equals",
      "",
    ].join("\n");
    expect(parseManagerEnv(text)).toEqual({
      HOME: "/home/u",
      LANG: "en_US.UTF-8",
      Q: "a\tb\nc\\d'e",
      SPACE: "x y",
      EMPTY: "",
    });
  });

  test("the env file: comments, quotes, escapes, continuation, export, bad names", () => {
    const text = [
      "# comment",
      "; also a comment",
      "A=plain  ",
      "  B = spaced value",
      "C='single $x \\n'",
      'D="double \\"q\\" \\$x \\n"',
      "E=one\\",
      "two",
      "export F=exported",
      "G=a#b",
      "bad-name=1",
      "H=",
    ].join("\n");
    expect(parseEnvFile(text)).toEqual({
      A: "plain",
      B: "spaced value",
      C: "single $x \\n",
      D: 'double "q" $x \\n',
      E: "onetwo",
      F: "exported",
      G: "a#b",
      H: "",
    });
  });

  test(
    "start's proof check runs in the manager's env plus the env file, never the caller's",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const h = harness(toolNames(true));
      const seen = path.join(h.tmp, "bend-env");
      fs.writeFileSync(
        path.join(h.bin, "bend"),
        `#!/bin/sh\n[ "$2" = --verdict ] || { echo Bend; exit 0; }\nenv > '${seen}'\necho "ALL PROOFS CHECK"\n`,
        { mode: 0o755 },
      );
      fs.mkdirSync(path.dirname(h.deps.paths.envFile), { recursive: true });
      fs.writeFileSync(h.deps.paths.envFile, "Q53_FILE=from-file\nQ53_BOTH=file\n", { mode: 0o600 });
      showEnv(h, "Q53_MANAGER=from-manager\nQ53_BOTH=manager\nQ53_QUOTED=$'a\\tb'\nPATH=/manager/bin\n");
      process.env.Q53_CALLER = "from-caller";
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.refusals).toEqual([]);
        expect(r.code).toBe(0);
        const env = Object.fromEntries(
          fs
            .readFileSync(seen, "utf8")
            .split("\n")
            .filter((l) => l.includes("="))
            .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
        );
        expect(env.Q53_CALLER).toBeUndefined();
        expect(env.Q53_FILE).toBe("from-file");
        expect(env.Q53_MANAGER).toBe("from-manager");
        expect(env.Q53_BOTH).toBe("file");
        expect(env.Q53_QUOTED).toBe("a\tb");
        expect(env.HOME).toBe(os.userInfo().homedir);
        expect(env.PATH).toBe(`${h.bin}:${h.bin}:/usr/bin:/bin`);
      } finally {
        delete process.env.Q53_CALLER;
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "a user manager start can't read fails start with that line, before any temp folder or unit",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const h = harness(toolNames(true));
      showEnv(h, "!Failed to connect to bus: No medium found");
      const before = tmpPreflights();
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        expect(h.lines).toContain(
          "start m failed: systemctl --user show-environment failed: Failed to connect to bus: No medium found; the proof check runs in the service's environment, which comes from the systemd user manager",
        );
        expect(fs.existsSync(h.deps.paths.unitDir)).toBe(false);
        expect(tmpPreflights()).toEqual(before);
        expect(store.meter.startedMissions().has("m")).toBe(false);
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );
});

function context(cwd: string): FabricInvocationContext {
  return {
    cwd,
    signal: undefined,
    parentToolCallId: "p",
    nestedToolCallId: "n",
    extensionContext: {} as unknown as FabricInvocationContext["extensionContext"],
    update: () => {},
  };
}

interface Resumed {
  resumed: boolean;
  status: string;
  message: string;
  refusals: { rule: string; reason: string }[];
}

/** A started mission paused at a cap (its pause card open), and a provider whose wake records each call. */
async function startedThenPaused(repo: string, store: CaptainStore, h: Harness) {
  const r = await startMission(repo, "m", h.deps);
  expect(r.refusals).toEqual([]);
  expect(r.code).toBe(0);
  expect(store.meter.pause("m", "caps", "Cap reached: tokens 1000/1000", Date.now())).toBe(true);
  const card = store.cards.forPause("m");
  expect(card?.status).toBe("open");
  const woke: string[] = [];
  const wake: Wake = (_root, slug) => {
    woke.push(slug);
    return { woke: true, unit: "u", reason: "started u" };
  };
  const provider = createCaptainProvider({ start: h.deps, wake });
  const resume = async () => (await provider.invoke("resume", { slug: "m" }, context(repo))) as Resumed;
  const calls = h.calls.length;
  return { card: card?.id ?? "", woke, provider, resume, calls };
}

describe("Q51 A: resume runs start's quick tool check, card answers don't", () => {
  test(
    "a tool removed after start makes resume refuse and change nothing; a card answer still applies",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const h = harness(toolNames(true));
      try {
        const s = await startedThenPaused(repo, store, h);
        const unitPath = `${h.bin}:/usr/bin:/bin`;
        expect(resolveTools(["lean"], "/usr/bin:/bin").missing).toEqual(["lean"]);
        fs.rmSync(path.join(h.bin, "lean"));
        const r = await s.resume();
        expect(r.resumed).toBe(false);
        expect(r.message).toBe(
          `resume m refused:\n  tool-missing: lean is not on the unit's PATH (${unitPath}), but bend --verdict on k/PROOF.bend needs it; run start m again to pin it`,
        );
        expect(store.getMission("m")?.status).toBe("paused");
        expect(store.cards.get("m", s.card)?.status).toBe("open");
        expect(s.woke).toEqual([]);
        // A card answer runs no tool check: it is recorded and wakes the service as before.
        const a = (await s.provider.invoke(
          "card_answer",
          { slug: "m", cardId: s.card, option: "resume" },
          context(repo),
        )) as { ok: boolean };
        expect(a.ok).toBe(true);
        expect(store.cards.get("m", s.card)?.status).toBe("answered");
        expect(s.woke).toEqual(["m"]);
        // Back on the unit's PATH: resume resolves it there, probes it in the unit's environment, and resumes.
        writeTools(h.bin, ["lean"]);
        const ok = await s.resume();
        expect(ok.refusals).toEqual([]);
        expect(ok.resumed).toBe(true);
        const probed = h.calls.slice(s.calls).filter((c) => c[0] === "systemd-run");
        expect(probed.map((c) => c.slice(c.indexOf("--") + 1, c.indexOf("--") + 2)[0])).toEqual([
          path.join(h.bin, "bend"),
          path.join(h.bin, "lean"),
        ]);
        expect(probed[0]).toContain(`PATH=${unitPath}`);
        expect(probed[0]).toContain(`EnvironmentFile=-${h.deps.paths.envFile}`);
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "a tool that fails its probe makes resume refuse, with the probe's line",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const h = harness(toolNames(true));
      try {
        const s = await startedThenPaused(repo, store, h);
        h.probe.set("bend", { status: 1, stdout: "", stderr: "bend: libc too old" });
        const r = await s.resume();
        expect(r.resumed).toBe(false);
        expect(r.message).toBe(
          `resume m refused:\n  tool-fails: bend (${path.join(h.bin, "bend")} --help) failed in the unit environment: bend: libc too old`,
        );
        expect(store.getMission("m")?.status).toBe("paused");
        expect(s.woke).toEqual([]);
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "a law language added since start is refused with run start again, which pins it",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const s = await startedThenPaused(repo, store, h);
        commitFile(repo, "go/go.mod", "module lim\n\ngo 1.22\n");
        commitFile(repo, "go/lim.go", GO_LAW);
        writeTools(h.bin, ["gdp-wired"]);
        const r = await s.resume();
        expect(r.resumed).toBe(false);
        // gdp-wired is in a folder the unit already has; go is on no folder of the unit's PATH.
        expect(r.refusals).toEqual([
          {
            rule: "tool-missing",
            reason: `go is not on the unit's PATH (${h.bin}:/usr/bin:/bin), but gdp-wired check runs it for go/lim.go; run start m again to pin it`,
          },
        ]);
        expect(git(repo, ["branch", "--list", "captain/m/integration"])).toBe("");
        expect(store.getMission("m")?.status).toBe("paused");
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "a repo with no PROOF.bend and no law skips it: no probe, resumed",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const s = await startedThenPaused(repo, store, h);
        const r = await s.resume();
        expect(r.refusals).toEqual([]);
        expect(r.resumed).toBe(true);
        expect(s.woke).toEqual(["m"]);
        expect(h.calls.slice(s.calls).filter((c) => c[0] === "systemd-run")).toEqual([]);
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "/captain resume runs the same check and shows the refusal as an error",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const h = harness(toolNames(true));
      try {
        await startedThenPaused(repo, store, h);
        fs.rmSync(path.join(h.bin, "lean"));
        let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
        const fakePi = {
          registerCommand(_name: string, opts: { handler: typeof handler }) {
            handler = opts.handler;
          },
        } as unknown as ExtensionAPI;
        const woke: string[] = [];
        registerCaptainUi(fakePi, undefined, h.deps, (_r, slug) => {
          woke.push(slug);
          return { woke: true, unit: "u", reason: "started u" };
        });
        const notes: { text: string; level: string }[] = [];
        const ctx = {
          cwd: repo,
          hasUI: false,
          ui: { notify: (text: string, level: string) => notes.push({ text, level }) },
        } as unknown as ExtensionCommandContext;
        await handler?.("resume m", ctx);
        expect(notes.at(-1)?.level).toBe("error");
        expect(notes.at(-1)?.text).toStartWith(
          "resume m refused:\n  tool-missing: lean is not on the unit's PATH",
        );
        expect(store.getMission("m")?.status).toBe("paused");
        expect(woke).toEqual([]);
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );
});
