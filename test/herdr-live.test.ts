import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HcWorkerHost } from "../src/captain/step/hc-host.js";
import { CaptainStore } from "../src/captain/store.js";
import { CliHerdrClient } from "../src/herdr/hc-client.js";
import { discoverHerdrTemplates } from "../src/herdr/templates.js";

const hasHc = (() => {
  try {
    execFileSync("hc", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("live isolated hc 0.1.23 integration", () => {
  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "captain-hc-live-"));
  const xdgConfig = path.join(scratchRoot, "config");
  const xdgState = path.join(scratchRoot, "state");
  const xdgRuntime = path.join(scratchRoot, "runtime");
  const tplDir = path.join(xdgConfig, "herdr-core", "templates");
  const session = `captest-${process.pid}`;
  fs.mkdirSync(tplDir, { recursive: true });
  fs.mkdirSync(xdgState, { recursive: true });
  fs.mkdirSync(xdgRuntime, { recursive: true, mode: 0o700 });

  fs.writeFileSync(
    path.join(tplDir, "smoke.md"),
    [
      "---",
      "description: Smoke test shell worker",
      "command: sh",
      "ready: quiet",
      "---",
      "echo CAPTAIN_LIVE_SMOKE_OK",
    ].join("\n"),
    "utf8",
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HC_SESSION: session,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    XDG_RUNTIME_DIR: xdgRuntime,
  };
  delete env.HC_TERMINAL_ID;
  delete env.HC_SOCKET;

  const client = new CliHerdrClient({ env, defaultTimeoutMs: 15_000 });

  afterAll(() => {
    if (hasHc) {
      try {
        execFileSync("hc", ["server", "stop"], { env, stdio: "ignore", timeout: 5_000 });
      } catch {
        // Scratch server may already be stopped
      }
    }
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  });

  test("discovers scratch template and drives real hc run/ls/get/read/kill/rm in isolated HC_SESSION", async () => {
    if (!hasHc) return;

    const discovered = discoverHerdrTemplates(tplDir);
    expect(discovered.map((t) => t.runnerId)).toEqual(["herdr.smoke"]);

    const hcTemplates = await client.templates();
    expect(hcTemplates.some((t) => t.name === "smoke")).toBe(true);

    const started = await client.run({
      argv: ["sh", "-c", "echo CAPTAIN_HC_OK; sleep 5"],
      name: "cap-smoke-1",
      cwd: scratchRoot,
      background: true,
      noParent: true,
      noNotify: true,
      labels: { "fabric.runner": "herdr", "fabric.run": "live-test-1" },
    });
    expect(started.address.length).toBeGreaterThan(0);

    const listed = await client.ls({ all: true, labels: { "fabric.run": "live-test-1" } });
    expect(listed.length).toBe(1);
    expect(listed[0]?.name).toBe("cap-smoke-1");

    const fetched = await client.get(started.address);
    expect(fetched).not.toBeNull();
    expect(fetched?.labels["fabric.runner"]).toBe("herdr");
    expect(fetched?.labels["fabric.run"]).toBe("live-test-1");

    await new Promise((r) => setTimeout(r, 300));
    const screen = await client.read(started.address, 40);
    expect(screen).toContain("CAPTAIN_HC_OK");

    await client.kill(started.address);
    await client.rm(started.address);
    const afterRm = await client.get(started.address);
    expect(afterRm).toBeNull();
  });

  test.skipIf(!hasHc)(
    "pi-fabric-captain run merges two slices with real hc workers into the integration branch, main unchanged",
    async () => {
      const script = path.join(scratchRoot, "fake-worker.sh");
      fs.writeFileSync(
        script,
        [
          'role="$1"; report=""; slice=""; token=""',
          'echo "fake $role ready"',
          "while IFS= read -r line; do",
          "  line=$(printf '%s' \"$line\" | tr -d '\\r')",
          '  case "$line" in',
          "    *'JSON file to '*) report=$(printf '%s' \"$line\" | sed -e 's/.*JSON file to //' -e 's/ with shape.*//') ;;",
          "    *'Assigned slice: '*) slice=$(printf '%s' \"$line\" | sed 's/.*Assigned slice: //') ;;",
          // Like a real worker, copy the token the prompt's receipt shape hands it (buildHerdrTaskPrompt).
          '    \'{"token":"\'*) token=$(printf \'%s\' "$line" | sed \'s/^{"token":"\\([0-9a-f]*\\)".*/\\1/\') ;;',
          "  esac",
          "  case \"$line\" in *'end your turn cleanly'*) break ;; esac",
          "done",
          'if [ "$role" = builder ]; then',
          '  mkdir -p "$slice" && echo "$slice" > "$slice/file.txt" && git add "$slice/file.txt" && git commit -q -m "build $slice"',
          '  printf \'{"token":"%s","status":"completed","summary":"built %s"}\' "$token" "$slice" > "$report"',
          "else",
          '  printf \'{"token":"%s","status":"completed","verdict":"pass","summary":"looks good"}\' "$token" > "$report"',
          "fi",
        ].join("\n"),
        "utf8",
      );
      const roles = ["builder", "reviewer", "agy-reviewer", "security-reviewer", "law-guard", "bend-prover"];
      for (const name of roles) {
        const role = name === "builder" ? "builder" : "reviewer";
        fs.writeFileSync(
          path.join(tplDir, `${name}.md`),
          [
            "---",
            `description: Fake ${name}`,
            `command: sh ${script} ${role}`,
            "ready: quiet",
            "---",
            "",
          ].join("\n"),
          "utf8",
        );
      }

      const toy = path.join(scratchRoot, "toy");
      fs.mkdirSync(toy);
      const git = (args: string[]) => execFileSync("git", args, { cwd: toy, encoding: "utf8" }).trim();
      git(["init", "-q", "-b", "main"]);
      git(["config", "user.name", "Captain Live"]);
      git(["config", "user.email", "captain@example.com"]);
      fs.writeFileSync(path.join(toy, "README.md"), "# toy\n");
      git(["add", "."]);
      git(["commit", "-q", "-m", "initial"]);
      const mainBefore = git(["rev-parse", "main"]);
      const store = new CaptainStore(toy);
      store.initMission({ slug: "live", goal: "Two live slices" });
      store.addSlice({ missionSlug: "live", id: "a", title: "A", scopeGlobs: ["a/**"] });
      store.addSlice({ missionSlug: "live", id: "b", title: "B", scopeGlobs: ["b/**"] });
      store.close();

      const cli = path.join(import.meta.dir, "..", "src", "cli.ts");
      const run = spawnSync(process.execPath, [cli, "run", toy, "live", "--interval", "1"], {
        cwd: toy, // the CLI refuses a fenced cwd; the test's own cwd may be a slice worktree
        env,
        encoding: "utf8",
        timeout: 150_000,
      });
      const lines = run.stdout.trim().split("\n");
      console.log(`live run (exit ${run.status}):\n${run.stdout}${run.stderr}`);
      expect(run.status).toBe(0);
      expect(lines.filter((l) => / merge [ab] ok$/.test(l)).length).toBe(2);
      expect(lines.at(-1)).toBe("mission live: 2 integrated");
      expect(git(["rev-parse", "main"])).toBe(mainBefore);
      expect(git(["ls-tree", "-r", "--name-only", "captain/live/integration"]).split("\n")).toEqual([
        "README.md",
        "a/file.txt",
        "b/file.txt",
      ]);

      const builders = await client.ls({ all: true, labels: { mission: "live", role: "builder" } });
      expect(builders.length).toBe(2);
      const infos = await Promise.all(builders.map((t) => client.get(t.address)));
      expect(infos.map((t) => t?.labels.slice).sort()).toEqual(["a", "b"]);
      const first = infos[0];
      const workerId = first?.labels.worker ?? "";
      expect(workerId.length).toBeGreaterThan(0);

      const host = new HcWorkerHost({ client });
      const lost = {
        id: workerId,
        missionSlug: "live",
        sliceId: "a",
        role: "builder" as const,
        terminal: null,
        reportPath: path.join(scratchRoot, "missing.json"),
        patchId: null,
        startedAt: 1,
        endedAt: null,
        outcome: null,
        verdict: null,
        summary: null,
        appliedAt: null,
      };
      const [found, never] = await host.observe([lost, { ...lost, id: "never-started" }]);
      expect(found).toEqual({ workerId, state: "running", terminal: first?.address ?? "" });
      expect(never).toMatchObject({ workerId: "never-started", state: "settled", outcome: "failed" });
      await host.stop(first?.address ?? "");
      await host.stop("t999");
    },
    180_000,
  );
});
