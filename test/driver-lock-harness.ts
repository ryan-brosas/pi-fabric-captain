import { expect } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import path from "node:path";
import { driverHolder } from "../src/captain/service/driver-lock.js";
import type { CaptainStore } from "../src/captain/store.js";
import type { Plan } from "./step-fixtures.js";

const CHILD = path.join(import.meta.dir, "fixtures", "driver-child.ts");

/** One real separate process, with its output so far and how it ended. */
export interface Child {
  proc: ChildProcess;
  pid: number;
  out: () => string;
  err: () => string;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/**
 * Every child spawned and not yet reaped. Registered the moment it is spawned, before any assertion can
 * throw, so `endAll` (each file's `afterEach`) kills it even when the test failed half way (review N2).
 */
const live = new Set<Child>();

export function start(file: string, args: string[], env: Record<string, string> = {}): Child {
  const proc = spawn(file, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  proc.stdout?.on("data", (d) => {
    out += String(d);
  });
  proc.stderr?.on("data", (d) => {
    err += String(d);
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    proc.on("exit", (code, signal) => resolve({ code, signal })),
  );
  const child = { proc, pid: proc.pid ?? -1, out: () => out, err: () => err, exit };
  live.add(child);
  void exit.then(() => live.delete(child));
  return child;
}

/** `fg <repo> <slug>`, `unit <repo>` or `lock <repo>` in its own bun process (test/fixtures/driver-child.ts). */
export const captain = (args: string[], plans: Record<string, Plan> = {}) =>
  start(process.execPath, [CHILD, ...args], { CAPTAIN_TEST_PLANS: JSON.stringify(plans) });

export async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

export const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Kills a child that is still running and waits for it. */
export async function end(child: Child | undefined, signal: NodeJS.Signals = "SIGKILL") {
  if (!child) return;
  if (child.proc.exitCode === null && child.proc.signalCode === null) child.proc.kill(signal);
  await child.exit;
}

/** Kills every child still running; each test file's `afterEach`. */
export async function endAll(): Promise<void> {
  for (const c of [...live]) await end(c);
}

/** Mission m with slice a whose builder never finishes (the holder stays busy), and mission n with slice b. */
export const HANG = { a: { hang: true } };
export function missions(store: CaptainStore): void {
  store.initMission({ slug: "m", goal: "held", caps: { tokens: 1000, minutes: 60 } });
  store.addSlice({ missionSlug: "m", id: "a", title: "A", scopeGlobs: ["a/**"] });
  store.initMission({ slug: "n", goal: "next" });
  store.addSlice({ missionSlug: "n", id: "b", title: "B", scopeGlobs: ["b/**"] });
}

/** A foreground run of `slug` that holds the lock with a builder that never finishes. */
export async function holding(repo: string, slug = "m", plans: Record<string, Plan> = HANG): Promise<Child> {
  const holder = captain(["fg", repo, slug], plans);
  await until("the holder's builder", () => / startWorker [ab] builder /.test(holder.out()));
  expect(driverHolder(repo)).toMatchObject({ pid: holder.pid, unit: false, slug });
  return holder;
}
