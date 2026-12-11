import fs from "node:fs";
import path from "node:path";

/** An absolute path with symlinks resolved as far as the path exists, so a link can't hide where it points. */
export function realish(p: string): string {
  let head = path.resolve(p);
  const tail: string[] = [];
  while (!fs.existsSync(head)) {
    const parent = path.dirname(head);
    if (parent === head) break;
    tail.unshift(path.basename(head));
    head = parent;
  }
  return path.join(fs.realpathSync(head), ...tail);
}

/** True when `child` is `parent` itself or sits below it. */
export function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(realish(parent), realish(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** True when `child` sits strictly below `parent`. */
export function isBelow(child: string, parent: string): boolean {
  return isWithin(child, parent) && realish(child) !== realish(parent);
}

/**
 * Why Captain must not write at `p`, or null when it may: `p` must resolve strictly below `root`, and no
 * existing component from `root` down to `p` may be a symlink (a dangling one included), so nothing
 * there can send a later `mkdir`, `rename` or `git worktree add` outside `root`.
 */
export function unsafeBelow(p: string, root: string): string | null {
  if (!isBelow(p, root)) return `${p} resolves to ${realish(p)}, outside ${root}`;
  const target = path.resolve(p);
  for (const base of new Set([path.resolve(root), realish(root)])) {
    const rel = path.relative(base, target);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    let cur = base;
    for (const part of rel.split(path.sep)) {
      cur = path.join(cur, part);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(cur);
      } catch {
        break;
      }
      if (stat.isSymbolicLink()) return `${cur} is a symlink, so a write there could land outside ${root}`;
    }
    break;
  }
  return null;
}
