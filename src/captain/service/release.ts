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

/** A build that start refuses (exit 1) rather than fails on: a stale or missing stamp, or a symlink in `dist/`. */
export class BuildRefusal extends Error {}

/** Code-unit order, the same under every locale, so one `dist/` gets one id on every machine. */
const byName = (a: fs.Dirent, b: fs.Dirent): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function hashTree(root: string, hash: crypto.Hash): void {
  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort(byName)) {
    const p = path.join(root, entry.name);
    // tsc never writes links, and a copied link would still point into the checkout.
    if (entry.isSymbolicLink())
      throw new BuildRefusal(
        `${p} is a symlink, which a release can't hold; remove it and run \`bun run build\` again`,
      );
    // Framed by type and length, so no two different trees feed the hash the same bytes.
    if (entry.isDirectory()) {
      hash.update(`d\0${entry.name}\0`);
      hashTree(p, hash);
      hash.update("u\0");
    } else {
      const content = fs.readFileSync(p);
      hash.update(`f\0${entry.name}\0${content.length}\0`);
      hash.update(content);
    }
  }
}

/** A short hash of `<root>/dist/` and `<root>/package.json`. `dist/` is gitignored, so the SHA alone can't name it. */
export function contentHash(root: string): string {
  // A linked dist/ or package.json would be copied as a link that still points into the checkout.
  for (const name of ["dist", "package.json"]) {
    const p = path.join(root, name);
    if (fs.lstatSync(p).isSymbolicLink())
      throw new BuildRefusal(
        `${p} is a symlink, which a release can't hold; remove it and run \`bun run build\` again`,
      );
  }
  const hash = crypto.createHash("sha256");
  hashTree(path.join(root, "dist"), hash);
  hash.update("\0package.json\0");
  hash.update(fs.readFileSync(path.join(root, "package.json")));
  return hash.digest("hex").slice(0, 12);
}

/** What `bun run build` (scripts/stamp-build.mjs) records in `dist/`: the source commit and a dirty flag. */
export interface BuildStamp {
  sha: string | null;
  dirty: boolean;
}

export const STAMP_FILE = "build-stamp.json";

export function readStamp(packageRoot: string): BuildStamp | null {
  const file = path.join(packageRoot, "dist", STAMP_FILE);
  if (!fs.existsSync(file)) return null;
  let v: Partial<BuildStamp> | null;
  try {
    v = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<BuildStamp> | null;
  } catch (e) {
    // A build killed while writing the stamp, or a folder in its place: the user rebuilds.
    const why = e instanceof Error ? e.message : String(e);
    throw new BuildRefusal(`${file} is not a build stamp (${why}); run \`bun run build\` again`);
  }
  if (!v || !(v.sha === null || typeof v.sha === "string") || typeof v.dirty !== "boolean")
    throw new BuildRefusal(`${file} is not a build stamp; run \`bun run build\` again`);
  return { sha: v.sha, dirty: v.dirty };
}

/**
 * The release id for the package at `packageRoot`: `<stamp sha>[-dirty]-<content hash>`. The SHA and dirty
 * flag come from the stamp the build wrote, not from the checkout now, so the label names what `dist/`
 * holds. Fails closed: in its own checkout, a `dist/` with no stamp or a stamp from another commit than
 * HEAD is refused. The SHA counts only when `packageRoot` is its own repo's top level, so an npm install
 * inside a dotfiles repo is not named after that repo.
 */
export function releaseId(packageRoot: string, run: CommandRunner, git = "git"): string {
  const top = run(git, ["-C", packageRoot, "rev-parse", "--show-toplevel"]);
  const own = top.status === 0 && realish(top.stdout.trim()) === realish(packageRoot);
  const head = own ? run(git, ["-C", packageRoot, "rev-parse", "HEAD"]) : null;
  const stamp = readStamp(packageRoot);
  const dist = path.join(packageRoot, "dist");
  if (head?.status === 0) {
    const sha = head.stdout.trim();
    if (!stamp) throw new BuildRefusal(`${dist} has no build stamp; run \`bun run build\` first`);
    if (stamp.sha !== sha)
      throw new BuildRefusal(
        `${dist} was built from ${stamp.sha ?? "no commit"}, but HEAD is ${sha}; run \`bun run build\` again`,
      );
  }
  const label = stamp?.sha ? `${stamp.sha}${stamp.dirty ? "-dirty" : ""}` : "untracked-dirty";
  return `${label}-${contentHash(packageRoot)}`;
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
