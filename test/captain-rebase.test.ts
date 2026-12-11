import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { rebaseInProgress, rebaseSlice } from "../src/captain/git-rebase.js";
import { prepareSliceWorktree, verifySlice } from "../src/captain/git-refinery.js";
import { decide, followUp } from "../src/captain/step/decide.js";
import { runMission } from "../src/captain/step/drive.js";
import { isRebaseConflict, REBASE_CONFLICT } from "../src/captain/step/rebase.js";
import { runStep, tracePath } from "../src/captain/step/runner.js";
import type { Effect, Snapshot } from "../src/captain/step/types.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { MissionRecord } from "../src/captain/types.js";
import {
  commitFile,
  FakeHost,
  fast,
  git,
  missionFixture,
  receipt,
  slice,
  withRepo,
} from "./step-fixtures.js";

const noWait = { wait: async () => {} };

/** One completed, verified slice `a` that adds `a/file.txt`, with a passing review per required lens. */
async function completedSlice(
  store: CaptainStore,
  slug: string,
): Promise<{ mission: MissionRecord; wt: string; patchId: string }> {
  const mission = store.initMission({ slug, goal: slug });
  store.addSlice({ missionSlug: slug, id: "a", title: "A", scopeGlobs: ["a/**"] });
  store.claimSlice(slug, "a");
  const wt = prepareSliceWorktree(store, slug, "a").worktreePath;
  commitFile(wt, "a/file.txt", "slice\n");
  store.markSliceCompleted(slug, "a");
  const rc = await verifySlice(store, slug, "a", { commands: ["true"] });
  for (const lens of rc.risk.lenses) {
    store.recordReview(slug, "a", {
      lens,
      runner: "fake",
      passed: true,
      patchId: rc.patchId,
      findings: "ok",
      recordedAt: 1,
    });
  }
  return { mission, wt, patchId: rc.patchId };
}

/** The integration worktree is clean, with no merge or rebase left in it. */
function integrationUntouched(mission: MissionRecord): void {
  expect(git(mission.integrationDir, ["status", "--porcelain"])).toBe("");
  expect(
    fs.existsSync(
      path.join(mission.repoRoot, ".git", "worktrees", path.basename(mission.integrationDir), "MERGE_HEAD"),
    ),
  ).toBe(false);
  expect(git(mission.integrationDir, ["symbolic-ref", "HEAD"])).toBe(
    `refs/heads/${mission.integrationBranch}`,
  );
}

const traced = (mission: MissionRecord): { effect: Effect; result: Record<string, unknown> }[] =>
  fs
    .readFileSync(tracePath(mission), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

describe("Captain rebase path: decide and follow-ups", () => {
  test("followUp routes a merge conflict to a rebase, and a rebase through kernel.afterConflict", () => {
    const merge: Effect = { kind: "merge", sliceId: "a" };
    const rebase: Effect = { kind: "rebase", sliceId: "a" };
    expect(followUp(merge, { ok: false, reason: "conflict", conflictFiles: ["a/f"] })).toEqual([rebase]);
    expect(followUp(merge, { ok: false, reason: "gate" })[0]?.kind).toBe("escalate");
    expect(followUp(rebase, { ok: true, clean: true, rebuilds: 0 })).toEqual([
      { kind: "verify", sliceId: "a" },
    ]);
    expect(followUp(rebase, { ok: true, clean: true, rebuilds: 1 })).toEqual([
      { kind: "verify", sliceId: "a" },
    ]);
    const first = followUp(rebase, { ok: true, clean: false, rebuilds: 0, conflictFiles: ["a/f"] });
    expect(first.map((e) => e.kind)).toEqual(["rebuild"]);
    const second = followUp(rebase, { ok: true, clean: false, rebuilds: 1, conflictFiles: ["a/f"] });
    expect(second.map((e) => e.kind)).toEqual(["block"]);
    const reason = (second[0] as Extract<Effect, { kind: "block" }>).reason;
    expect(reason.startsWith(REBASE_CONFLICT) && reason.includes("a/f")).toBe(true);
    expect(isRebaseConflict(reason)).toBe(true);
    expect(isRebaseConflict("Builder failed")).toBe(false);
    const broken = followUp(rebase, { ok: false, reason: "dirty" });
    expect(broken).toEqual([{ kind: "block", sliceId: "a", reason: "Rebase could not run: dirty" }]);
  });

  test("decide rebases a completed slice a crash left mid-rebase instead of reviewing or merging it", () => {
    const done = slice("a", "completed", { worktreePath: "/wt/a", verifyReceipt: receipt(["a/x.ts"]) });
    done.reviews =
      done.verifyReceipt?.risk.lenses.map((lens) => ({
        lens,
        runner: "f",
        passed: true,
        patchId: "p1",
        findings: "",
        recordedAt: 1,
      })) ?? [];
    const s: Snapshot = {
      mission: missionFixture("p"),
      slices: [done],
      workers: [],
      settled: [],
      observations: [],
      now: 1,
    };
    expect(decide(s)).toEqual([{ kind: "merge", sliceId: "a" }]);
    const mark = {
      missionSlug: "p",
      sliceId: "a",
      rebasing: true,
      rebuilds: 0,
      conflictFiles: [],
      conflictOnto: null,
      updatedAt: 1,
    };
    expect(decide({ ...s, rebases: [mark] })).toEqual([{ kind: "rebase", sliceId: "a" }]);
    expect(decide({ ...s, rebases: [{ ...mark, rebasing: false }] })).toEqual([
      { kind: "merge", sliceId: "a" },
    ]);
  });
});

describe("Captain rebase path: against real git", () => {
  test(
    "a merge that conflicts sends a builder once to resolve it, then a full verify and new reviews merge it",
    withRepo(async (repo, store) => {
      const mission = store.initMission({ slug: "r", goal: "r" });
      store.addSlice({ missionSlug: "r", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const mainSha = git(repo, ["rev-parse", "main"]);
      let other = "";
      const host = new FakeHost({
        a: {
          onBuild: (req, attempt) => {
            if (attempt === 1) {
              commitFile(req.cwd, "a/file.txt", "slice\n");
              commitFile(mission.integrationDir, "a/file.txt", "other\n");
              other = git(repo, ["rev-parse", mission.integrationBranch]);
            } else {
              expect(req.prompt).toContain(`git rebase ${mission.integrationBranch}`);
              expect(req.prompt).toContain("a/file.txt");
              git(req.cwd, ["rebase", "-X", "theirs", mission.integrationBranch]);
            }
          },
        },
      });
      await runMission(store, "r", { host, ...fast, ...noWait });

      const a = store.getSlice("r", "a");
      expect(a?.status).toBe("integrated");
      expect(host.started.filter((w) => w.role === "builder")).toHaveLength(2);
      const reviewed = new Set(
        host.started.filter((w) => w.role !== "builder").map((w) => w.prompt.match(/patch-id (\w+)/)?.[1]),
      );
      expect(reviewed.size).toBe(2);
      expect(store.getRebase("r", "a")).toMatchObject({
        rebasing: false,
        rebuilds: 1,
        conflictFiles: ["a/file.txt"],
      });
      const kinds = traced(mission).map(
        (l) => `${l.effect.kind}:${l.result.ok}${l.result.clean === undefined ? "" : `:${l.result.clean}`}`,
      );
      expect(kinds).toContain("rebase:true:false");
      expect(kinds).toContain("rebuild:true");
      expect(git(repo, ["rev-parse", "main"])).toBe(mainSha);
      expect(
        spawnSync("git", ["merge-base", "--is-ancestor", other, mission.integrationBranch], { cwd: repo })
          .status,
      ).toBe(0);
      integrationUntouched(mission);
    }),
  );

  test(
    "a second conflicted rebase after the one builder resolve blocks the slice with a rebase-conflict reason",
    withRepo(async (repo, store) => {
      const mission = store.initMission({ slug: "r", goal: "r" });
      store.addSlice({ missionSlug: "r", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const mainSha = git(repo, ["rev-parse", "main"]);
      let other = "";
      const host = new FakeHost({
        a: {
          onBuild: (req, attempt) => {
            if (attempt === 1) {
              commitFile(req.cwd, "a/file.txt", "slice\n");
              commitFile(mission.integrationDir, "a/file.txt", "other\n");
              other = git(repo, ["rev-parse", mission.integrationBranch]);
            } else {
              commitFile(req.cwd, "a/more.txt", "ignored the conflict\n");
            }
          },
        },
      });
      await runMission(store, "r", { host, ...fast, ...noWait });

      const a = store.getSlice("r", "a");
      expect(a?.status).toBe("blocked");
      expect(isRebaseConflict(a?.lastError ?? null)).toBe(true);
      expect(a?.lastError).toContain("a/file.txt");
      expect(host.started.filter((w) => w.role === "builder")).toHaveLength(2);
      expect(store.getRebase("r", "a")).toMatchObject({ rebasing: false, rebuilds: 1 });
      expect(git(repo, ["rev-parse", mission.integrationBranch])).toBe(other);
      expect(git(repo, ["rev-parse", "main"])).toBe(mainSha);
      integrationUntouched(mission);
      const wt = a?.worktreePath as string;
      expect(rebaseInProgress(wt)).toBe(false);
      expect(git(wt, ["symbolic-ref", "HEAD"])).toBe("refs/heads/captain/r/slice/a");
      expect(git(wt, ["status", "--porcelain"])).toBe("");
    }),
  );

  test(
    "a clean rebase after a merge conflict re-verifies and drops reviews whose patch-id changed",
    withRepo(async (repo, store) => {
      const mission = store.initMission({ slug: "r", goal: "r" });
      store.addSlice({ missionSlug: "r", id: "a", title: "A", scopeGlobs: ["a/**"] });
      const mainSha = git(repo, ["rev-parse", "main"]);
      const host = new FakeHost({
        a: {
          onBuild: (req) => {
            commitFile(req.cwd, "a/file.txt", "one\n");
            commitFile(req.cwd, "a/b.txt", "b\n");
            // Integration took the first commit as-is, then changed it: the merge conflicts, but the rebase
            // drops the already-applied commit and replays the second one cleanly.
            fs.mkdirSync(path.join(mission.integrationDir, "a"), { recursive: true });
            fs.writeFileSync(path.join(mission.integrationDir, "a/file.txt"), "one\n");
            git(mission.integrationDir, ["add", "a/file.txt"]);
            git(mission.integrationDir, ["commit", "-m", "another slice took a/file.txt"]);
            commitFile(mission.integrationDir, "a/file.txt", "uno\n");
          },
        },
      });
      await runMission(store, "r", { host, ...fast, ...noWait });

      expect(store.getSlice("r", "a")?.status).toBe("integrated");
      expect(host.started.filter((w) => w.role === "builder")).toHaveLength(1);
      const lines = traced(mission);
      const rebaseAt = lines.findIndex((l) => l.effect.kind === "rebase");
      expect(lines[rebaseAt]?.result).toMatchObject({ ok: true, clean: true });
      expect(lines[rebaseAt + 1]?.effect.kind).toBe("verify");
      const patches = [
        ...new Set(
          host.started.filter((w) => w.role !== "builder").map((w) => w.prompt.match(/patch-id (\w+)/)?.[1]),
        ),
      ];
      expect(patches).toHaveLength(2);
      expect(lines[rebaseAt + 1]?.result.patchId).toBe(patches[1]);
      expect(store.getRebase("r", "a")?.rebuilds).toBe(0);
      expect(git(repo, ["rev-parse", "main"])).toBe(mainSha);
    }),
  );

  test(
    "a clean rebase keeps reviews whose patch-id still matches: verify runs again and no reviewer starts",
    withRepo(async (repo, store) => {
      const { mission, patchId } = await completedSlice(store, "r");
      commitFile(mission.integrationDir, "other.txt", "o\n");
      const other = git(repo, ["rev-parse", mission.integrationBranch]);
      const reviews = store.getSlice("r", "a")?.reviews.length;
      store.beginRebase("r", "a");
      const host = new FakeHost();
      await runMission(store, "r", { host, ...fast, ...noWait });

      expect(host.started).toEqual([]);
      const a = store.getSlice("r", "a");
      expect(a?.status).toBe("integrated");
      expect(a?.reviews.length).toBe(reviews as number);
      const lines = traced(mission);
      expect(lines.map((l) => l.effect.kind)).toEqual(["rebase", "verify", "merge"]);
      expect(lines[0]?.result).toMatchObject({ ok: true, clean: true, onto: other });
      expect(lines[1]?.result.patchId).toBe(patchId);
      expect(lines[1]?.result.headSha).toBe(lines[0]?.result.headSha as string);
      expect(lines[0]?.result.headSha).not.toBe(lines[0]?.result.fromSha as string);
    }),
  );

  test(
    "a crash after a clean rebase, before its verify, verifies again instead of merging on the old receipt",
    withRepo(async (repo, store) => {
      const { mission, wt } = await completedSlice(store, "r");
      commitFile(mission.integrationDir, "other.txt", "o\n");
      const mainSha = git(repo, ["rev-parse", "main"]);
      const out = rebaseSlice(store, "r", "a");
      expect(out.clean).toBe(true);
      expect(store.getSlice("r", "a")?.verifyReceipt).toBeNull();
      expect(store.getRebase("r", "a")?.rebasing).toBe(false);
      const host = new FakeHost();
      await runMission(store, "r", { host, ...fast, ...noWait });

      expect(traced(mission).map((l) => `${l.effect.kind}:${l.result.ok}`)).toEqual([
        "verify:true",
        "merge:true",
      ]);
      expect(store.getSlice("r", "a")?.status).toBe("integrated");
      expect(host.started).toEqual([]);
      expect(git(repo, ["rev-parse", "main"])).toBe(mainSha);
      expect(fs.existsSync(wt)).toBe(false);
    }),
  );

  test(
    "a crash mid-rebase is recovered by the next step: aborted, branch back where it was, then a builder resolves",
    withRepo(async (repo, store) => {
      const { mission, wt } = await completedSlice(store, "r");
      commitFile(mission.integrationDir, "a/file.txt", "other\n");
      const other = git(repo, ["rev-parse", mission.integrationBranch]);
      const mainSha = git(repo, ["rev-parse", "main"]);
      const before = git(wt, ["rev-parse", "HEAD"]);
      // The crash: the mark is written and git stopped mid-rebase, with HEAD detached and the index conflicted.
      store.beginRebase("r", "a");
      expect(spawnSync("git", ["rebase", mission.integrationBranch], { cwd: wt }).status).not.toBe(0);
      expect(rebaseInProgress(wt)).toBe(true);

      const host = new FakeHost();
      const step = await runStep(store, "r", { host, ...fast });

      expect(step.applied.map((a) => `${a.effect.kind}:${a.result.ok}`)).toEqual([
        "rebase:true",
        "rebuild:true",
      ]);
      expect(step.applied[0]?.result).toMatchObject({
        clean: false,
        conflictFiles: ["a/file.txt"],
        fromSha: before,
      });
      expect(rebaseInProgress(wt)).toBe(false);
      expect(git(wt, ["symbolic-ref", "HEAD"])).toBe("refs/heads/captain/r/slice/a");
      expect(git(wt, ["rev-parse", "HEAD"])).toBe(before);
      expect(git(wt, ["status", "--porcelain"])).toBe("");
      const a = store.getSlice("r", "a");
      expect(a?.status).toBe("in_progress");
      expect(a?.verifyReceipt).toBeNull();
      expect(store.getRebase("r", "a")).toMatchObject({ rebasing: false, rebuilds: 1 });
      expect(host.started).toEqual([]);
      expect(git(repo, ["rev-parse", mission.integrationBranch])).toBe(other);
      expect(git(repo, ["rev-parse", "main"])).toBe(mainSha);
      integrationUntouched(mission);
    }),
  );

  test(
    "a rebase never writes a branch outside captain/<slug>/slice/*: it blocks and the branch is untouched",
    withRepo(async (repo, store) => {
      const { mission } = await completedSlice(store, "r");
      commitFile(mission.integrationDir, "other.txt", "o\n");
      const side = path.join(repo, ".pi", "side");
      git(repo, ["worktree", "add", "-b", "feature/x", side, "main"]);
      commitFile(side, "x.txt", "x\n");
      const featureSha = git(repo, ["rev-parse", "feature/x"]);
      const mainSha = git(repo, ["rev-parse", "main"]);
      store.setSliceWorktree("r", "a", side, "feature/x");
      store.beginRebase("r", "a");

      const step = await runStep(store, "r", { host: new FakeHost(), ...fast });

      expect(step.applied.map((a) => `${a.effect.kind}:${a.result.ok}`)).toEqual([
        "rebase:false",
        "block:true",
      ]);
      const a = store.getSlice("r", "a");
      expect(a?.status).toBe("blocked");
      expect(a?.lastError).toContain("Captain may not write feature/x");
      expect(git(repo, ["rev-parse", "feature/x"])).toBe(featureSha);
      expect(git(repo, ["rev-parse", "main"])).toBe(mainSha);
      expect(store.getRebase("r", "a")?.rebasing).toBe(false);
    }),
  );
});
