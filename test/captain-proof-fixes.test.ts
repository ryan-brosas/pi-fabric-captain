import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  integrateSlice,
  prepareBaseWorktree,
  prepareSliceWorktree,
  verifySlice,
} from "../src/captain/git-refinery.js";
import { LENSES } from "../src/captain/kernel.js";
import { lawEdits, planProofs, runProofs } from "../src/captain/proof-check.js";
import { runCommand } from "../src/captain/service/exec.js";
import { gdpWiredNeed } from "../src/captain/service/preflight.js";
import { startMission } from "../src/captain/service/start.js";
import { REQUIRED_TOOLS } from "../src/captain/service/tools.js";
import { runMission } from "../src/captain/step/drive.js";
import type { CaptainStore } from "../src/captain/store.js";
import { fakes, gone } from "./proof-fixtures.js";
import { harness, plan, refusedWith, writeTools } from "./service-harness.js";
import { commitFile, FakeHost, fast, git, withRepo } from "./step-fixtures.js";

const LAW = "// gdp: law used never passes the limit: used <= limit\n";
const CODE = "export const used = 1;\n";

/** A mission whose one slice commits `file` with `body` (or deletes it when `body` is null). */
function oneSlice(store: CaptainStore, file: string, body: string | null): FakeHost {
  store.initMission({ slug: "m", goal: "Laws" });
  store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: [`${path.dirname(file)}/**`] });
  return new FakeHost({
    a: {
      onBuild: (req) => {
        if (body !== null) return commitFile(req.cwd, file, body);
        git(req.cwd, ["rm", "-q", file]);
        git(req.cwd, ["commit", "-m", `drop ${file}`]);
      },
    },
  });
}

async function lawEditEscalates(repo: string, store: CaptainStore, file: string, body: string | null) {
  const f = fakes();
  const host = oneSlice(store, file, body);
  await runMission(store, "m", { host, ...fast, proof: f.options, wait: async () => {} });
  expect(store.getSlice("m", "a")?.status).toBe("blocked");
  const [e] = store.failures.escalations("m");
  // Since #23 a law edit escalates on its own trigger, which opens a law-edit card.
  expect(e?.trigger).toBe("law-edit");
  expect(e?.reason).toStartWith("Edits law files: ");
  expect(e?.reason).toContain(file);
  // A law edit is stateful, so law-guard reviews it too (for when an approved card lets it merge).
  expect(host.started.map((r) => r.role)).toContain("law-guard");
  expect(git(repo, ["rev-parse", "captain/m/integration"])).toBe(git(repo, ["rev-parse", "main"]));
}

describe("a removed or weakened law escalates as a law edit (4.6 S1)", () => {
  test(
    "removing the law mark escalates",
    withRepo(async (repo, store) => {
      commitFile(repo, "src/limiter.ts", LAW + CODE);
      await lawEditEscalates(repo, store, "src/limiter.ts", CODE);
    }),
  );

  test(
    "weakening the law text escalates, even though gdp-wired passes it",
    withRepo(async (repo, store) => {
      commitFile(repo, "src/limiter.ts", LAW + CODE);
      await lawEditEscalates(
        repo,
        store,
        "src/limiter.ts",
        `// gdp: law used never passes the limit: true\n${CODE}`,
      );
    }),
  );

  test(
    "deleting the file and removing a @GdpLaw annotation escalate",
    withRepo(async (repo, store) => {
      commitFile(repo, "src/Limiter.kt", '@GdpLaw("cap: used <= limit")\nfun step() {}\n');
      await lawEditEscalates(repo, store, "src/Limiter.kt", null);
    }),
  );

  test(
    "an untouched law still verifies and merges, and adding a law is not an edit",
    withRepo(async (repo, store) => {
      commitFile(repo, "src/limiter.ts", LAW + CODE);
      const f = fakes();
      const body = `${LAW}// gdp: law new: used >= 0\nexport const used = 2;\n`;
      const host = oneSlice(store, "src/limiter.ts", body);
      await runMission(store, "m", { host, ...fast, proof: f.options, wait: async () => {} });
      expect(store.getSlice("m", "a")?.status).toBe("integrated");
      expect(f.args("gdp-wired")).toContain("limiter.ts");
      expect(store.failures.escalations("m")).toEqual([]);
    }),
  );

  test(
    "lawEdits compares each file's law lines at the merge-base and HEAD: a rename or a lost duplicate counts",
    withRepo(async (repo) => {
      commitFile(repo, "a.py", "# gdp: law x: a <= b\n# gdp: law x: a <= b\n");
      commitFile(repo, "b.ts", LAW);
      const base = git(repo, ["rev-parse", "HEAD"]);
      expect(lawEdits(repo, base)).toEqual([]);
      git(repo, ["mv", "b.ts", "c.ts"]);
      commitFile(repo, "a.py", "# gdp: law x: a <= b\n");
      expect(lawEdits(repo, base)).toEqual(["a.py", "b.ts"]);
    }),
  );
});

describe("integrateSlice refuses a code-law edit without an approved card (4.6 N7)", () => {
  test(
    "a weakened law in src/limiter.ts: verify passes and every lens passes, the merge is still refused",
    withRepo(async (repo, store) => {
      commitFile(repo, "src/limiter.ts", LAW + CODE);
      const f = fakes();
      store.initMission({ slug: "m", goal: "Backstop" });
      prepareBaseWorktree(store, "m");
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["src/**"] });
      expect(store.claimSlice("m", "a").ok).toBe(true);
      const wt = prepareSliceWorktree(store, "m", "a");
      commitFile(wt.worktreePath, "src/limiter.ts", `// gdp: law used never passes the limit: true\n${CODE}`);
      const receipt = await verifySlice(store, "m", "a", { commands: ["true"], proof: f.options });
      expect(receipt.passed).toBe(true);
      expect(receipt.risk).toMatchObject({ laws: true, lawPaths: ["src/limiter.ts"] });
      store.markSliceCompleted("m", "a");
      for (const lens of LENSES) {
        store.recordReview("m", "a", {
          lens,
          runner: lens,
          passed: true,
          patchId: receipt.patchId,
          findings: "ok",
          recordedAt: 1,
        });
      }
      const r = integrateSlice(store, "m", "a", { postMergeCommands: ["true"] });
      expect(r.ok).toBe(false);
      expect(r.reason).toContain("Edits law files (src/limiter.ts); needs an approved law-edit card");
      expect(git(repo, ["rev-parse", "captain/m/integration"])).toBe(git(repo, ["rev-parse", "main"]));
    }),
  );
});

describe("Java and Kotlin @GdpLaw annotations are law marks (4.6 S3)", () => {
  test(
    "planProofs runs gdp-wired on a file holding only @GdpLaw(",
    withRepo(async (repo) => {
      commitFile(repo, "src/Limiter.java", '@GdpLaw("cap: used <= limit")\nclass Limiter {}\n');
      expect(planProofs(repo, ["src/Limiter.java"], false)).toEqual([
        { tool: "gdp-wired", lens: "law-guard", files: ["src/Limiter.java"] },
      ]);
    }),
  );
});

const bendPlan = { tool: "bend" as const, lens: "bend-prover" as const, files: ["k/PROOF.bend"] };

describe("process groups and tool hygiene (4.6 S2, nits)", () => {
  test(
    "on a normal exit, a process the check forked is killed with its group",
    withRepo(async (repo) => {
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const f = fakes();
      f.mode("bend", "fork");
      const logPrefix = path.join(f.bin, "..", "logs", "proof");
      const [r] = await runProofs([bendPlan], {
        worktree: repo,
        repoRoot: repo,
        logPrefix,
        options: f.options,
      });
      expect(r).toMatchObject({ passed: true, exitCode: 0 });
      const pid = Number(fs.readFileSync(path.join(f.bin, "grandchild.pid"), "utf8"));
      const dead = await gone(pid);
      if (!dead) process.kill(pid, "SIGKILL");
      expect(dead).toBe(true);
    }),
  );

  test(
    "a PROOF.bend symlink fails the check, and a relative PATH entry never reaches bend",
    withRepo(async (repo) => {
      fs.mkdirSync(path.join(repo, "k"));
      fs.writeFileSync(path.join(repo, "outside.bend"), "# elsewhere\n");
      fs.symlinkSync("../outside.bend", path.join(repo, "k", "PROOF.bend"));
      git(repo, ["add", "."]);
      git(repo, ["commit", "-m", "link"]);
      const f = fakes();
      const ctx = { worktree: repo, repoRoot: repo, logPrefix: path.join(f.bin, "..", "logs", "p") };
      const [linked] = await runProofs([bendPlan], { ...ctx, options: f.options });
      expect(linked).toMatchObject({ passed: false, argv: null });
      expect(linked?.reason).toContain("not a regular file");
      fs.rmSync(path.join(repo, "k", "PROOF.bend"));
      fs.writeFileSync(path.join(repo, "k", "PROOF.bend"), "# proofs\n");
      const env = { ...f.options.env, PATH: `.:bin:${f.options.env?.PATH}` };
      const [ok] = await runProofs([bendPlan], { ...ctx, options: { ...f.options, env } });
      expect(ok?.passed).toBe(true);
      const seen =
        f
          .args("bend")
          .split("\n")
          .find((l) => l.startsWith("path=")) ?? "";
      const dirs = seen.slice("path=".length).split(":");
      expect(dirs).toContain(f.bin);
      expect(dirs.filter((d) => !path.isAbsolute(d))).toEqual([]);
    }),
  );
});

describe("verify commands are bounded (4.6 S4b)", () => {
  test(
    "a hung verify command times out, its group is killed, and the verify fails saying so",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "Hang" });
      prepareBaseWorktree(store, "m");
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      expect(store.claimSlice("m", "a").ok).toBe(true);
      const wt = prepareSliceWorktree(store, "m", "a");
      commitFile(wt.worktreePath, "a/x.txt", "x\n");
      const pidFile = path.join(repo, "..", `${path.basename(repo)}-hang.pid`);
      const hang = `sleep 300 >/dev/null 2>&1 & echo $! > '${pidFile}'; sleep 300`;
      const started = Date.now();
      const r = await verifySlice(store, "m", "a", {
        commands: ["true", hang],
        commandLimits: { timeoutMs: 300, killGraceMs: 100 },
      });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(r.passed).toBe(false);
      expect(r.commands[0]).toMatchObject({ exitCode: 0, reason: null });
      expect(r.commands[1]).toMatchObject({ exitCode: 1, reason: "timed out after 300 ms" });
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      fs.rmSync(pidFile);
      expect(await gone(pid)).toBe(true);
    }),
  );

  test(
    "a verify command killed by a signal says which in its receipt, not a bare exited 1 (S2)",
    withRepo(async (_repo, store) => {
      store.initMission({ slug: "m", goal: "Signal" });
      prepareBaseWorktree(store, "m");
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      expect(store.claimSlice("m", "a").ok).toBe(true);
      const wt = prepareSliceWorktree(store, "m", "a");
      commitFile(wt.worktreePath, "a/x.txt", "x\n");
      const r = await verifySlice(store, "m", "a", { commands: ["kill -TERM $$"] });
      expect(r.commands[0]).toMatchObject({ exitCode: 1, reason: "killed by SIGTERM" });
      expect(fs.readFileSync(r.commands[0]?.logPath ?? "", "utf8")).toContain("STOPPED: killed by SIGTERM");
    }),
  );

  test(
    "a timed-out verify is routed like any failed verify: failed work, reason names the timeout",
    withRepo(async (_repo, store) => {
      const host = oneSlice(store, "a/x.txt", "x\n");
      await runMission(store, "m", {
        host,
        ...fast,
        verifyCommands: ["sleep 300"],
        verifyLimits: { timeoutMs: 200, killGraceMs: 50 },
        wait: async () => {},
      });
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      const [e] = store.failures.escalations("m");
      expect(e).toMatchObject({ trigger: "failure", cause: { kind: "work" } });
      expect(e?.reason).toContain("sleep 300 timed out after 200 ms");
    }),
  );
});

describe("pre-flight needs gdp-wired when the repo has laws (4.6 S4a)", () => {
  test(
    "gdpWiredNeed: law marks or a package.json pin; none otherwise",
    withRepo(async (repo) => {
      expect(gdpWiredNeed(repo, runCommand)).toBeNull();
      commitFile(repo, "package.json", JSON.stringify({ devDependencies: { "gdp-wired": "0.66.0" } }));
      expect(gdpWiredNeed(repo, runCommand)).toBe("package.json pins gdp-wired");
      commitFile(repo, "src/Limiter.kt", '@GdpLaw("cap: used <= limit")\n');
      expect(gdpWiredNeed(repo, runCommand)).toContain("src/Limiter.kt");
    }),
  );

  test(
    "start refuses a repo with a law mark when gdp-wired is not on PATH, and pins it when it is",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "src/limiter.ts", LAW);
      const h = harness([...REQUIRED_TOOLS]);
      try {
        const r = await refusedWith(h, repo, "tool-missing");
        expect(r.refusals.map((x) => x.reason)).toEqual([
          `gdp-wired is not in ${path.join(repo, "node_modules", ".bin")} or on PATH, but the repo tracks laws (src/limiter.ts), so verify runs gdp-wired check`,
        ]);
        writeTools(h.bin, ["gdp-wired"]);
        const ok = await startMission(repo, "m", h.deps);
        expect(ok.refusals).toEqual([]);
        expect(ok.code).toBe(0);
        const probe = h.calls.find(
          (c) => c[0] === "systemd-run" && c.includes(path.join(h.bin, "gdp-wired")),
        );
        expect(probe?.at(-1)).toBe("--version");
      } finally {
        h.cleanup();
      }
    }),
  );

  test(
    "start pins and probes the repo's own node_modules/.bin/gdp-wired, the one verify runs, off the unit's PATH (S1)",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "src/limiter.ts", LAW);
      const own = path.join(repo, "node_modules", ".bin");
      writeTools(own, ["gdp-wired"]);
      const h = harness([...REQUIRED_TOOLS]);
      try {
        const ok = await startMission(repo, "m", h.deps);
        expect(ok.refusals).toEqual([]);
        expect(ok.code).toBe(0);
        const probe = h.calls.find((c) => c[0] === "systemd-run" && c.includes(path.join(own, "gdp-wired")));
        expect(probe?.at(-1)).toBe("--version");
        const unit = fs.readFileSync(ok.unitPath ?? "", "utf8");
        expect(unit).not.toContain(own);
        const f = fakes([]);
        const [r] = await runProofs([{ tool: "gdp-wired", lens: "law-guard", files: ["src/limiter.ts"] }], {
          worktree: repo,
          repoRoot: repo,
          logPrefix: path.join(f.bin, "..", "logs", "p"),
          options: f.options,
        });
        expect(r?.argv?.[0]).toBe(path.join(own, "gdp-wired"));
      } finally {
        h.cleanup();
      }
    }),
  );
});
