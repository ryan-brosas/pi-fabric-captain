import fs from "node:fs";
import path from "node:path";
import { runInGroup } from "../../src/captain/process-group.js";
import { runCommand } from "../../src/captain/service/exec.js";
import { closeOnSignal } from "../../src/captain/service/lifecycle.js";
import { startMission } from "../../src/captain/service/start.js";
import { toolNames } from "../../src/captain/service/tools.js";
import { harness } from "../service-harness.js";

/**
 * A separate process for test/captain-stop-signal.test.ts (MF1).
 * `start <repo> <pidfile>`: `start` of mission m with a fake bend whose `--verdict` writes its pid, then sleeps.
 * `start-git <repo> <pidfile>`: the same, but the checkout's `read-tree` runs a child (in this process's group,
 * as git does) that writes its pid, then sleeps.
 * `run <pidfile> <marker> <signal|exit>`: what `run` does around verify: `closeOnSignal` (writes `marker`), then a
 * check in its own group (`runInGroup`) that writes its pid and sleeps; `exit` then calls `process.exit(2)`.
 */
const [mode, a = "", b = "", c = ""] = process.argv.slice(2);
const sleeper = (pidfile: string) =>
  `echo $$ > '${pidfile}.tmp' && mv '${pidfile}.tmp' '${pidfile}' && exec sleep 45`;
if (mode === "start" || mode === "start-git") {
  const h = harness(toolNames(true));
  if (mode === "start-git") {
    const run = h.deps.run;
    h.deps.run = (file, args, opts) =>
      args.includes("read-tree") ? runCommand("sh", ["-c", sleeper(b)], opts) : run(file, args, opts);
  }
  fs.writeFileSync(
    path.join(h.bin, "bend"),
    `#!/bin/sh\n[ "$2" = --verdict ] || { echo Bend; exit 0; }\n${sleeper(b)}\n`,
    { mode: 0o755 },
  );
  h.deps.out = (l) => console.log(l);
  h.deps.err = (l) => console.error(l);
  const r = await startMission(a, "m", h.deps);
  console.log(`start returned ${r.code}`);
} else if (mode === "run") {
  closeOnSignal(() => fs.writeFileSync(b, "closed"));
  const check = runInGroup(
    { argv: ["sh", "-c", sleeper(a)], cwd: "/", env: process.env },
    { timeoutMs: 600_000, killGraceMs: 5000, maxOutputBytes: 1 << 20 },
  );
  while (!fs.existsSync(a)) await new Promise((r) => setTimeout(r, 20));
  console.log("ready");
  if (c === "exit") process.exit(2);
  await check;
}
