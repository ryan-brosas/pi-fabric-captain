import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CommandRunner } from "./exec.js";
import { realish } from "./paths.js";

/** An immutable copy of the built CLI that the unit runs, so rebuilding the checkout can't change it. */
export interface Release {
  /** `<git sha>[-dirty]-<content hash>`; the hash covers `dist/` and `package.json`. */
  id: string;
  dir: string;
  packageRoot: string;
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

/** A short hash of `<root>/dist/` and `<root>/package.json`. `dist/` is gitignored, so the SHA alone can't name it. */
export function contentHash(root: string): string {
  const hash = crypto.createHash("sha256");
  hashTree(path.join(root, "dist"), hash);
  hash.update("\0package.json\0");
  hash.update(fs.readFileSync(path.join(root, "package.json")));
  return hash.digest("hex").slice(0, 12);
}

/**
 * The release id for the package at `packageRoot`. The SHA counts only when `packageRoot` is its own
 * repo's top level, so an npm install inside a dotfiles repo is not named after that repo.
 */
export function releaseId(packageRoot: string, run: CommandRunner, git = "git"): string {
  const top = run(git, ["-C", packageRoot, "rev-parse", "--show-toplevel"]);
  const own = top.status === 0 && realish(top.stdout.trim()) === realish(packageRoot);
  const head = own ? run(git, ["-C", packageRoot, "rev-parse", "HEAD"]) : null;
  const status = own ? run(git, ["-C", packageRoot, "status", "--porcelain"]) : null;
  const sha = head?.status === 0 ? head.stdout.trim() : "untracked";
  const clean = head?.status === 0 && status?.status === 0 && status.stdout.trim() === "";
  return `${sha}${clean ? "" : "-dirty"}-${contentHash(packageRoot)}`;
}

/** Names the release without writing anything, so pre-flight can refuse first. */
export function planRelease(
  packageRoot: string,
  releasesRoot: string,
  run: CommandRunner,
  git = "git",
): Release {
  if (!fs.existsSync(path.join(packageRoot, "dist", "cli.js"))) {
    throw new Error(
      `no built CLI at ${path.join(packageRoot, "dist", "cli.js")}; run \`bun run build\` first`,
    );
  }
  const id = releaseId(packageRoot, run, git);
  return { id, dir: path.join(releasesRoot, id), packageRoot };
}

/**
 * Copies `dist/` and `package.json` into the release folder once; later starts reuse it. The copy is
 * hashed again, so a build that changed after pre-flight never lands under the planned id.
 */
export function writeRelease(release: Release): void {
  const { dir, packageRoot } = release;
  const want = release.id.slice(release.id.lastIndexOf("-") + 1);
  if (fs.existsSync(path.join(dir, "dist", "cli.js"))) {
    if (contentHash(dir) === want) return;
    throw new Error(`release ${dir} does not match its id; remove it and start again`);
  }
  const tmp = `${dir}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  fs.cpSync(path.join(packageRoot, "dist"), path.join(tmp, "dist"), { recursive: true });
  fs.copyFileSync(path.join(packageRoot, "package.json"), path.join(tmp, "package.json"));
  if (contentHash(tmp) !== want) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw new Error(`${packageRoot}/dist changed during start; rebuild and start again`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
}
