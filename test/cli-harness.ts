import os from "node:os";
import { refuseMissionFolder } from "../src/captain/provider-control.js";
import { type CliDeps, main as cliMain } from "../src/cli.js";

/**
 * The cwd CLI tests run `start` and `run` from unless they pass their own: outside every repo, as the
 * unit's release folder is. Never the process cwd, which sits under a `.herdr-spawn-fence` when Captain
 * verifies a slice of this repo in its slice worktree, so the CLI's fence would refuse every call.
 */
export const CLI_TEST_CWD = os.tmpdir();
// A fenced temp dir would refuse every CLI test for a reason none of them is about: say so once, here.
refuseMissionFolder(CLI_TEST_CWD);

/**
 * The CLI's `main` for tests: `deps.cwd` defaults to CLI_TEST_CWD, never to `process.cwd()`. Every test
 * calls the CLI through this (test/cli-harness.test.ts fails on a test file that imports `main` itself).
 */
export const main = (argv: readonly string[], deps: CliDeps = {}): Promise<number> =>
  cliMain(argv, { ...deps, cwd: deps.cwd ?? CLI_TEST_CWD });
