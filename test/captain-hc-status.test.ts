import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HcWorkerHost } from "../src/captain/step/hc-host.js";
import { CliHerdrClient, parseTerminalInfo } from "../src/herdr/hc-client.js";
import type { HerdrClient, HerdrEvent, HerdrTerminalInfo } from "../src/herdr/types.js";
import { TEST_TOKEN, worker } from "./step-fixtures.js";

/** The exact `hc get --json` shape the review's isolated probe saw (hc 0.1.23) after `ESC]7501;state=done BEL`. */
const PROBE = { state: "live", status: { state: "done" }, reported: true, argv: ["sh", "-c", "x"] };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "captain-hc-status-"));
  dirs.push(d);
  return d;
}

/** A fake `hc` binary that prints `stdout` (then sleeps when `hold`) for any argv. */
function fakeHc(stdout: string, hold = false): string {
  const file = path.join(tmp(), "hc");
  const body = `cat <<'EOF'\n${stdout}\nEOF\n${hold ? "exec sleep 5\n" : ""}`;
  fs.writeFileSync(file, `#!/bin/sh\n${body}`, { mode: 0o755 });
  return file;
}

const unused = async (): Promise<never> => {
  throw new Error("not used");
};

/** One terminal whose `hc get` is the probe JSON run through the real parser. */
class ProbeHc implements HerdrClient {
  readonly killed: string[] = [];
  constructor(private readonly raw: Record<string, unknown>) {}
  async get(): Promise<HerdrTerminalInfo> {
    return parseTerminalInfo({ address: "t1", ...this.raw });
  }
  async read() {
    return "";
  }
  async kill(t: string) {
    this.killed.push(t);
  }
  run = unused;
  ls = unused;
  send = unused;
  interrupt = unused;
  keys = unused;
  rm = unused;
  label = unused;
  templates = unused;
  machines = unused;
  subscribeEvents(): () => void {
    throw new Error("not used");
  }
}

describe("S2: hc reports status as an object {state}; it reads the same as a bare string", () => {
  test("parseTerminalInfo reads the probe's status object, and still reads a bare string", () => {
    const info = parseTerminalInfo(PROBE);
    expect([info.state, info.status, info.argv]).toEqual(["live", "done", ["sh", "-c", "x"]]);
    expect(parseTerminalInfo({ ...PROBE, status: "blocked" }).status).toBe("blocked");
    expect(parseTerminalInfo({ ...PROBE, status: { state: "ERROR", msg: "x" } }).status).toBe("error");
    expect(parseTerminalInfo({ ...PROBE, status: { state: "nonsense" } }).status).toBeNull();
    expect(parseTerminalInfo({ ...PROBE, status: {} }).status).toBeNull();
  });

  test("CliHerdrClient.get (the FabricHostedRunner path too) reads the probe's status", async () => {
    const client = new CliHerdrClient({ hcBin: fakeHc(JSON.stringify(PROBE)) });
    expect((await client.get("t1"))?.status).toBe("done");
  });

  test("subscribeEvents reads hc's event lines: params.type, params.terminal, and a status object in data", async () => {
    const lines = [
      JSON.stringify({ channel: null, seq: 0, terminals: [] }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { type: "finished", terminal: "t3", seq: 1, data: {} },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { type: "status", terminal: "t3", seq: 2, data: { status: { state: "blocked" } } },
      }),
    ];
    const client = new CliHerdrClient({ hcBin: fakeHc(lines.join("\n"), true) });
    const seen: HerdrEvent[] = [];
    const stop = client.subscribeEvents({ labels: { mission: "m" }, onEvent: (e) => seen.push(e) });
    try {
      for (let i = 0; i < 100 && seen.length < 3; i += 1) await new Promise((r) => setTimeout(r, 20));
    } finally {
      stop();
    }
    expect(seen.slice(1).map((e) => [e.type, e.address, e.status])).toEqual([
      ["finished", "t3", null],
      ["status", "t3", "blocked"],
    ]);
  });

  test("a live worker at OSC done (object form) with a valid report.json settles completed", async () => {
    const file = path.join(tmp(), "report.json");
    fs.writeFileSync(file, JSON.stringify({ token: TEST_TOKEN, status: "completed", summary: "built" }));
    const client = new ProbeHc({ ...PROBE, template: "builder" });
    const w = worker("w1", "a", "builder", null, { terminal: "t1", reportPath: file });
    const [obs] = await new HcWorkerHost({ client }).observe([w]);
    expect(obs).toMatchObject({ state: "settled", outcome: "completed", summary: "built" });
    expect(client.killed).toEqual([]);
  });

  test("a live worker at OSC error (object form) settles failed and is killed", async () => {
    const client = new ProbeHc({ ...PROBE, status: { state: "error" }, template: "builder" });
    const w = worker("w1", "a", "builder", null, {
      terminal: "t1",
      reportPath: path.join(tmp(), "none.json"),
    });
    const [obs] = await new HcWorkerHost({ client }).observe([w]);
    expect(obs).toMatchObject({ state: "settled", outcome: "failed" });
    expect(client.killed).toEqual(["t1"]);
  });
});
