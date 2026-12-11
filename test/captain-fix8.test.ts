import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareSliceWorktree } from "../src/captain/git-refinery.js";
import { startMission } from "../src/captain/service/start.js";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { renderUnit } from "../src/captain/service/unit.js";
import { runMission } from "../src/captain/step/drive.js";
import { main } from "./cli-harness.js";
import { harness, plan, refusedWith } from "./service-harness.js";
import { FakeHost, fast, git, kinds, withRepo } from "./step-fixtures.js";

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
  test("ExecStart is run --unit <name> --interval 60 --env-file <path> <repo>, spaces included, no slug", () => {
    const env = { workingDirectory: "/rel", envFile: "/home/u/my config/env", pathEnv: "/usr/bin" };
    const unit = "pi-fabric-captain@srv-my\\x20repo.service";
    const text = renderUnit({ repoRoot: "/srv/my repo", unit, node: "/n", releaseDir: "/rel", env });
    const exec = text.split("\n").find((l) => l.startsWith("ExecStart=")) ?? "";
    expect(exec).toBe(
      `ExecStart="/n" "/rel/dist/cli.js" "run" "--unit" "pi-fabric-captain@srv-my\\\\x20repo.service" "--interval" "60" "--env-file" "/home/u/my config/env" "/srv/my repo"`,
    );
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
        // An empty path would check nothing: a usage error, not a silent pass.
        expect(await main(["run", "--env-file", "", repo, "m"], opts)).toBe(RUN_EXIT.error);
        expect(host.started).toEqual([]);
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

describe("fix8 layering: prepareBaseWorktree re-checks the integration worktree path", () => {
  test(
    "a <drive>/integration symlink made after start is not followed; the slice blocks and says why",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const drive = store.getMission("m")?.driveDir as string;
      const away = fs.mkdtempSync(path.join(path.dirname(fs.realpathSync(drive)), "away-"));
      try {
        fs.mkdirSync(drive, { recursive: true });
        fs.symlinkSync(away, path.join(drive, "integration"));
        const host = new FakeHost();
        const results = await runMission(store, "m", { host, ...fast, maxSteps: 10, wait: async () => {} });
        expect(results.map(kinds)[0]?.slice(0, 3)).toEqual(["claim", "prepare", "escalate"]);
        const a = store.getSlice("m", "a");
        expect(a?.status).toBe("blocked");
        expect(a?.lastError).toContain(`integration worktree ${path.join(drive, "integration")}`);
        expect(fs.readdirSync(away)).toEqual([]);
        expect(host.started.length).toBe(0);
      } finally {
        fs.rmSync(away, { recursive: true, force: true });
      }
    }),
  );
});

describe("fix8 review should-fix 1: an unsafe integration worktree at merge time blocks the slice", () => {
  test(
    "a <drive>/integration symlink swapped in after prepare refuses the merge; the run does not crash",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const integration = store.getMission("m")?.integrationDir as string;
      const away = fs.mkdtempSync(
        path.join(path.dirname(fs.realpathSync(path.dirname(integration))), "away-"),
      );
      const host = new FakeHost();
      const start = host.start.bind(host);
      let swapped = false;
      host.start = async (req) => {
        // Once the builder is done, swap the integration worktree for a symlink before the merge.
        if (req.role !== "builder" && !swapped) {
          swapped = true;
          fs.renameSync(integration, path.join(away, "integration"));
          fs.symlinkSync(path.join(away, "integration"), integration);
        }
        return start(req);
      };
      try {
        const results = await runMission(store, "m", { host, ...fast, maxSteps: 30, wait: async () => {} });
        expect(swapped).toBe(true);
        const a = store.getSlice("m", "a");
        expect(a?.status).toBe("blocked");
        expect(a?.lastError).toStartWith(`Merge refused: integration worktree ${integration} resolves to `);
        expect(a?.lastError).toEndWith("remove that symlink, then retry");
        const merge = results.flatMap((r) => r.applied).find((x) => x.effect.kind === "merge");
        expect(merge?.result.ok).toBe(false);
        expect(git(repo, ["rev-parse", "captain/m/integration"])).toBe(git(repo, ["rev-parse", "main"]));
      } finally {
        fs.rmSync(away, { recursive: true, force: true });
      }
    }),
  );
});

/** Makes `p` unreadable in one of two ways: a directory there, or a file with mode 000. */
function unreadable(p: string, how: "directory" | "mode 000"): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  if (how === "directory") fs.mkdirSync(p);
  else fs.writeFileSync(p, "FOO=1\n", { mode: 0o000 });
}

describe("fix8 nit 1: an env file that exists but can't be read is env-file-unreadable", () => {
  for (const how of ["directory", "mode 000"] as const) {
    test(
      `start refuses an env file that is a ${how} as env-file-unreadable and writes nothing`,
      withRepo(async (repo, store) => {
        plan(store);
        const h = harness();
        try {
          unreadable(h.deps.paths.envFile, how);
          const r = await refusedWith(h, repo, "env-file-unreadable");
          expect(r.refusals.map((x) => x.rule)).not.toContain("env-sets-path");
          const reason = r.refusals.find((x) => x.rule === "env-file-unreadable")?.reason ?? "";
          expect(reason).toContain(`could not read ${h.deps.paths.envFile}`);
        } finally {
          fs.rmSync(h.deps.paths.envFile, { recursive: true, force: true });
          h.cleanup();
        }
      }),
    );

    test(
      `run --env-file at a ${how} exits RUN_EXIT.blocked as env-file-unreadable before any worker starts`,
      withRepo(async (repo, store) => {
        store.initMission({ slug: "m", goal: "g" });
        store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-fix8-unreadable-"));
        const envFile = path.join(tmp, "env");
        try {
          unreadable(envFile, how);
          const host = new FakeHost();
          const errs: string[] = [];
          const code = await main(["run", "--env-file", envFile, repo, "m"], {
            host,
            out: () => {},
            err: (l) => errs.push(l),
            wait: async () => {},
          });
          expect(code).toBe(RUN_EXIT.blocked);
          expect(errs.join("\n")).toContain(`run refused: env-file-unreadable: could not read ${envFile}`);
          expect(host.started).toEqual([]);
          expect(store.listSlices("m").map((s) => s.status)).toEqual(["pending"]);
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      }),
    );
  }
});

describe("fix8 nit 4: the unsafe-slice reason names its real cause", () => {
  test(
    "a stored worktree path outside the drive says the path is outside, not 'remove that symlink'",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "g" });
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const drive = store.getMission("m")?.driveDir as string;
      const away = fs.mkdtempSync(path.join(os.tmpdir(), "captain-fix8-away-"));
      const outside = path.join(away, "a");
      try {
        store.setSliceWorktree("m", "a", outside, "captain/m/slice/a");
        let reason = "";
        try {
          prepareSliceWorktree(store, "m", "a");
        } catch (e) {
          reason = e instanceof Error ? e.message : String(e);
        }
        expect(reason).toContain(`slice a worktree ${outside} resolves to`);
        expect(reason).toContain(`the path itself is outside ${drive}, where Captain writes`);
        expect(reason).not.toContain("remove that symlink");
        expect(fs.existsSync(outside)).toBe(false);
      } finally {
        fs.rmSync(away, { recursive: true, force: true });
      }
    }),
  );
});
