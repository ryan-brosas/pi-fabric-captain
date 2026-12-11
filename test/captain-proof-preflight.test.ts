import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serviceDrive } from "../src/captain/service/lifecycle.js";
import { sweepOldPreflights } from "../src/captain/service/proof-preflight.js";
import { startMission } from "../src/captain/service/start.js";
import { resolveTools, toolNames } from "../src/captain/service/tools.js";
import { until } from "./driver-lock-harness.js";
import {
  harness,
  override,
  plan,
  refusedWith,
  rules,
  systemctlCalls,
  writeTools,
} from "./service-harness.js";
import { commitFile, git, withRepo } from "./step-fixtures.js";

const tmpPreflights = () =>
  fs
    .readdirSync(os.tmpdir())
    .filter((f) => f.startsWith("captain-proof-preflight-"))
    .sort();

const tool = (dir: string, name: string, body: string) =>
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

const GO_LAW = "package lim\n\n// gdp: law capped: Used <= Limit\ntype L struct{ Used, Limit uint }\n";

describe("start checks every law and PROOF.bend once, at the base (Q49 B, 4.6b)", () => {
  test(
    "a repo with no PROOF.bend and no law skips it all: no clone, no check, no line",
    withRepo(async (repo, store) => {
      plan(store);
      const h = harness();
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        expect(h.calls.some((c) => c.includes("clone"))).toBe(false);
        expect(h.lines.join("\n")).not.toContain("checking proofs");
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "a passing check says how long it took, and runs bend with the unit's PATH, not the caller's",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const h = harness(toolNames(true));
      const seen = path.join(h.tmp, "bend-path");
      tool(
        h.bin,
        "bend",
        `[ "$2" = --verdict ] || { echo Bend; exit 0; }\necho "$PATH" > '${seen}'\necho "ALL PROOFS CHECK"`,
      );
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.refusals).toEqual([]);
        expect(r.code).toBe(0);
        const sha = git(repo, ["rev-parse", "HEAD"]).slice(0, 12);
        expect(h.lines).toContain(`checking proofs at main (${sha}): 1 check(s), each stopped after 10 min`);
        expect(h.lines.some((l) => /^proofs at main checked in \d+\.\d s$/.test(l))).toBe(true);
        // bend's own folders first (as verify runs it), then exactly the unit's PATH: none of the caller's.
        const unitPath = /^Environment="PATH=(.*)"$/m.exec(fs.readFileSync(r.unitPath ?? "", "utf8"))?.[1];
        expect(unitPath).toBe(`${h.bin}:/usr/bin:/bin`);
        expect(fs.readFileSync(seen, "utf8").trim()).toBe(`${h.bin}:${unitPath}`);
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "a PROOF.bend failing at the base refuses with what failed and what to do, and writes nothing",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const h = harness(toolNames(true));
      tool(
        h.bin,
        "bend",
        `[ "$2" = --verdict ] || { echo Bend; exit 0; }\nprintf 'SOME PROOFS FAIL\\nLocation: a_ok\\n'; exit 1`,
      );
      const before = tmpPreflights();
      const status = git(repo, ["status", "--porcelain", "--ignored"]);
      try {
        const r = await refusedWith(h, repo, "proof-fails");
        const sha = git(repo, ["rev-parse", "HEAD"]).slice(0, 12);
        expect(r.refusals).toHaveLength(1);
        const reason = r.refusals[0]?.reason ?? "";
        expect(reason).toStartWith(
          `bend --verdict on k/PROOF.bend at main (${sha}): exited 1 at a_ok; fix it on main, then start again (log: `,
        );
        expect(h.lines).toContain(`  proof-fails: ${reason}`);
        // The clone is gone; only the log stays, in the temp folder the reason names.
        const log = /\(log: (.+)\)$/.exec(reason)?.[1] ?? "";
        expect(fs.readFileSync(log, "utf8")).toContain("Location: a_ok");
        const kept = tmpPreflights().filter((d) => !before.includes(d));
        expect(kept).toHaveLength(1);
        expect(fs.readdirSync(path.join(os.tmpdir(), kept[0] ?? ""))).toEqual(["logs"]);
        fs.rmSync(path.join(os.tmpdir(), kept[0] ?? ""), { recursive: true, force: true });
        // Nothing in the repo: no worktree, no new file, mission not marked started.
        expect(git(repo, ["worktree", "list"]).split("\n")).toHaveLength(1);
        expect(git(repo, ["status", "--porcelain", "--ignored"])).toBe(status);
        expect(store.meter.startedMissions().has("m")).toBe(false);
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "it checks the integration branch when there is one, not main",
    withRepo(async (repo, store) => {
      plan(store);
      git(repo, ["checkout", "-q", "-b", "captain/m/integration"]);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const sha = git(repo, ["rev-parse", "HEAD"]).slice(0, 12);
      git(repo, ["checkout", "-q", "main"]);
      const h = harness(toolNames(true));
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        expect(h.lines).toContain(
          `checking proofs at captain/m/integration (${sha}): 1 check(s), each stopped after 10 min`,
        );
        // bend and lean are pinned for the base's PROOF.bend, though main has none.
        expect(fs.readFileSync(r.unitPath ?? "", "utf8")).toContain(h.bin);
        expect(h.calls.some((c) => c[0] === "systemd-run" && c.includes(path.join(h.bin, "lean")))).toBe(
          true,
        );
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "N2 (Q56 A): a check failing at the integration branch says where it is checked out and to merge from the base",
    withRepo(async (repo, store) => {
      plan(store);
      git(repo, ["checkout", "-q", "-b", "captain/m/integration"]);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const sha = git(repo, ["rev-parse", "HEAD"]).slice(0, 12);
      git(repo, ["checkout", "-q", "main"]);
      const h = harness(toolNames(true));
      tool(
        h.bin,
        "bend",
        `[ "$2" = --verdict ] || { echo Bend; exit 0; }\nprintf 'SOME PROOFS FAIL\\nLocation: a_ok\\n'; exit 1`,
      );
      const before = tmpPreflights();
      try {
        const r = await refusedWith(h, repo, "proof-fails");
        const dir = store.getMission("m")?.integrationDir;
        expect(r.refusals[0]?.reason).toStartWith(
          `bend --verdict on k/PROOF.bend at captain/m/integration (${sha}): exited 1 at a_ok; fix it on captain/m/integration (checked out at ${dir}; commit the fix there, or merge it from main), then start again (log: `,
        );
      } finally {
        for (const d of tmpPreflights().filter((d) => !before.includes(d)))
          fs.rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true });
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "a Go law needs go on PATH: refused when missing; pinned and probed with `go version` when found",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "go/go.mod", "module lim\n\ngo 1.22\n");
      commitFile(repo, "go/lim.go", GO_LAW);
      const h = harness();
      try {
        writeTools(h.bin, ["gdp-wired"]);
        const r = await refusedWith(h, repo, "tool-missing");
        expect(r.refusals).toContainEqual({
          rule: "tool-missing",
          reason: "go is not on PATH, but gdp-wired check runs it for go/lim.go",
        });
        writeTools(h.bin, ["go"]);
        const ok = await startMission(repo, "m", h.deps);
        expect(ok.refusals).toEqual([]);
        expect(ok.code).toBe(0);
        expect(h.calls).toContainEqual(
          expect.arrayContaining(["systemd-run", path.join(h.bin, "go"), "version"]),
        );
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "laws gdp-wired can't read where they sit, and a BOM, are each named with what to do, in one refusal",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "go/go.mod", "module lim\n\ngo 1.22\n");
      commitFile(repo, "go/lim_test.go", GO_LAW);
      commitFile(repo, "rs/Cargo.toml", '[package]\nname = "lim"\nversion = "0.1.0"\n');
      commitFile(repo, "rs/src/inner/mod.rs", "// gdp: law capped: used <= limit\npub struct L;\n");
      commitFile(repo, "py/lim.py", "\ufeff# gdp: law capped: used <= limit\nclass L: pass\n");
      const h = harness();
      writeTools(h.bin, ["gdp-wired", "go", "cargo", "rustc", "python3"]);
      try {
        const r = await refusedWith(h, repo, "law-unread");
        expect(r.refusals).toEqual([
          {
            rule: "law-unread",
            reason: "go/lim_test.go: gdp-wired doesn't read laws in Go test or spec files; move the law",
          },
          {
            rule: "law-bom",
            reason:
              "py/lim.py: starts with a UTF-8 byte order mark, which gdp-wired's reader can't parse; save it without the BOM",
          },
          {
            rule: "law-unread",
            reason:
              "rs/src/inner/mod.rs: gdp-wired doesn't read laws in nested Rust modules, only in its crate's src/*.rs; move the law",
          },
        ]);
        expect(h.lines).toContain("start m refused:");
        expect(systemctlCalls(h)).toEqual([]);
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  const realNode = resolveTools(["node"], process.env.PATH ?? "").pins[0]?.path;
  test.skipIf(!realNode)(
    "with the real gdp-wired: a law already broken at the base is refused, naming the law",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(
        repo,
        "src/law.ts",
        "export class T {\n  used = 0;\n  // gdp: law capped: used <= 100\n  hit(n: number): void {\n    this.used += n;\n  }\n}\n",
      );
      const h = harness();
      // The real node and the repo's pinned gdp-wired, ahead of the fakes.
      const real = path.join(h.tmp, "real");
      fs.mkdirSync(real);
      fs.symlinkSync(realNode as string, path.join(real, "node"));
      const gdp = path.resolve(import.meta.dir, "../node_modules/gdp-wired/dist/core/cli.js");
      fs.symlinkSync(gdp, path.join(real, "gdp-wired"));
      h.deps.searchPath = `${real}:${h.bin}`;
      // gdp-wired runs `#!/usr/bin/env node`, which the unit's PATH resolves: no fake node on it.
      fs.rmSync(path.join(h.bin, "node"));
      try {
        const r = await refusedWith(h, repo, "proof-fails");
        const sha = git(repo, ["rev-parse", "HEAD"]).slice(0, 12);
        expect(rules(r)).toEqual(["proof-fails"]);
        expect(r.refusals[0]?.reason).toStartWith(
          `gdp-wired check at main (${sha}): src/law.ts capped: broken`,
        );
        const log = /\(log: (.+)\)$/.exec(r.refusals[0]?.reason ?? "")?.[1] ?? "";
        fs.rmSync(path.dirname(path.dirname(log)), { recursive: true, force: true });
      } finally {
        h.cleanup();
      }
    }),
    180_000,
  );

  test(
    "MF2: a toolchain found in a folder inside the repo is refused, so it never joins the unit's PATH",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "go/go.mod", "module lim\n\ngo 1.22\n");
      commitFile(repo, "go/lim.go", GO_LAW);
      const inRepo = path.join(repo, "tools", "bin");
      writeTools(inRepo, ["go"]);
      fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "tools/\n");
      const h = harness();
      writeTools(h.bin, ["gdp-wired"]);
      h.deps.searchPath = `${inRepo}:${h.bin}`;
      try {
        const r = await refusedWith(h, repo, "unit-code-in-repo");
        const root = fs.realpathSync(repo);
        expect(r.refusals).toContainEqual({
          rule: "unit-code-in-repo",
          reason: `go ${path.join(root, "tools", "bin", "go")} is inside the mission repo ${root}`,
        });
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "nit 2, 3: the base is checked out with the repo's own filters, runs no hook, and writes nothing in .git",
    withRepo(async (repo, store) => {
      plan(store);
      git(repo, ["config", "filter.up.smudge", "tr a-z A-Z"]);
      commitFile(repo, ".gitattributes", "*.bend filter=up\n");
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const h = harness(toolNames(true));
      const [seen, hooked, hooks] = ["seen", "hooked", "hooks"].map((n) => path.join(h.tmp, n));
      fs.mkdirSync(hooks as string);
      for (const hook of ["post-checkout", "post-index-change", "reference-transaction"])
        tool(hooks as string, hook, `echo ${hook} >> '${hooked}'`);
      git(repo, ["config", "core.hooksPath", hooks as string]);
      tool(h.bin, "bend", `[ "$2" = --verdict ] || { echo Bend; exit 0; }\ncat "$1" > '${seen}'\nexit 1`);
      const gitDir = () =>
        spawnSync("find", [".", "-printf", "%P %s %T@\\n"], {
          cwd: path.join(repo, ".git"),
          encoding: "utf8",
        })
          .stdout.split("\n")
          .sort()
          .join("\n");
      const before = gitDir();
      try {
        const r = await refusedWith(h, repo, "proof-fails");
        expect(fs.readFileSync(seen as string, "utf8")).toBe("# PROOFS\n");
        expect(fs.existsSync(hooked as string)).toBe(false);
        expect(gitDir()).toBe(before);
        const log = /\(log: (.+)\)$/.exec(r.refusals[0]?.reason ?? "")?.[1] ?? "";
        fs.rmSync(path.dirname(path.dirname(log)), { recursive: true, force: true });
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "nit 5: it says it is checking before the checkout, and a failed checkout leaves no temp folder",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const h = harness(toolNames(true));
      h.deps.run = override(h.deps.run, (_f, args) => (args.includes("read-tree") ? "!boom" : null));
      const before = tmpPreflights();
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(2);
        const sha = git(repo, ["rev-parse", "HEAD"]).slice(0, 12);
        const at = h.lines.indexOf(`checking proofs at main (${sha}): 1 check(s), each stopped after 10 min`);
        expect(at).toBeGreaterThanOrEqual(0);
        expect(h.lines.slice(at + 1).join("\n")).toContain("git read-tree");
        expect(tmpPreflights()).toEqual(before);
        expect(systemctlCalls(h)).toEqual([]);
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );

  test(
    "nit 4: a later start removes earlier starts' temp folders whose process is gone, and only those",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-tmp-"));
      const was = process.env.TMPDIR;
      const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
      const dead = spawnSync("true").pid;
      const dir = (name: string) => path.join(tmp, `captain-proof-preflight-${name}`);
      const target = path.join(tmp, "elsewhere");
      for (const name of [
        `${dead}-aaaaaa`,
        `${sleeper.pid}-bbbbbb`,
        `${process.pid}-cccccc`,
        "dddddd",
        target,
      ])
        fs.mkdirSync(path.join(name === target ? target : dir(name), "logs"), { recursive: true });
      fs.symlinkSync(target, dir(`${dead}-eeeeee`));
      process.env.TMPDIR = tmp;
      const h = harness(toolNames(true));
      try {
        const r = await startMission(repo, "m", h.deps);
        expect(r.code).toBe(0);
        // Re-check nit 3: this process's own folder, from a start that has returned, goes too.
        for (const removed of [`${dead}-aaaaaa`, `${process.pid}-cccccc`])
          expect(fs.existsSync(dir(removed))).toBe(false);
        for (const kept of [`${sleeper.pid}-bbbbbb`, "dddddd", `${dead}-eeeeee`])
          expect(fs.existsSync(dir(kept))).toBe(true);
        expect(fs.existsSync(path.join(target, "logs"))).toBe(true);
      } finally {
        process.env.TMPDIR = was;
        if (was === undefined) delete process.env.TMPDIR;
        sleeper.kill("SIGKILL");
        h.cleanup();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }),
    60_000,
  );
});

/** Every file below `dir` (but `.git`) with its bytes, by path. */
function files(dir: string, at = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(path.join(dir, at), { withFileTypes: true })) {
    const rel = path.join(at, e.name);
    if (rel === ".git") continue;
    if (e.isDirectory()) Object.assign(out, files(dir, rel));
    else out[rel] = fs.readFileSync(path.join(dir, rel), "latin1");
  }
  return out;
}

/** The files verify's `git worktree add` of `ref` gets. */
function worktreeFiles(repo: string, ref: string): Record<string, string> {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "captain-wt-"));
  fs.rmdirSync(wt);
  git(repo, ["worktree", "add", "-q", "--detach", wt, ref]);
  try {
    return files(wt);
  } finally {
    git(repo, ["worktree", "remove", "--force", wt]);
  }
}

/** Start's checkout of the base, copied out by a fake bend that then fails. */
async function preflightFiles(repo: string): Promise<Record<string, string>> {
  const h = harness(toolNames(true));
  const copy = path.join(h.tmp, "copy");
  tool(h.bin, "bend", `[ "$2" = --verdict ] || { echo Bend; exit 0; }\ncp -R . '${copy}'\nexit 1`);
  try {
    const r = await refusedWith(h, repo, "proof-fails");
    const log = /\(log: (.+)\)$/.exec(r.refusals[0]?.reason ?? "")?.[1] ?? "";
    fs.rmSync(path.dirname(path.dirname(log)), { recursive: true, force: true });
    return files(copy);
  } finally {
    h.cleanup();
  }
}

/** A base whose `.gitattributes` smudges `*.txt` to upper case (`filter=up`), with a root PROOF.bend. */
function attributesBase(repo: string): void {
  git(repo, ["config", "filter.up.smudge", "tr a-z A-Z"]);
  commitFile(repo, ".gitattributes", "*.txt filter=up\n");
  for (const f of ["a.md", "b.txt", "d/b.txt"]) commitFile(repo, f, "law text\n");
  commitFile(repo, "PROOF.bend", "# proofs\n");
}

const BASE_FILES = {
  ".gitattributes": "*.txt filter=up\n",
  "PROOF.bend": "# proofs\n",
  "a.md": "law text\n",
  "b.txt": "LAW TEXT\n",
  "d/b.txt": "LAW TEXT\n",
};

describe("re-check MF-A: the checkout takes attributes from the base only", () => {
  test(
    "the repo checked out on a branch whose .gitattributes differs: the bytes equal a worktree of the base",
    withRepo(async (repo, store) => {
      plan(store);
      attributesBase(repo);
      git(repo, ["checkout", "-q", "-b", "other"]);
      commitFile(repo, ".gitattributes", "*.md filter=up\n");
      const got = await preflightFiles(repo);
      expect(got).toEqual(worktreeFiles(repo, "main"));
      expect(got).toMatchObject(BASE_FILES);
    }),
    60_000,
  );

  test(
    "an uncommitted root .gitattributes and an untracked nested one: the bytes equal a worktree of the base",
    withRepo(async (repo, store) => {
      plan(store);
      attributesBase(repo);
      fs.writeFileSync(path.join(repo, ".gitattributes"), "*.md filter=up\n");
      fs.writeFileSync(path.join(repo, "d", ".gitattributes"), "*.txt -filter\n");
      const got = await preflightFiles(repo);
      expect(got).toEqual(worktreeFiles(repo, "main"));
      expect(got).toMatchObject(BASE_FILES);
    }),
    60_000,
  );
});

describe("re-check nit 3 and 4.5e: the temp sweep's owner rule, this process's folders, a manual mission", () => {
  test(
    "another user's folder is kept; this process's folder is kept while its start runs and removed once it returns",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "captain-tmp-"));
      const was = process.env.TMPDIR;
      const dead = spawnSync("true").pid;
      const other = path.join(tmp, `captain-proof-preflight-${dead}-ffffff`);
      fs.mkdirSync(path.join(other, "logs"), { recursive: true });
      const h = harness(toolNames(true));
      const [entered, release] = ["entered", "release"].map((n) => path.join(h.tmp, n)) as [string, string];
      tool(
        h.bin,
        "bend",
        `[ "$2" = --verdict ] || { echo Bend; exit 0; }\n: > '${entered}'\nwhile [ ! -e '${release}' ]; do sleep 0.05; done\nexit 1`,
      );
      const mine = () =>
        fs.readdirSync(tmp).filter((n) => n.startsWith(`captain-proof-preflight-${process.pid}-`));
      process.env.TMPDIR = tmp;
      try {
        // Owned by someone else (as this test sees it): never removed.
        expect(sweepOldPreflights(tmp, (process.getuid?.() ?? 0) + 1)).toEqual([]);
        expect(fs.existsSync(other)).toBe(true);
        const started = startMission(repo, "m", h.deps);
        await until("the check", () => fs.existsSync(entered));
        expect(fs.existsSync(other)).toBe(false);
        expect(mine()).toHaveLength(1);
        expect(sweepOldPreflights(tmp)).toEqual([]);
        expect(mine()).toHaveLength(1);
        fs.writeFileSync(release, "");
        expect((await started).code).toBe(1);
        // A refused start keeps its logs until the next sweep, in this process too.
        expect(mine()).toHaveLength(1);
        expect(sweepOldPreflights(tmp)).toHaveLength(1);
        expect(mine()).toEqual([]);
      } finally {
        process.env.TMPDIR = was;
        if (was === undefined) delete process.env.TMPDIR;
        h.cleanup();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }),
    60_000,
  );

  test(
    "start over a mission run by hand runs the pre-flight like any start: refused, it stays yours; passed, the service drives it",
    withRepo(async (repo, store) => {
      plan(store);
      commitFile(repo, "k/PROOF.bend", "# proofs\n");
      expect(store.meter.markManual("m", { pid: 4242, at: 1 })).toBe(true);
      const h = harness(toolNames(true));
      tool(h.bin, "bend", `[ "$2" = --verdict ] || { echo Bend; exit 0; }\nexit 1`);
      try {
        const r = await refusedWith(h, repo, "proof-fails");
        const log = /\(log: (.+)\)$/.exec(r.refusals[0]?.reason ?? "")?.[1] ?? "";
        fs.rmSync(path.dirname(path.dirname(log)), { recursive: true, force: true });
        expect(serviceDrive(store, "m")).toBe("manual");
        writeTools(h.bin, ["bend"]);
        h.lines.length = 0;
        expect((await startMission(repo, "m", h.deps)).code).toBe(0);
        expect(h.lines.some((l) => l.startsWith("checking proofs at main ("))).toBe(true);
        expect(h.lines.some((l) => /^proofs at main checked in /.test(l))).toBe(true);
        expect(serviceDrive(store, "m")).not.toBe("manual");
      } finally {
        h.cleanup();
      }
    }),
    60_000,
  );
});
