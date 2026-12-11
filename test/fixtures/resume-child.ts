import os from "node:os";
import { runCommand } from "../../src/captain/service/exec.js";
import { resumeToolCheck } from "../../src/captain/service/resume-check.js";
import { CaptainStore } from "../../src/captain/store.js";

/**
 * N1, for test/captain-resume-check.test.ts: resume's tool check of mission `m` in a process of its own, so its
 * `HOME` (which Bun's `os.homedir()` reads once, at startup) is the test's fake home on every host.
 * `<repo> <unitDir> <envFile> <releasesRoot>`; `systemd-run` runs its command directly, as the harness's does.
 * Prints `{ home, refusals }` as JSON.
 */
const [repo = "", unitDir = "", envFile = "", releasesRoot = ""] = process.argv.slice(2);
const check = resumeToolCheck({
  run: (file, args, opts) =>
    file === "systemd-run"
      ? runCommand(args[args.indexOf("--") + 1] ?? "", args.slice(args.indexOf("--") + 2), opts)
      : runCommand(file, args, opts),
  paths: { unitDir, envFile, releasesRoot },
});
const store = new CaptainStore(repo);
try {
  console.log(JSON.stringify({ home: os.homedir(), refusals: check(store, "m") }));
} finally {
  store.close();
}
