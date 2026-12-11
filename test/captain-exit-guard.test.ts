import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareBaseWorktree, prepareSliceWorktree } from "../src/captain/git-refinery.js";
import { RUN_EXIT } from "../src/captain/service/types.js";
import { commitFile, withRepo } from "./step-fixtures.js";

// Bun keeps its loop alive on its own, so these run node on the built dist/ (`bun run test` builds first).
const DIST = path.resolve(import.meta.dir, "..", "dist");
const dist = (p: string) => JSON.stringify(path.join(DIST, p));

/** Runs `body` as an ESM script under node, in the same shape as cli.ts's entry. */
function node(body: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-exit-"));
  try {
    const file = path.join(dir, "run.mjs");
    fs.writeFileSync(file, body);
    return spawnSync("node", [file], { encoding: "utf8", timeout: 30_000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("a pending run never exits 0 under node (4.6 M1)", () => {
  test(
    "a verify command past its timeout writes its receipt and the process exits nonzero",
    withRepo(async (repo, store) => {
      store.initMission({ slug: "m", goal: "Hang" });
      prepareBaseWorktree(store, "m");
      store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
      expect(store.claimSlice("m", "a").ok).toBe(true);
      const wt = prepareSliceWorktree(store, "m", "a");
      commitFile(wt.worktreePath, "a/x.txt", "x\n");
      const r = node(`import { exitWhenSettled } from ${dist("cli.js")};
import { verifySlice } from ${dist("captain/git-refinery.js")};
import { CaptainStore } from ${dist("captain/store.js")};
exitWhenSettled((async () => {
  const store = new CaptainStore(${JSON.stringify(repo)});
  try {
    const r = await verifySlice(store, "m", "a", {
      commands: ["sleep 30"],
      commandLimits: { timeoutMs: 200, killGraceMs: 300 },
    });
    console.log("RECEIPT " + JSON.stringify(r.commands[0]));
    return r.passed ? 0 : 1;
  } finally {
    store.close();
  }
})());
`);
      expect(r.stdout).toContain('"reason":"timed out after 200 ms"');
      expect(r.status).toBe(RUN_EXIT.blocked);
      expect(store.getSlice("m", "a")?.verifyReceipt?.passed).toBe(false);
    }),
  );

  test("a run that never settles exits RUN_EXIT.error, and a settled one exits with its code", () => {
    const pending = node(`import { exitWhenSettled } from ${dist("cli.js")};
exitWhenSettled(new Promise(() => {}));
`);
    expect(pending.stderr).toContain("work still pending");
    expect(pending.status).toBe(RUN_EXIT.error);
    const done = node(`import { exitWhenSettled } from ${dist("cli.js")};
exitWhenSettled(new Promise((r) => setTimeout(() => r(3), 50)));
`);
    expect(done.status).toBe(RUN_EXIT.paused);
  });
});
