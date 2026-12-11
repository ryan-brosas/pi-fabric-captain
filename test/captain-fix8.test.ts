import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startMission } from "../src/captain/service/start.js";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { renderUnit, unitSlug } from "../src/captain/service/unit.js";
import { main } from "../src/cli.js";
import { harness, plan } from "./service-harness.js";
import { FakeHost, withRepo } from "./step-fixtures.js";

/** Runs `fn` with `XDG_CONFIG_HOME` set to `value`, then puts the old value back. */
async function withXdgConfig<T>(value: string, fn: () => Promise<T>): Promise<T> {
  const old = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = value;
  try {
    return await fn();
  } finally {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old;
  }
}

describe("fix8 should-fix 1: the unit passes its env file to run as --env-file", () => {
  test("ExecStart is run --env-file <path> <repo> <slug>; unitSlug still reads the slug, spaces included", () => {
    const env = { workingDirectory: "/rel", envFile: "/home/u/my config/env", pathEnv: "/usr/bin" };
    const text = renderUnit({ repoRoot: "/srv/my repo", slug: "m", node: "/n", releaseDir: "/rel", env });
    const exec = text.split("\n").find((l) => l.startsWith("ExecStart=")) ?? "";
    expect(exec).toBe(
      'ExecStart="/n" "/rel/dist/cli.js" "run" "--env-file" "/home/u/my config/env" "/srv/my repo" "m"',
    );
    expect(unitSlug(text)).toBe("m");
  });

  test(
    "run --env-file <p> checks exactly <p>, even when XDG_CONFIG_HOME (set by that very file) points elsewhere",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-fix8-env-"));
      const elsewhere = path.join(tmp, "somewhere");
      const envFile = path.join(tmp, "config", "env");
      try {
        fs.mkdirSync(path.dirname(envFile));
        fs.writeFileSync(envFile, `XDG_CONFIG_HOME=${elsewhere}\nPATH=/x\n`);
        const host = new FakeHost();
        const errs: string[] = [];
        const opts = { host, out: () => {}, err: (l: string) => errs.push(l), wait: async () => {} };
        const missing = path.join(tmp, "missing", "env");
        const code = await withXdgConfig(elsewhere, () =>
          main(["run", "--env-file", envFile, repo, "m"], { ...opts, envFile: missing }),
        );
        expect(code).toBe(RUN_EXIT.blocked);
        expect(errs.join("\n")).toContain(`run refused: env-sets-path: ${envFile} sets PATH`);
        expect(host.started).toEqual([]);
        expect(store.listSlices("m").map((s) => s.status)).toEqual(["pending"]);
        errs.length = 0;
        expect(await main(["run", "--env-file"], opts)).toBe(RUN_EXIT.error);
        expect(errs.join("\n")).toContain("run [--env-file <path>] <repo> <slug>");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }),
  );

  test(
    "a unit an older start wrote (no --env-file) counts as changed and is rewritten with the flag",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const first = await startMission(repo, "m", h.deps);
        expect(first.code).toBe(0);
        const unitPath = first.unitPath ?? "";
        const now = fs.readFileSync(unitPath, "utf8");
        const flag = ` "--env-file" "${h.deps.paths.envFile}"`;
        expect(now).toContain(flag);
        fs.writeFileSync(unitPath, now.replace(flag, ""));
        h.calls.length = 0;
        h.lines.length = 0;
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        expect(h.lines).toContain(`Changed unit ${unitPath}:`);
        expect(fs.readFileSync(unitPath, "utf8")).toBe(now);
        expect(h.calls.filter((c) => c[0] === "systemctl").map((c) => c[2])).toContain("restart");
      } finally {
        h.cleanup();
      }
    }),
  );
});
