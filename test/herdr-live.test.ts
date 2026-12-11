import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
});
