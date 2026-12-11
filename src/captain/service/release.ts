import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CommandRunner } from "./exec.js";

/** An immutable copy of the built CLI that the unit runs, so rebuilding the checkout can't change it. */
export interface Release {
  /** The package's git SHA, with `-dirty-<hash>` when its tree has local changes. */
  id: string;
  dir: string;
}

function hashTree(root: string, hash: crypto.Hash): void {
  for (const entry of fs
    .readdirSync(root, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(root, entry.name);
    hash.update(`${entry.name}\0`);
    if (entry.isDirectory()) hashTree(p, hash);
    else hash.update(fs.readFileSync(p));
  }
}

/** The release id for the package checkout at `packageRoot`. */
export function releaseId(packageRoot: string, run: CommandRunner): string {
  const head = run("git", ["-C", packageRoot, "rev-parse", "HEAD"]);
  const status = run("git", ["-C", packageRoot, "status", "--porcelain"]);
  const sha = head.status === 0 ? head.stdout.trim() : "untracked";
  if (head.status === 0 && status.status === 0 && status.stdout.trim() === "") return sha;
  const hash = crypto.createHash("sha256");
  hashTree(path.join(packageRoot, "dist"), hash);
  hash.update(fs.readFileSync(path.join(packageRoot, "package.json")));
  return `${sha}-dirty-${hash.digest("hex").slice(0, 12)}`;
}

/** Copies `dist/` and `package.json` into `<releasesRoot>/<id>/` once; later starts reuse it. */
export function snapshotRelease(packageRoot: string, releasesRoot: string, run: CommandRunner): Release {
  if (!fs.existsSync(path.join(packageRoot, "dist", "cli.js"))) {
    throw new Error(
      `no built CLI at ${path.join(packageRoot, "dist", "cli.js")}; run \`bun run build\` first`,
    );
  }
  const id = releaseId(packageRoot, run);
  const dir = path.join(releasesRoot, id);
  if (fs.existsSync(path.join(dir, "dist", "cli.js"))) return { id, dir };
  const tmp = `${dir}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  fs.cpSync(path.join(packageRoot, "dist"), path.join(tmp, "dist"), { recursive: true });
  fs.copyFileSync(path.join(packageRoot, "package.json"), path.join(tmp, "package.json"));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
  return { id, dir };
}
