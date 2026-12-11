// Prints the next pre-release version and the tag its release notes start from, as GITHUB_OUTPUT lines.
// The series is the minor after package.json's version: 0.1.0 gives v0.2.0-next.1, v0.2.0-next.2, ...
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
if (!m) throw new Error(`package.json version ${version} is not x.y.z`);
const series = `${m[1]}.${Number(m[2]) + 1}.0`;
const tags = (pattern) =>
  execFileSync("git", ["tag", "--list", pattern], { encoding: "utf8" }).split("\n").filter(Boolean);

const numbers = tags(`v${series}-next.*`)
  .map((t) => /-next\.(\d+)$/.exec(t)?.[1])
  .filter((n) => n !== undefined)
  .map(Number);
const last = numbers.length > 0 ? Math.max(...numbers) : 0;
const previous = last > 0 ? `v${series}-next.${last}` : tags(`v${version}`)[0] ?? "";

console.log(`version=${series}-next.${last + 1}`);
console.log(`previous=${previous}`);
