import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { FabricInvocationContext } from "pi-fabric/protocol";
import { createCaptainProvider } from "../src/captain/provider.js";
import { startMission } from "../src/captain/service/start.js";
import { resolveTools, toolNames } from "../src/captain/service/tools.js";
import { unitEnvironment } from "../src/captain/service/unit-env.js";
import type { Wake } from "../src/captain/service/wake.js";
import type { CaptainStore } from "../src/captain/store.js";
import { registerCaptainUi } from "../src/tui/captain-ui.js";
import { type Harness, harness, plan, writeTools } from "./service-harness.js";
import { commitFile, git, withRepo } from "./step-fixtures.js";

const tmpPreflights = () =>
  fs
    .readdirSync(os.tmpdir())
    .filter((f) => f.startsWith("captain-proof-preflight-"))
    .sort();

const GO_LAW = "package lim\n\n// gdp: law capped: Used <= Limit\ntype L struct{ Used, Limit uint }\n";

/** A synthetic secret: it may reach the check's environment, never a printed line. */
const SECRET = "sk-q55-never-printed";

/** The fake systemd's answer to `systemd-run ... /usr/bin/env -0`: these entries, NUL-ended. */
const unitEnvOut = (h: Harness, env: Record<string, string>) =>
  h.probe.set("env", {
    status: 0,
    stdout: Object.entries(env)
      .map(([k, v]) => `${k}=${v}\0`)
      .join(""),
    stderr: "",
  });

/** The variables a fake tool's `env -0` saw, without the ones its own shell adds. */
function seenEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readFileSync(file, "utf8").split("\0")) {
    const eq = e.indexOf("=");
    if (eq > 0 && !["PWD", "OLDPWD", "SHLVL", "_"].includes(e.slice(0, eq)))
      out[e.slice(0, eq)] = e.slice(eq + 1);
  }
  return out;
}

describe("Q53 A, MF1 (Q55 A): the check's environment comes from systemd, Captain parses nothing", () => {
  test("env -0 output: split on NUL, at the first = of each entry", () => {
    const run = () => ({ status: 0, stdout: "K=a=b\0EMPTY=\0ML=x\ny\0NOEQ\0=v\0", stderr: "" });
    const env = unitEnvironment({ workingDirectory: "/", envFile: "/e", pathEnv: "/p" }, run);
    expect(env).toEqual({ K: "a=b", EMPTY: "", ML: "x\ny" });
  });

  test(
    "start's proof check runs in exactly what the probes' transient unit prints with env -0, never the caller's",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const h = harness(toolNames(true));
      const seen = path.join(h.tmp, "bend-env");
      fs.writeFileSync(
        path.join(h.bin, "bend"),
        `#!/bin/sh\n[ "$2" = --verdict ] || { echo Bend; exit 0; }\n/usr/bin/env -0 > '${seen}'\necho "ALL PROOFS CHECK"\n`,
        { mode: 0o755 },
      );
      // Lines a home-made parser reads differently from systemd 262 (the review's MF1 table), in a CRLF file.
      fs.mkdirSync(path.dirname(h.deps.paths.envFile), { recursive: true });
      const file = [
        "export Q55_E=1",
        'Q55_A=foo"bar"',
        "Q55_B=x 'y'",
        "# comment \\",
        "Q55_D=after",
        "Q55_N=val",
      ];
      fs.writeFileSync(h.deps.paths.envFile, `${file.join("\r\n")}\r\n`, { mode: 0o600 });
      // What the fake systemd says the unit gets: systemd's reading of those lines, plus a secret and a newline.
      const unitPath = `${h.bin}:/usr/bin:/bin`;
      const want = {
        HOME: path.join(h.tmp, "home"),
        Q55_A: 'foo"bar"',
        Q55_B: "x 'y'",
        Q55_D: "after",
        Q55_N: "val",
        Q55_ML: "line1\nline2",
        Q55_TOKEN: SECRET,
        PATH: unitPath,
      };
      unitEnvOut(h, want);
      process.env.Q53_CALLER = "from-caller";
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.refusals).toEqual([]);
        expect(r.code).toBe(0);
        const env = seenEnv(seen);
        // checkProofs puts bend's own folder first on PATH and adds BEND_NO_TELEMETRY, as verify does; every
        // other variable is systemd's, exactly. A mismatch names the variable, never its value (a broken check
        // could carry the host's).
        const got = { ...env, PATH: env.PATH === `${h.bin}:${unitPath}` ? unitPath : "(other)" };
        expect(Object.keys(got).sort()).toEqual([...Object.keys(want), "BEND_NO_TELEMETRY"].sort());
        for (const [k, v] of Object.entries({ ...want, BEND_NO_TELEMETRY: "1" }))
          expect(`${k} ${got[k] === v ? "as systemd said" : "differs"}`).toBe(`${k} as systemd said`);
        // The same transient unit the probes run in: only the command after `--` differs.
        const runs = h.calls.filter((c) => c[0] === "systemd-run");
        const envCall = runs.find((c) => c.at(-2) === "/usr/bin/env" && c.at(-1) === "-0") ?? [];
        const probe = runs.find((c) => c.includes(path.join(h.bin, "lean"))) ?? [];
        const opts = (c: string[]) =>
          c.slice(0, c.indexOf("--")).filter((a) => !a.startsWith("--working-directory="));
        expect(opts(envCall)).toEqual(opts(probe));
        expect(envCall).toContain(`EnvironmentFile=-${h.deps.paths.envFile}`);
        expect(envCall).toContain(`PATH=${unitPath}`);
        expect(h.lines.some((l) => l.includes(SECRET))).toBe(false);
      } finally {
        delete process.env.Q53_CALLER;
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "a PATH from systemd other than the pinned one refuses env-sets-path, naming PATH, never a value",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const h = harness(toolNames(true));
      unitEnvOut(h, { HOME: path.join(h.tmp, "home"), Q55_TOKEN: SECRET, PATH: `/opt/${SECRET}/bin` });
      const before = tmpPreflights();
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(1);
        expect(r.refusals).toEqual([
          {
            rule: "env-sets-path",
            reason: `the unit's environment has a PATH other than the one start pins (systemd read ${h.deps.paths.envFile}); remove the PATH line from it`,
          },
        ]);
        expect(h.lines.some((l) => l.includes(SECRET))).toBe(false);
        expect(fs.existsSync(h.deps.paths.unitDir)).toBe(false);
        expect(tmpPreflights()).toEqual(before);
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  for (const stderr of ["Failed to connect to bus: No medium found", ""])
    test(
      `a unit systemd-run can't run fails start (exit 2) with ${stderr ? "its line" : "its exit"}, never its output, before any temp folder or unit`,
      withRepo(async (repo, store) => {
        plan(store);
        commitFile(repo, "k/PROOF.bend", "# proofs\n");
        const h = harness(toolNames(true));
        h.probe.set("env", { status: 1, stdout: `Q55_TOKEN=${SECRET}\0`, stderr });
        const before = tmpPreflights();
        try {
          const r = await startMission(repo, "m", h.deps);
          expect(r.code).toBe(2);
          expect(h.lines).toContain(
            `start m failed: systemd-run --user /usr/bin/env -0 failed: ${stderr || "exit 1"}; the proof check runs in the service's environment, which comes from the systemd user manager`,
          );
          expect(h.lines.some((l) => l.includes(SECRET))).toBe(false);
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

/**
 * N1: resume's tool check in a child process whose `HOME` is a fake home with a working bend in `~/.bend/bin` and
 * lean in `~/.elan/bin`, so a resume that searched them would find the tool on every host, CI too.
 */
function resumeInFakeHome(
  h: Harness,
  repo: string,
): { home: string; refusals: { rule: string; reason: string }[] } {
  const home = path.join(h.tmp, "fake-home");
  writeTools(path.join(home, ".bend", "bin"), ["bend"]);
  writeTools(path.join(home, ".elan", "bin"), ["lean"]);
  const p = h.deps.paths;
  const child = path.join(import.meta.dir, "fixtures", "resume-child.ts");
  const r = spawnSync(process.execPath, [child, repo, p.unitDir, p.envFile, p.releasesRoot], {
    env: { ...process.env, HOME: home },
    encoding: "utf8",
    timeout: 60_000,
  });
  expect(r.status).toBe(0);
  const out = JSON.parse(r.stdout);
  expect(out.home).toBe(home);
  return out;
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
        const missing = `lean is not on the unit's PATH (${unitPath}), but bend --verdict on k/PROOF.bend needs it; run start m again to pin it`;
        // N1: a lean in the fake ~/.elan/bin doesn't count; only the unit's PATH does.
        expect(resumeInFakeHome(h, repo).refusals).toEqual([{ rule: "tool-missing", reason: missing }]);
        const r = await s.resume();
        expect(r.resumed).toBe(false);
        expect(r.message).toBe(`resume m refused:\n  tool-missing: ${missing}`);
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
        // N4: the probes block Pi for up to 60 s per tool, so it says so first.
        expect(notes[0]).toEqual({ text: "checking tools for m ...", level: "info" });
        expect(notes).toHaveLength(2);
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
