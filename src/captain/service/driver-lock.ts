import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isBusy } from "../slots.js";

/**
 * Who drives a repo's missions (ADR 0001: one driver per repo). Written by the holder of the repo's driver
 * lock to `driver.json`, read back by `driverHolder`.
 */
export interface DriverHolder {
  pid: number;
  /** True for the repo's unit (`run --unit`); false for a foreground `run <repo> <slug>`, or when unknown. */
  unit: boolean;
  /** The one mission a foreground run drives; null under the unit, or when unknown. */
  slug: string | null;
  /** When it took the lock (ms since the epoch); 0 when unknown. */
  since: number;
}

/** What a driver says about itself when it takes the lock. */
export type DriverRole = Pick<DriverHolder, "unit" | "slug">;

/** A held driver lock. `release` is idempotent; process death releases it too. */
export interface DriverLock {
  path: string;
  holder: DriverHolder;
  release(): void;
}

export type TakeDriverLock = { ok: true; lock: DriverLock } | { ok: false; holder: DriverHolder | null };

/** An empty SQLite database whose exclusive lock (`locking_mode=EXCLUSIVE`) the driver holds until it exits. */
export const DRIVER_LOCK_FILE = "driver.lock";
/** The holder's `DriverHolder`, as JSON. Metadata only: it counts only while its pid holds the lock. */
export const DRIVER_INFO_FILE = "driver.json";

/** One lock per repo: under the realpath of its root, in the gitignored `.pi/captains/`. */
export function driverLockPath(repoRoot: string): string {
  return path.join(fs.realpathSync(repoRoot), ".pi", "captains", DRIVER_LOCK_FILE);
}

/**
 * Strong references to the held connections. Bun closes a DatabaseSync it garbage-collects, and closing the
 * file drops its fcntl lock (m4-5d probe), so a lock must never be reachable only from a local.
 */
const held = new Map<string, DatabaseSync>();

const infoPath = (lockFile: string) => path.join(path.dirname(lockFile), DRIVER_INFO_FILE);

function writeInfo(file: string, holder: DriverHolder): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(holder)}\n`);
  fs.renameSync(tmp, file);
}

function readInfo(file: string): DriverHolder | null {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<DriverHolder>;
    if (typeof v.pid !== "number" || typeof v.unit !== "boolean") return null;
    return {
      pid: v.pid,
      unit: v.unit,
      slug: typeof v.slug === "string" ? v.slug : null,
      since: v.since ?? 0,
    };
  } catch {
    return null;
  }
}

function release(lockFile: string): void {
  const db = held.get(lockFile);
  if (!db) return;
  // Still holding the lock here, so no other driver's driver.json can be removed.
  if (readInfo(infoPath(lockFile))?.pid === process.pid) fs.rmSync(infoPath(lockFile), { force: true });
  held.delete(lockFile);
  db.close();
}

/**
 * Takes the repo's driver lock without waiting: an fcntl lock the OS drops when this process dies, SIGKILL
 * included, so a crash leaves no stale lock. Refused, it names the holder when it can. The repo must already
 * have `.pi/captains/` (a Captain store).
 */
export function takeDriverLock(repoRoot: string, role: DriverRole, now = Date.now): TakeDriverLock {
  const file = driverLockPath(repoRoot);
  if (held.has(file)) return { ok: false, holder: driverHolder(repoRoot) };
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    // In exclusive locking mode the lock this takes stays after COMMIT, until the connection closes.
    db.exec("BEGIN EXCLUSIVE");
    db.exec("COMMIT");
  } catch (err) {
    db.close();
    if (!isBusy(err) && !/database is locked/i.test(String(err))) throw err;
    return { ok: false, holder: driverHolder(repoRoot) };
  }
  held.set(file, db);
  const holder: DriverHolder = { pid: process.pid, ...role, since: now() };
  writeInfo(infoPath(file), holder);
  return { ok: true, lock: { path: file, holder, release: () => release(file) } };
}

/** The pid of the process holding a write lock on `lockFile`, from /proc/locks (Linux only, ADR 0005). */
function lockingPid(lockFile: string): number | null {
  const ino = String(fs.statSync(lockFile).ino);
  const real = fs.realpathSync(lockFile);
  for (const line of fs.readFileSync("/proc/locks", "utf8").split("\n")) {
    // "1: POSIX  ADVISORY  WRITE 1234 08:02:5678 0 EOF"; a waiter's line has "->" after the number.
    const f = line.trim().split(/\s+/);
    if (f[1] !== "POSIX" || f[3] !== "WRITE" || f[5]?.split(":")[2] !== ino) continue;
    const pid = Number(f[4]);
    // An inode number is unique only per filesystem: the pid must have this very file open.
    if (Number.isInteger(pid) && pid > 0 && hasOpen(pid, real)) return pid;
  }
  return null;
}

function hasOpen(pid: number, file: string): boolean {
  try {
    const dir = `/proc/${pid}/fd`;
    return fs.readdirSync(dir).some((fd) => {
      try {
        return fs.readlinkSync(path.join(dir, fd)) === file;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Who holds the repo's driver lock, or null when nobody does (no lock file, or no live process holds it).
 * Passive: it reads /proc/locks and never opens the lock file, so it can neither take nor drop a lock.
 * `driver.json` is trusted only when it names the locking pid; just after a take it may lag, so this waits up
 * to `settleMs` for it, then answers `unit: false, slug: null` (the cautious answer for "may I start the unit").
 * Callers that would start the repo's unit: start it only when this is null or `unit` is true.
 */
export function driverHolder(repoRoot: string, settleMs = 500): DriverHolder | null {
  let file: string;
  try {
    file = driverLockPath(repoRoot);
    if (!fs.existsSync(file)) return null;
  } catch {
    return null;
  }
  const deadline = Date.now() + settleMs;
  for (;;) {
    const pid = lockingPid(file);
    if (pid === null) return null;
    const info = readInfo(infoPath(file));
    if (info?.pid === pid) return info;
    if (Date.now() >= deadline) return { pid, unit: false, slug: null, since: 0 };
    sleepSync(20);
  }
}

/** `another Captain is driving this repo (pid N)`, the line a refused driver prints. */
export function drivenBy(holder: DriverHolder | null): string {
  return `another Captain is driving this repo (pid ${holder?.pid ?? "unknown"})`;
}

export interface WaitForDriverLock {
  /** How long to wait between tries. */
  intervalMs: number;
  /** Default: a real timer. */
  wait?: (ms: number) => Promise<void>;
  /** Called once per holder it waits for (again when the holder changes). */
  onWait: (holder: DriverHolder | null) => void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The unit's take: tries until the lock is free, so a unit started beside a foreground run takes over when
 * that run ends, never exits, and never uses up its systemd start limit. SIGTERM ends it (`closeOnSignal`).
 */
export async function waitForDriverLock(
  repoRoot: string,
  role: DriverRole,
  options: WaitForDriverLock,
): Promise<DriverLock> {
  let last: number | null | undefined;
  for (;;) {
    const r = takeDriverLock(repoRoot, role);
    if (r.ok) return r.lock;
    const pid = r.holder?.pid ?? null;
    if (pid !== last) options.onWait(r.holder);
    last = pid;
    await (options.wait ?? sleep)(options.intervalMs);
  }
}
