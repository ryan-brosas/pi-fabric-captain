import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SPAWN_FENCE_FILE } from "../src/herdr/spawn-fence.js";

const TEST_DIR = import.meta.dir;
const HARNESS = path.join(TEST_DIR, "cli-harness.ts");
const CLI_SRC = path.resolve(TEST_DIR, "..", "src", "cli.ts");

/** `import { …main… } from "…src/cli…"`, plain or as an interpolated absolute path in a child script. */
const IMPORTS_CLI_MAIN = [
  /import\s*\{[^}]*\bmain\b[^}]*\}\s*from\s*["'`][^"'`]*src\/cli(\.[jt]s)?["'`]/,
  /import\s*\{[^}]*\bmain\b[^}]*\}\s*from\s*\$\{[^}]*"src",\s*"cli\.ts"/,
  /import\(\s*["'`][^"'`]*src\/cli(\.[jt]s)?["'`]\s*\)/,
];

function testFiles(dir: string): string[] {
  // Sorted: readdir order differs between filesystems, and the offender list is compared with toEqual.
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name));
  return entries.flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return testFiles(p);
    return e.name.endsWith(".ts") ? [p] : [];
  });
}

/** Runs `main(["run", <no repo>, "m"])` without a cwd, imported from `from`, in a process whose cwd is fenced. */
function exitFromFencedCwd(from: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-cli-harness-"));
  try {
    const fenced = path.join(dir, "captains", "m", "worktrees", "a");
    fs.mkdirSync(fenced, { recursive: true });
    fs.writeFileSync(path.join(dir, "captains", SPAWN_FENCE_FILE), "test fence\n");
    const script = path.join(dir, "call.ts");
    fs.writeFileSync(
      script,
      [
        `import { main } from ${JSON.stringify(from)};`,
        "const code = await main(['run', '/nonexistent-captain-repo', 'm'], { err: () => {}, envFile: '/nonexistent-env' });",
        "console.log('exit', code);",
      ].join("\n"),
    );
    const r = spawnSync(process.execPath, [script], { cwd: fenced, encoding: "utf8", timeout: 30_000 });
    return `${r.stdout}${r.stderr}`.trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("CLI tests never depend on the process cwd", () => {
  test("no test file but cli-harness.ts imports the CLI's main; they all go through the harness", () => {
    const offenders = testFiles(TEST_DIR).filter(
      (f) => f !== HARNESS && IMPORTS_CLI_MAIN.some((re) => re.test(fs.readFileSync(f, "utf8"))),
    );
    expect(offenders.map((f) => path.relative(TEST_DIR, f))).toEqual([]);
  });

  test("the harness's main passes its own cwd: from a fenced process cwd it is not refused", () => {
    // Control: the CLI's own main, with no cwd, is refused there (RUN_EXIT.blocked, 1).
    expect(exitFromFencedCwd(CLI_SRC)).toBe("exit 1");
    // Through the harness it gets past the fence to the missing store (exit 2).
    expect(exitFromFencedCwd(HARNESS)).toBe("exit 2");
  });
});
