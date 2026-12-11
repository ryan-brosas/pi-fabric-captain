import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  rebaseInProgress,
  rebaseSlice,
  rebasingBranch,
  recoverSliceRebase,
  sliceWorktree,
} from "../src/captain/git-rebase.js";
import {
  classifyMergeTree,
  MERGE_TREE_MAX_BUFFER,
  mergeConflicts,
  prepareSliceWorktree,
  verifySlice,
} from "../src/captain/git-refinery.js";
import { decide } from "../src/captain/step/decide.js";
import { runMission } from "../src/captain/step/drive.js";
import { fileList, MAX_NAMED_FILES } from "../src/captain/step/rebase.js";
import { runStep } from "../src/captain/step/runner.js";
import type { Snapshot } from "../src/captain/step/types.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { MissionRecord, RebaseRecord } from "../src/captain/types.js";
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

/** One completed, verified slice `a` that adds `a/file.txt`, with a passing review per required lens. */
async function completedSlice(
  store: CaptainStore,
  slug: string,
): Promise<{ mission: MissionRecord; wt: string }> {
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
  return { mission, wt };
}

const eventCount = (store: CaptainStore): number =>
  Number(
    (
      (store as unknown as { db: { prepare(sql: string): { get(): unknown } } }).db
        .prepare("SELECT COUNT(*) AS n FROM events")
        .get() as { n: number }
    ).n,
  );

const setBranch = (store: CaptainStore, slug: string, id: string, branch: string): void => {
  (store as unknown as { db: { prepare(sql: string): { run(...a: unknown[]): unknown } } }).db
    .prepare("UPDATE slices SET branch_name = ? WHERE mission_slug = ? AND id = ?")
    .run(branch, slug, id);
};

/** A completed slice `a` whose last rebase conflicted on head `h`, with no rebuild yet. */
function awaitingSnapshot(
  extra: Snapshot["slices"],
  head = "h",
  rebase: Partial<RebaseRecord> = {},
): Snapshot {
  const record: RebaseRecord = {
    missionSlug: "p",
    sliceId: "a",
    rebasing: false,
    rebuilds: 0,
    conflictFiles: ["a/file.txt"],
    conflictOnto: "h",
    updatedAt: 1,
    ...rebase,
  };
  const a = slice("a", "completed", { verifyReceipt: receipt(["a/file.txt"]), worktreePath: "/wt/a" });
  const reviews = receipt(["a/file.txt"]).risk.lenses.map((lens) => ({
    lens,
    runner: "fake",
    passed: true,
    patchId: "p1",
    findings: "ok",
    recordedAt: 1,
  }));
  return {
    mission: missionFixture("p"),
    slices: [{ ...a, reviews }, ...extra],
    workers: [],
    settled: [],
    observations: [],
    rebases: [record],
    integrationHead: head,
    now: 1,
  };
}

describe("Captain rebase path: a rebuild waiting on the scope lease (4.4a fix review)", () => {
  test(
    "a rebuild waiting on the scope lease waits intervalMs between steps with no new events, and starts once the overlapping slice ends",
    withRepo(async (_repo, store) => {
      const { mission } = await completedSlice(store, "r");
      store.addSlice({ missionSlug: "r", id: "b", title: "B", scopeGlobs: ["a/sub/**"] });
      commitFile(mission.integrationDir, "a/file.txt", "other\n");
      const host = new FakeHost({ a: { hang: true }, b: { hang: true } });
      const before = git(mission.repoRoot, ["rev-parse", "captain/r/slice/a"]);
      const perWait: number[] = [];
      let waits = 0;
      let steps = 0;
      const done = new Error("rebuild started");
      const wait = async (ms: number): Promise<void> => {
        expect(ms).toBe(7);
        waits += 1;
        perWait.push(eventCount(store));
        if (host.started.some((w) => w.sliceId === "a" && w.role === "builder")) throw done;
        if (waits === 6) store.releaseSlice("r", "b", "done elsewhere", "blocked");
      };
      const run = runMission(store, "r", {
        host,
        ...fast,
        maxSteps: 40,
        intervalMs: 7,
        wait,
        onStep: () => {
          steps += 1;
        },
      });
      await expect(run).rejects.toBe(done);

      // While b held its lease: one wait per idle step, and nothing written between them.
      const held = perWait.slice(1, 6);
      expect(new Set(held).size).toBe(1);
      expect(steps).toBeLessThan(20);
      expect(git(mission.repoRoot, ["rev-parse", "captain/r/slice/a"])).toBe(before);
      // Then the rebuild went through: a is back in progress with one rebuild and its own builder.
      expect(store.getSlice("r", "a")?.status).toBe("in_progress");
      expect(store.getRebase("r", "a")?.rebuilds).toBe(1);
      expect(host.started.filter((w) => w.sliceId === "a" && w.role === "builder")).toHaveLength(1);
    }),
  );

  test("decide holds a slice awaiting its rebuild while an overlapping slice is in progress, and retries it once the integration head moves", () => {
    const b = slice("b", "in_progress", { scopeGlobs: ["a/sub/**"], worktreePath: "/wt/b" });
    const held = awaitingSnapshot([b]);
    expect(decide(held).filter((e) => e.sliceId === "a")).toEqual([]);
    expect(decide(awaitingSnapshot([b], "moved"))).toContainEqual({ kind: "merge", sliceId: "a" });
    expect(decide(awaitingSnapshot([{ ...b, status: "blocked" }]))).toContainEqual({
      kind: "merge",
      sliceId: "a",
    });
  });

  test("a slice waiting for a rebuild gets the scope lease before an overlapping pending slice", () => {
    const c = slice("c", "pending", { scopeGlobs: ["a/**"] });
    const d = slice("d", "pending", { scopeGlobs: ["d/**"] });
    const effects = decide(awaitingSnapshot([c, d]));
    expect(effects).not.toContainEqual({ kind: "claim", sliceId: "c" });
    expect(effects).toContainEqual({ kind: "claim", sliceId: "d" });
    expect(effects).toContainEqual({ kind: "merge", sliceId: "a" });
    // Even once the head moves (an unrelated merge), a may still need its rebuild, so it keeps holding c back.
    const moved = decide(awaitingSnapshot([c, d], "moved"));
    expect(moved).not.toContainEqual({ kind: "claim", sliceId: "c" });
    expect(moved).toContainEqual({ kind: "merge", sliceId: "a" });
  });

  test("a slice that used its rebuild, is mid-rebase, or is blocked holds no scope and does not wait", () => {
    const b = slice("b", "in_progress", { scopeGlobs: ["a/sub/**"], worktreePath: "/wt/b" });
    const c = slice("c", "pending", { scopeGlobs: ["a/**"] });
    // Rebuild used: a merges (and blocks on a second conflict) instead of waiting behind b, and c is claimed.
    const used = decide(awaitingSnapshot([c], "h", { rebuilds: 1 }));
    expect(used).toContainEqual({ kind: "claim", sliceId: "c" });
    expect(decide(awaitingSnapshot([b], "h", { rebuilds: 1 }))).toContainEqual({
      kind: "merge",
      sliceId: "a",
    });
    // Mid-rebase (mark still set): rebasePhase recovers it; it holds nothing meanwhile.
    const marked = decide(awaitingSnapshot([c], "h", { rebasing: true }));
    expect(marked).toContainEqual({ kind: "claim", sliceId: "c" });
    expect(marked).toContainEqual({ kind: "rebase", sliceId: "a" });
    // Blocked (escalated as a card): it holds nothing.
    const blocked = awaitingSnapshot([c]);
    blocked.slices[0] = { ...blocked.slices[0], status: "blocked" };
    expect(decide(blocked)).toContainEqual({ kind: "claim", sliceId: "c" });
  });

  test(
    "an unrelated commit that moves the integration head does not let an overlapping pending slice claim ahead of a's rebuild (P2)",
    withRepo(async (_repo, store) => {
      const { mission } = await completedSlice(store, "r");
      commitFile(mission.integrationDir, "a/file.txt", "other\n");
      store.addSlice({ missionSlug: "r", id: "b", title: "B", scopeGlobs: ["a/sub/**"] });
      const host = new FakeHost({ a: { hang: true }, b: { hang: true }, c: { hang: true } });
      await runStep(store, "r", { host, ...fast });
      expect(store.getRebase("r", "a")?.conflictOnto).not.toBeNull();
      store.addSlice({ missionSlug: "r", id: "c", title: "C", scopeGlobs: ["a/other/**"] });
      await runStep(store, "r", { host, ...fast });
      commitFile(mission.integrationDir, "d/x.txt", "unrelated\n");
      const s3 = await runStep(store, "r", { host, ...fast });
      expect(s3.applied.map((x) => x.effect)).not.toContainEqual({ kind: "claim", sliceId: "c" });
      expect(store.getSlice("r", "c")?.status).toBe("pending");
      // Once b ends, a gets its rebuild ahead of c, and the rebuild clears the head it conflicted on.
      store.releaseSlice("r", "b", "done elsewhere", "blocked");
      await runStep(store, "r", { host, ...fast });
      expect(store.getSlice("r", "a")?.status).toBe("in_progress");
      expect(store.getSlice("r", "c")?.status).toBe("pending");
      expect(store.getRebase("r", "a")).toMatchObject({ rebuilds: 1, conflictOnto: null });
    }),
  );
});

describe("Captain rebase path: guards pinned by tests (4.4a fix review)", () => {
  test(
    "sliceWorktree refuses a sibling of the worktrees root that shares its prefix (worktrees-evil)",
    withRepo(async (_repo, store) => {
      const { mission, wt } = await completedSlice(store, "r");
      expect(sliceWorktree(mission, wt, "a")).toBe(fs.realpathSync(wt));
      const sibling = path.join(mission.driveDir, "worktrees-evil");
      fs.mkdirSync(sibling);
      fs.writeFileSync(path.join(sibling, ".git"), "gitdir: /nowhere\n");
      expect(() => sliceWorktree(mission, sibling, "a")).toThrow(/is not under/);
    }),
  );

  test(
    "recoverSliceRebase refuses a branch that is not a captain slice branch, and leaves its rebase alone",
    withRepo(async (_repo, store) => {
      const { mission, wt } = await completedSlice(store, "r");
      commitFile(mission.integrationDir, "a/file.txt", "other\n");
      git(wt, ["checkout", "-q", "-b", "feature"]);
      expect(spawnSync("git", ["rebase", mission.integrationBranch], { cwd: wt }).status).not.toBe(0);
      setBranch(store, "r", "a", "feature");
      store.beginRebase("r", "a");
      expect(() => recoverSliceRebase(store, "r", "a")).toThrow(/may not write feature/);
      expect(rebaseInProgress(wt)).toBe(true);
      expect(store.getRebase("r", "a")?.rebasing).toBe(true);
    }),
  );

  test(
    "rebase --abort runs with hooks off: a hook that writes a file does not run",
    withRepo(async (_repo, store) => {
      const { mission, wt } = await completedSlice(store, "r");
      commitFile(mission.integrationDir, "a/file.txt", "other\n");
      expect(spawnSync("git", ["rebase", mission.integrationBranch], { cwd: wt }).status).not.toBe(0);
      store.beginRebase("r", "a");
      const marker = path.join(os.tmpdir(), `captain-hook-ran-${process.pid}-${Date.now()}`);
      const hooks = path.resolve(wt, git(wt, ["rev-parse", "--git-common-dir"]), "hooks");
      fs.mkdirSync(hooks, { recursive: true });
      for (const name of ["post-checkout", "reference-transaction", "post-rewrite"]) {
        fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\necho ${name} >> ${marker}\n`, { mode: 0o755 });
      }
      try {
        recoverSliceRebase(store, "r", "a");
        expect(rebaseInProgress(wt)).toBe(false);
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        fs.rmSync(marker, { force: true });
      }
    }),
  );

  test(
    "rebasingBranch reads head-name from rebase-apply too (git rebase --apply)",
    withRepo(async (_repo, store) => {
      const { mission, wt } = await completedSlice(store, "r");
      commitFile(mission.integrationDir, "a/file.txt", "other\n");
      const res = spawnSync("git", ["rebase", "--apply", mission.integrationBranch], { cwd: wt });
      expect(res.status).not.toBe(0);
      const applyDir = path.resolve(wt, git(wt, ["rev-parse", "--git-path", "rebase-apply"]));
      expect(fs.existsSync(applyDir)).toBe(true);
      expect(rebasingBranch(wt)).toBe("refs/heads/captain/r/slice/a");
    }),
  );

  test("conflict file names are stripped of format characters such as U+202E", () => {
    expect(fileList(["a/\u202Egnp.exe\u200B\uFEFF"])).toBe("a/gnp.exe");
  });

  test(
    "Captain's rebase passes --no-rebase-merges: rebase.rebaseMerges in repo config does not replay merges",
    withRepo(async (_repo, store) => {
      const { mission, wt } = await completedSlice(store, "r");
      git(wt, ["checkout", "-q", "-b", "side"]);
      commitFile(wt, "a/side.txt", "side\n");
      git(wt, ["checkout", "-q", "captain/r/slice/a"]);
      git(wt, ["merge", "-q", "--no-ff", "-m", "merge side", "side"]);
      commitFile(mission.integrationDir, "other.txt", "o\n");
      git(mission.repoRoot, ["config", "rebase.rebaseMerges", "true"]);
      store.markSliceCompleted("r", "a");
      const out = rebaseSlice(store, "r", "a");
      expect(out.clean).toBe(true);
      expect(git(wt, ["rev-list", "--merges", `${out.onto}..HEAD`])).toBe("");
    }),
  );

  test(
    "mergeConflicts never runs a core.fsmonitor hook from repo config",
    withRepo(async (_repo, store) => {
      const { mission } = await completedSlice(store, "r");
      commitFile(mission.integrationDir, "a/file.txt", "other\n");
      const marker = path.join(os.tmpdir(), `captain-fsmonitor-ran-${process.pid}-${Date.now()}`);
      const hook = path.join(mission.driveDir, "fsmonitor.sh");
      fs.writeFileSync(hook, `#!/bin/sh\necho ran >> ${marker}\nexit 1\n`, { mode: 0o755 });
      git(mission.repoRoot, ["config", "core.fsmonitor", hook]);
      try {
        const head = git(mission.integrationDir, ["rev-parse", "HEAD"]);
        expect(mergeConflicts(mission.integrationDir, "captain/r/slice/a", head).files).toEqual([
          "a/file.txt",
        ]);
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        fs.rmSync(marker, { force: true });
      }
    }),
  );

  test("mergeConflicts reports a conflict, not an error, when the conflicted names pass its output cap", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "captain-merge-tree-"));
    try {
      const sh = (args: string[], opts: { input?: string; env?: NodeJS.ProcessEnv } = {}): string => {
        const res = spawnSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 64 << 20, ...opts });
        if (res.status !== 0) throw new Error(`git ${args[0]}: ${res.stderr}`);
        return res.stdout.trim();
      };
      sh(["init", "-q", "-b", "main"]);
      // About 3,800-character paths sharing one deep folder, so few files pass the cap; the trees are built
      // straight from blobs through a scratch index, with no files on disk.
      const dir = Array.from({ length: 18 }, (_, i) => `${i}${"d".repeat(199)}`).join("/");
      const paths = Array.from(
        { length: Math.ceil(MERGE_TREE_MAX_BUFFER / dir.length) + 50 },
        (_, i) => `${dir}/${String(i).padStart(5, "0")}${"f".repeat(150)}`,
      );
      expect(paths.reduce((n, p) => n + p.length + 1, 0)).toBeGreaterThan(MERGE_TREE_MAX_BUFFER);
      const env = { ...process.env, GIT_INDEX_FILE: path.join(repo, ".git", "scratch-index") };
      const ident = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
      const commit = (content: string, parent?: string): string => {
        const blob = sh(["hash-object", "-w", "--stdin"], { input: content });
        fs.rmSync(env.GIT_INDEX_FILE, { force: true });
        sh(["update-index", "--index-info"], {
          input: paths.map((p) => `100644 ${blob}\t${p}\n`).join(""),
          env,
        });
        const tree = sh(["write-tree"], { env });
        return sh([...ident, "commit-tree", tree, "-m", content, ...(parent ? ["-p", parent] : [])]);
      };
      const base = commit("base\n");
      sh(["update-ref", "refs/heads/b", commit("ours\n", base)]);
      const head = commit("theirs\n", base);

      const probe = mergeConflicts(repo, "b", head);
      expect(probe.error).toBeUndefined();
      const files = probe.files ?? [];
      expect(files.length).toBeGreaterThan(MAX_NAMED_FILES);
      expect(files.length).toBeLessThan(paths.length);
      const known = new Set(paths);
      expect(files.every((f) => known.has(f))).toBe(true);
      expect(fileList(files)).toMatch(/ and \d+ more$/);
      expect(probe.truncated).toBe(true);
      expect(fileList(files, probe.truncated)).toMatch(/ and at least \d+ more$/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("mergeConflicts reports an error, not a conflict, when only stderr passes its output cap", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "captain-merge-tree-"));
    try {
      const sh = (args: string[]): string => {
        const res = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
        if (res.status !== 0) throw new Error(`git ${args[0]}: ${res.stderr}`);
        return res.stdout.trim();
      };
      const ident = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
      const commit = (content: string): string => {
        fs.writeFileSync(path.join(repo, "f"), content);
        sh(["add", "f", ".gitattributes"]);
        sh([...ident, "commit", "-q", "-m", content]);
        return sh(["rev-parse", "HEAD"]);
      };
      sh(["init", "-q", "-b", "main"]);
      fs.writeFileSync(path.join(repo, ".gitattributes"), "f merge=noisy\n");
      const base = commit("base\n");
      sh(["checkout", "-q", "-b", "b"]);
      commit("ours\n");
      sh(["checkout", "-q", "--detach", base]);
      const head = commit("theirs\n");
      // A clean merge whose driver writes more than the cap to stderr.
      const quiet = "cp %B %A; exit 0";
      sh(["config", "merge.noisy.driver", quiet]);
      expect(mergeConflicts(repo, "b", head)).toEqual({ files: null });
      sh(["config", "merge.noisy.driver", `head -c ${MERGE_TREE_MAX_BUFFER + 4096} /dev/zero >&2; ${quiet}`]);
      const probe = mergeConflicts(repo, "b", head);
      expect(probe.files).toBeNull();
      expect(probe.error).toBeString();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("classifyMergeTree: a stdout overflow is a conflict only with the cap reached and a whole name read", () => {
    const cap = 16;
    const enobufs = Object.assign(new Error("spawnSync git ENOBUFS"), { code: "ENOBUFS" });
    const killed = { status: null, stderr: "", error: enobufs };
    expect(classifyMergeTree({ status: 0, stdout: "tree\0", stderr: "" }, cap)).toEqual({ files: null });
    expect(classifyMergeTree({ status: 1, stdout: "tree\0a\0b\0a\0", stderr: "" }, cap)).toEqual({
      files: ["a", "b"],
    });
    // Stdout over the cap with names: a truncated conflict, last (possibly cut) name dropped.
    const over = "tree\0aaaa\0bbbb\0cut";
    expect(over.length).toBeGreaterThanOrEqual(cap);
    expect(classifyMergeTree({ ...killed, stdout: over }, cap)).toEqual({
      files: ["aaaa", "bbbb"],
      truncated: true,
    });
    // Stdout over the cap with no NUL: no name read, so an error, never a conflict with no file named.
    const noName = classifyMergeTree({ ...killed, stdout: "x".repeat(cap + 1) }, cap);
    expect(noName.files).toBeNull();
    expect(noName.error).toBeString();
    // Node's combined stdout+stderr budget: ENOBUFS with names read but stdout under the cap is an error.
    const under = "tree\0a\0b\0";
    expect(under.length).toBeLessThan(cap);
    const combined = classifyMergeTree({ ...killed, stdout: under }, cap);
    expect(combined.files).toBeNull();
    expect(combined.error).toBeString();
    const empty = classifyMergeTree({ ...killed, stdout: "" }, cap);
    expect(empty.files).toBeNull();
    expect(empty.error).toBeString();
    // Killed from outside (no ENOBUFS): an error even with names on stdout.
    expect(classifyMergeTree({ status: null, stdout: over, stderr: "" }, cap)).toEqual({
      files: null,
      error: "exit null",
    });
  });
});
