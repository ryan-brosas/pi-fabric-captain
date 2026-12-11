import { afterAll } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProofOptions } from "../src/captain/proof-check.js";

/**
 * Fake `bend`, `lean` and `gdp-wired` in a temp folder. Each reads its mode from `<bin>/<tool>.mode` and
 * appends its argv to `<bin>/<tool>.args`. A passing `gdp-wired` prints a `--json` report with one proven law
 * per line of each file that holds `gdp:` or a law annotation.
 */
export const FAKE = `#!/bin/sh
bin=$(dirname "$0"); tool=$(basename "$0")
echo "$@" >> "$bin/$tool.args"
echo "telemetry=$BEND_NO_TELEMETRY" >> "$bin/$tool.args"
echo "path=$PATH" >> "$bin/$tool.args"
mode=$(cat "$bin/$tool.mode" 2>/dev/null || echo pass)
if [ "$tool" = gdp-wired ] && [ "$mode" = pass ]; then
  printf '{\n"rules": ['; sep=
  for f in "$@"; do
    case "$f" in /*) ;; *) continue ;; esac
    printf '%s{"file": "%s", "laws": [' "$sep" "\${f#"$PWD"/}"; sep=,
    awk -v b="\${f##*/}" '/gdp:|GdpLaw|gdp_law|gdp[.]law/ { printf "%s{\\"name\\": \\"l%d\\", \\"where\\": \\"%s:%d\\", \\"verdict\\": \\"proven\\"}", s, NR, b, NR; s = "," }' "$f"
    printf ']}'
  done
  printf '],\n"exit": 0\n}\n'; exit 0
fi
case "$mode" in
  pass) echo "ALL PROOFS CHECK"; exit 0 ;;
  fail) echo "SOME PROOFS FAIL"; exit 1 ;;
  lie) echo "ALL PROOFS CHECK"; exit 1 ;;
  silent) exit 0 ;;
  selfkill) kill -KILL $$ ;;
  basehang) case "$*" in */proof-base/*) sleep 300 ;; esac; exit 1 ;;
  basewait) case "$*" in */proof-base/*) : > "$bin/at-base"; i=0
    while [ ! -e "$bin/go" ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done ;; esac
    printf 'SOME PROOFS FAIL\nLocation: k_ok\n'; exit 1 ;;
  hang) sleep 300 & echo $! > "$bin/grandchild.pid"; sleep 300 ;;
  fork) sleep 300 >/dev/null 2>&1 </dev/null & echo $! > "$bin/grandchild.pid"; echo "ALL PROOFS CHECK"; exit 0 ;;
  flood) head -c 200000 /dev/zero | tr '\\0' x; echo "ALL PROOFS CHECK"; exit 0 ;;
esac
`;

export interface Fakes {
  bin: string;
  options: ProofOptions;
  mode(tool: string, mode: string): void;
  args(tool: string): string;
}

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

export function fakes(tools: readonly string[] = ["bend", "lean", "gdp-wired"]): Fakes {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "captain-proof-"));
  roots.push(root);
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  fs.mkdirSync(bin);
  fs.mkdirSync(home);
  for (const t of tools) fs.writeFileSync(path.join(bin, t), FAKE, { mode: 0o755 });
  return {
    bin,
    options: { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home }, timeoutMs: 20_000, killGraceMs: 200 },
    mode: (tool, mode) => fs.writeFileSync(path.join(bin, `${tool}.mode`), mode),
    args: (tool) => {
      const f = path.join(bin, `${tool}.args`);
      return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
    },
  };
}

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Waits up to `ms` for `pid` to be gone. */
export async function gone(pid: number, ms = 3_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (alive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  return !alive(pid);
}
