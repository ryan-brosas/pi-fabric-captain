// Writes dist/build-stamp.json: the commit the build came from and whether its tree was dirty.
// start names the release after this stamp and refuses a dist built from another commit than HEAD.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const git = (...args) => {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
};
const top = git("rev-parse", "--show-toplevel");
const own = top !== null && fs.realpathSync(top) === fs.realpathSync(root);
const sha = own ? git("rev-parse", "HEAD") : null;
const status = own ? git("status", "--porcelain") : null;
fs.mkdirSync(path.join(root, "dist"), { recursive: true });
const stamp = { sha, dirty: sha === null || status !== "" };
fs.writeFileSync(path.join(root, "dist", "build-stamp.json"), `${JSON.stringify(stamp)}\n`);
