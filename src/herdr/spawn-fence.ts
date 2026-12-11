import fs from "node:fs";
import path from "node:path";

/** A directory holding this file refuses `herdr.*` workers at or below it. The file's text is the reason. */
export const SPAWN_FENCE_FILE = ".herdr-spawn-fence";

/** `cwd` with symlinks resolved, through its nearest existing ancestor when it doesn't exist yet. */
function realDir(cwd: string): string {
  let dir = path.resolve(cwd);
  const rest: string[] = [];
  while (!fs.existsSync(dir)) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    rest.unshift(path.basename(dir));
    dir = parent;
  }
  return path.join(fs.realpathSync(dir), ...rest);
}

/** Throws when `cwd` is at or below a directory holding a spawn fence. */
export function refuseFencedCwd(cwd: string): void {
  let dir = realDir(cwd);
  for (;;) {
    const fence = path.join(dir, SPAWN_FENCE_FILE);
    if (fs.existsSync(fence)) {
      const reason = fs.readFileSync(fence, "utf8").trim();
      throw new Error(`${cwd}: ${reason || "herdr.* workers may not start here"}`);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}
