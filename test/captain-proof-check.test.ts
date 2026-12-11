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
import { planProofs, runProofs } from "../src/captain/proof-check.js";
import { runMission } from "../src/captain/step/runner.js";
import type { CaptainStore } from "../src/captain/store.js";
import { alive, type Fakes, fakes } from "./proof-fixtures.js";
import { commitFile, FakeHost, FakeJudge, fast, git, withRepo } from "./step-fixtures.js";

function proofRepo(repo: string): void {
  commitFile(repo, "k/PROOF.bend", "# proofs\n");
}

const bendPlan = { tool: "bend" as const, lens: "bend-prover" as const, files: ["k/PROOF.bend"] };
const gdpPlan = { tool: "gdp-wired" as const, lens: "law-guard" as const, files: ["src/limiter.ts"] };

function ctx(repo: string, f: Fakes) {
  return {
    worktree: repo,
    repoRoot: repo,
    logPrefix: path.join(f.bin, "..", "logs", "proof"),
    options: f.options,
  };
}

describe("Captain runs the proof check itself (4.6)", () => {
  test(
    "plans bend only for a .bend change in a repo with PROOF.bend, and gdp-wired only for files with a gdp: law comment",
    withRepo(async (repo) => {
      commitFile(repo, "src/limiter.ts", "// gdp: law used never passes the limit: used <= limit\n");
      commitFile(repo, "src/plain.ts", "export const x = 1;\n");
      expect(planProofs(repo, ["src/plain.ts", "src/limiter.ts"], true)).toEqual([
        { tool: "gdp-wired", lens: "law-guard", files: ["src/limiter.ts"] },
      ]);
      proofRepo(repo);
      expect(planProofs(repo, ["k/main.bend"], true)).toEqual([bendPlan]);
      // Q46 A: a change to any file gdp-wired reads, even a deleted one, checks every law file.
      expect(planProofs(repo, ["src/plain.ts", "gone.ts"], false)).toEqual([gdpPlan]);
      expect(planProofs(repo, ["README.md", "k/notes.txt"], false)).toEqual([]);
    }),
  );

  test(
    "bend passes only with a zero exit and ALL PROOFS CHECK, using the pinned path with Lean on PATH",
    withRepo(async (repo) => {
      proofRepo(repo);
      const f = fakes();
      const [ok] = await runProofs([bendPlan], ctx(repo, f));
      expect(ok).toMatchObject({ passed: true, exitCode: 0, reason: null });
      expect(ok?.argv).toEqual([path.join(f.bin, "bend"), path.join(repo, "k/PROOF.bend"), "--verdict"]);
      expect(f.args("bend")).toContain("telemetry=1");
      for (const [mode, reason] of [
        ["fail", "exited 1"],
        ["lie", "exited 1"],
        ["silent", "did not print ALL PROOFS CHECK"],
      ] as const) {
        f.mode("bend", mode);
        const [r] = await runProofs([bendPlan], ctx(repo, f));
        expect(r).toMatchObject({ passed: false, reason });
        expect(fs.readFileSync(r?.logPath ?? "", "utf8")).toContain(`RESULT: ${reason}`);
      }
    }),
  );

  test(
    "a missing bend, lean or gdp-wired fails the check",
    withRepo(async (repo) => {
      proofRepo(repo);
      for (const [tools, plan, missing] of [
        [["lean", "gdp-wired"], bendPlan, "bend not found"],
        [["bend", "gdp-wired"], bendPlan, "lean not found"],
        [["bend", "lean"], gdpPlan, "gdp-wired not found"],
      ] as const) {
        const [r] = await runProofs([plan], ctx(repo, fakes(tools)));
        expect(r).toMatchObject({ passed: false, argv: null });
        expect(r?.reason).toContain(missing);
      }
    }),
  );

  test(
    "a check past its timeout fails, and its whole process group is killed",
    withRepo(async (repo) => {
      proofRepo(repo);
      const f = fakes();
      f.mode("bend", "hang");
      const started = Date.now();
      const [r] = await runProofs([bendPlan], { ...ctx(repo, f), options: { ...f.options, timeoutMs: 400 } });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(r).toMatchObject({ passed: false, reason: "timed out after 400 ms" });
      const pid = Number(fs.readFileSync(path.join(f.bin, "grandchild.pid"), "utf8"));
      expect(alive(pid)).toBe(false);
    }),
  );

  test(
    "a check killed by a signal it was not sent by Captain fails, naming the signal",
    withRepo(async (repo) => {
      proofRepo(repo);
      const f = fakes();
      f.mode("bend", "selfkill");
      const [r] = await runProofs([bendPlan], ctx(repo, f));
      expect(r).toMatchObject({ passed: false, exitCode: null, reason: "killed by SIGKILL" });
    }),
  );

  test(
    "output past the cap stops the check and fails it, even if it would print ALL PROOFS CHECK",
    withRepo(async (repo) => {
      proofRepo(repo);
      const f = fakes();
      f.mode("bend", "flood");
      const [r] = await runProofs([bendPlan], {
        ...ctx(repo, f),
        options: { ...f.options, maxOutputBytes: 1000 },
      });
      expect(r).toMatchObject({ passed: false, reason: "gave too much output (over 1000 bytes)" });
      expect(fs.statSync(r?.logPath ?? "").size).toBeLessThan(2000);
    }),
  );

  test(
    "gdp-wired check passes on a zero exit, fails otherwise, and prefers the mission repo's own pinned copy",
    withRepo(async (repo) => {
      commitFile(repo, "src/limiter.ts", "// gdp: law x: used <= limit\n");
      const f = fakes();
      const [ok] = await runProofs([gdpPlan], ctx(repo, f));
      expect(ok).toMatchObject({ passed: true });
      expect(ok?.argv).toEqual([
        path.join(f.bin, "gdp-wired"),
        "check",
        path.join(repo, "src/limiter.ts"),
        "--no-propose",
        "--json",
      ]);
      f.mode("gdp-wired", "fail");
      expect((await runProofs([gdpPlan], ctx(repo, f)))[0]).toMatchObject({
        passed: false,
        reason: "exited 1",
      });
      // A zero exit with no report read is no pass (4.6 MF6).
      f.mode("gdp-wired", "silent");
      expect((await runProofs([gdpPlan], ctx(repo, f)))[0]).toMatchObject({
        passed: false,
        reason: "exited 0 but printed no gdp-wired --json report",
      });
      f.mode("gdp-wired", "pass");
      const own = path.join(repo, "node_modules", ".bin");
      fs.mkdirSync(own, { recursive: true });
      fs.copyFileSync(path.join(f.bin, "gdp-wired"), path.join(own, "gdp-wired"));
      fs.chmodSync(path.join(own, "gdp-wired"), 0o755);
      const [pinned] = await runProofs([gdpPlan], ctx(repo, f));
      expect(pinned?.argv?.[0]).toBe(path.join(own, "gdp-wired"));
      expect(pinned?.passed).toBe(true);
    }),
  );
});

/** A mission whose one slice commits `file` with `body`. */
function oneSlice(store: CaptainStore, file: string, body: string): FakeHost {
  store.initMission({ slug: "m", goal: "Proofs" });
  store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: [`${path.dirname(file)}/**`] });
  return new FakeHost({ a: { onBuild: (req) => commitFile(req.cwd, file, body) } });
}

describe("the proof check gates the merge (4.6)", () => {
  test(
    "a failed bend check escalates as a failed bend-prover review: no judge, no reviewer, no merge",
    withRepo(async (repo, store) => {
      proofRepo(repo);
      const f = fakes();
      f.mode("bend", "fail");
      const host = oneSlice(store, "k/main.bend", "def main() -> u32:\n  0\n");
      const judge = new FakeJudge([{ answer: "retry" }]);
      await runMission(store, "m", { host, judge, ...fast, proof: f.options, wait: async () => {} });
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      expect(store.failures.escalations("m")).toMatchObject([
        { trigger: "failure", cause: { kind: "review", lens: "bend-prover" } },
      ]);
      expect(store.failures.escalations("m")[0]?.reason).toContain(
        "proof check bend on k/PROOF.bend: exited 1",
      );
      expect(judge.asked).toEqual([]);
      expect(host.started.map((r) => r.role)).toEqual(["builder"]);
    }),
  );

  test(
    "a passing bend check merges after the reviews",
    withRepo(async (repo, store) => {
      proofRepo(repo);
      const f = fakes();
      const host = oneSlice(store, "k/main.bend", "def main() -> u32:\n  0\n");
      await runMission(store, "m", { host, ...fast, proof: f.options, wait: async () => {} });
      expect(store.getSlice("m", "a")?.status).toBe("integrated");
      expect(f.args("bend")).toContain("--verdict");
    }),
  );

  test(
    "a failed gdp-wired check escalates as a failed law-guard review",
    withRepo(async (_repo, store) => {
      const f = fakes();
      f.mode("gdp-wired", "fail");
      const host = oneSlice(
        store,
        "src/limiter.ts",
        "// gdp: law used never passes the limit: used <= limit\n",
      );
      await runMission(store, "m", { host, ...fast, proof: f.options, wait: async () => {} });
      expect(store.getSlice("m", "a")?.status).toBe("blocked");
      expect(store.failures.escalations("m")).toMatchObject([
        { trigger: "failure", cause: { kind: "review", lens: "law-guard" } },
      ]);
    }),
  );

  test(
    "past three law files, the card says how many were checked, not each one",
    withRepo(async (repo, store) => {
      for (const n of ["b", "c", "d"]) commitFile(repo, `src/${n}.ts`, "// gdp: law x: used <= limit\n");
      const f = fakes();
      f.mode("gdp-wired", "fail");
      const host = oneSlice(
        store,
        "src/limiter.ts",
        "// gdp: law used never passes the limit: used <= limit\n",
      );
      await runMission(store, "m", { host, ...fast, proof: f.options, wait: async () => {} });
      const reason = store.failures.escalations("m")[0]?.reason ?? "";
      expect(reason).toContain("proof check gdp-wired on 4 law files: exited 1");
      expect(reason).not.toContain("src/b.ts");
    }),
  );

  test(
    "a passing bend-prover review is not enough: a failed proof check, or a receipt without one, refuses the merge",
    withRepo(async (repo, store) => {
      proofRepo(repo);
      const f = fakes();
      f.mode("bend", "fail");
      store.initMission({ slug: "m", goal: "Gate" });
      prepareBaseWorktree(store, "m");
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["k/**"] });
      expect(store.claimSlice("m", "a").ok).toBe(true);
      const wt = prepareSliceWorktree(store, "m", "a");
      commitFile(wt.worktreePath, "k/main.bend", "def main() -> u32:\n  0\n");
      const receipt = await verifySlice(store, "m", "a", { commands: ["true"], proof: f.options });
      expect(receipt.passed).toBe(false);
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
      const failed = integrateSlice(store, "m", "a", { postMergeCommands: ["true"] });
      expect(failed.ok).toBe(false);
      expect(failed.reason).toContain("Proof check bend on k/PROOF.bend failed: exited 1");
      // A receipt from before Captain ran proof checks: passed, but no proofs array.
      const { proofs: _drop, ...old } = receipt;
      store.recordVerifyReceipt("m", "a", { ...old, passed: true });
      const stale = integrateSlice(store, "m", "a", { postMergeCommands: ["true"] });
      expect(stale.ok).toBe(false);
      expect(stale.reason).toContain("no proof checks");
      expect(git(repo, ["rev-parse", "captain/m/integration"])).toBe(git(repo, ["rev-parse", "main"]));
    }),
  );

  test("a slice that edits LAWS.bend, SPEC.bend or laws/*.laws.ts escalates instead of merging (4.2a)", async () => {
    for (const file of ["kernel/LAWS.bend", "kernel/SPEC.bend", "laws/slice.laws.ts"]) {
      await withRepo(async (repo, store) => {
        const host = oneSlice(store, file, "# law\n");
        await runMission(store, "m", { host, ...fast, wait: async () => {} });
        expect(store.getSlice("m", "a")?.status).toBe("blocked");
        const [e] = store.failures.escalations("m");
        expect(e?.trigger).toBe("merge");
        expect(e?.reason).toContain("needs an approved law-edit card");
        expect(git(repo, ["rev-parse", "captain/m/integration"])).toBe(git(repo, ["rev-parse", "main"]));
      })();
    }
  });
});
