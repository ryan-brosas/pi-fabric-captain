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
 * Strong references to the held connections, with how many users in this process share each one (the take
 * plus every `withDriverLock` borrowing it). Bun closes a DatabaseSync it garbage-collects, and closing the
 * file drops its fcntl lock (m4-5d probe), so a lock must never be reachable only from a local. The map is not
 * what keeps a second take from dropping the lock: SQLite shares one fd per inode, so a second DatabaseSync
 * that fails and closes leaves it held. Only a raw `fs` open and close of driver.lock in the holder drops it,
 * which no Captain code does; the map makes a second take refuse and keeps the connection alive.
 */
const held = new Map<string, { db: DatabaseSync; refs: number; loops: number }>();

/** The settle Pi's start, resume and card-answer paths pass to `driverHolder`: they must not block Pi for long. */
export const PI_SETTLE_MS = 50;

const infoPath = (lockFile: string) => path.join(path.dirname(lockFile), DRIVER_INFO_FILE);

function writeInfo(file: string, holder: DriverHolder): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(holder)}\n`);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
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

/** One user of this process's lock is done; the last one closes it, which drops the lock. */
function release(lockFile: string): void {
  const entry = held.get(lockFile);
  if (!entry) return;
  entry.refs -= 1;
  if (entry.refs > 0) return;
  try {
    // Still holding the lock here, so no other driver's driver.json can be removed.
    if (readInfo(infoPath(lockFile))?.pid === process.pid) fs.rmSync(infoPath(lockFile), { force: true });
  } catch {
    // Best effort (re-check 2 MF1): a driver.json left behind counts only while its pid holds the lock.
  } finally {
    held.delete(lockFile);
    entry.db.close();
  }
}

/** A release that counts once however often it is called. */
function once(lockFile: string): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    release(lockFile);
  };
}

export interface TakeOptions {
  now?: () => number;
  /** The settle of the refused holder's `driverHolder`. Default 500 ms. */
  settleMs?: number;
}

/**
 * Takes the repo's driver lock without waiting: an fcntl lock the OS drops when this process dies, SIGKILL
 * included, so a crash leaves no stale lock. Refused, it names the holder when it can. The repo must already
 * have `.pi/captains/` (a Captain store).
 */
export function takeDriverLock(repoRoot: string, role: DriverRole, opts: TakeOptions = {}): TakeDriverLock {
  const file = driverLockPath(repoRoot);
  const holderNow = () => driverHolder(repoRoot, { settleMs: opts.settleMs });
  // A second take in this process is refused: the first one's owner releases it.
  if (held.has(file)) return { ok: false, holder: holderNow() };
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(file);
  } catch (err) {
    throw cannotLock(file, err);
  }
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("PRAGMA locking_mode = EXCLUSIVE");
    // In exclusive locking mode the lock this takes stays after COMMIT, until the connection closes.
    db.exec("BEGIN EXCLUSIVE");
    db.exec("COMMIT");
  } catch (err) {
    db.close();
    if (!isBusy(err) && !/database is locked/i.test(String(err))) throw cannotLock(file, err);
    return { ok: false, holder: holderNow() };
  }
  held.set(file, { db, refs: 1, loops: 0 });
  const holder: DriverHolder = { pid: process.pid, ...role, since: (opts.now ?? Date.now)() };
  try {
    writeInfo(infoPath(file), holder);
  } catch (err) {
    // Re-check 2 MF1: no caller got a release yet, so a throw here must let go (a full disk, say), or this
    // process (Pi, for captain.start) would hold the repo's lock until it exits.
    held.delete(file);
    db.close();
    throw cannotWriteInfo(infoPath(file), err);
  }
  return { ok: true, lock: { path: file, holder, release: once(file) } };
}

/** Re-check 2 N2: an error opening driver.lock names the file and what to do, not only SQLite's line. */
function cannotLock(file: string, err: unknown): Error {
  const why = err instanceof Error ? err.message : String(err);
  return new Error(
    `can't take the driver lock ${file}: ${why}; make sure this user can read and write it and its folder`,
  );
}

/** 4.5d re-check 3 N1: a failed driver.json write names its folder and what to do, like `cannotLock`. */
function cannotWriteInfo(info: string, err: unknown): Error {
  const why = err instanceof Error ? err.message : String(err);
  return new Error(
    `can't write the driver info file ${info}: ${why}; make sure this user can write its folder ${path.dirname(info)}`,
  );
}

/**
 * Runs one step loop, `fn`, while this process holds the repo's driver lock. A process that already holds it
 * (the CLI's `run`) lends it, and the lock stays until its owner releases it. Otherwise this takes it, and
 * releases it after `fn`. Throws `another Captain is driving this repo (pid N)` when another process holds
 * it, and `a step loop in this process (pid N) is already driving this repo` while one runs here (re-check
 * N2): the lock is per process, so loops are counted apart from the take. `runMission` and `driveMissions`
 * run through this, so a library caller can't step missions beside the service or beside itself.
 */
export async function withDriverLock<T>(
  repoRoot: string,
  role: DriverRole,
  fn: () => Promise<T>,
): Promise<T> {
  const file = driverLockPath(repoRoot);
  const mine = held.get(file);
  let done: () => void;
  if (mine) {
    if (mine.loops > 0)
      throw new Error(`a step loop in this process (pid ${process.pid}) is already driving this repo`);
    mine.refs += 1;
    done = once(file);
  } else {
    const r = takeDriverLock(repoRoot, role);
    if (!r.ok) throw new Error(drivenBy(r.holder));
    done = r.lock.release;
  }
  const entry = held.get(file);
  if (entry) entry.loops += 1;
  try {
    return await fn();
  } finally {
    if (entry) entry.loops -= 1;
    done();
  }
}

/** What `/proc/locks` says about `lockFile`: the locking pid, or why there is none. */
type Locking = { pid: number } | { pid: null; unreadable: boolean; lines: string[] };

/** The pid of the process holding a write lock on `lockFile`, from /proc/locks (Linux only, ADR 0005). */
function lockingPid(lockFile: string, procLocks: string): Locking {
  const ino = String(fs.statSync(lockFile).ino);
  const real = fs.realpathSync(lockFile);
  let text: string;
  try {
    text = fs.readFileSync(procLocks, "utf8");
  } catch {
    return { pid: null, unreadable: true, lines: [] };
  }
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    // "1: POSIX  ADVISORY  WRITE 1234 08:02:5678 0 EOF"; a waiter's line has "->" after the number.
    const f = line.trim().split(/\s+/);
    if (f.some((x) => x.split(":")[2] === ino)) lines.push(line);
    if (f[1] !== "POSIX" || f[3] !== "WRITE" || f[5]?.split(":")[2] !== ino) continue;
    const pid = Number(f[4]);
    // An inode number is unique only per filesystem: the pid must have this very file open.
    if (Number.isInteger(pid) && pid > 0 && hasOpen(pid, real)) return { pid };
  }
  return { pid: null, unreadable: false, lines };
}

/** N3: a holder missed while driver.lock exists leaves evidence when `CAPTAIN_DEBUG_DRIVER_LOCK` is set. */
function debugMiss(file: string, lines: readonly string[]): void {
  if (!process.env.CAPTAIN_DEBUG_DRIVER_LOCK) return;
  let ino = "?";
  try {
    ino = String(fs.statSync(file).ino);
  } catch {
    // Removed meanwhile; still say what /proc/locks had.
  }
  const shown = lines.length > 0 ? lines.join(" | ") : "none";
  console.error(
    `driver-lock debug: no holder for ${file} (inode ${ino}); /proc/locks lines for it: ${shown}`,
  );
}

/** Whether `pid` is a live process (a pid we may not signal still counts). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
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

export interface HolderOptions {
  /** How long to wait for `driver.json` to name the locking pid. Default 500 ms; Pi passes `PI_SETTLE_MS`. */
  settleMs?: number;
  /** Test seam: the file read as /proc/locks. */
  procLocks?: string;
}

/**
 * Who holds the repo's driver lock, or null when nobody does (no lock file, or no live process holds it).
 * Passive: it reads /proc/locks and never opens the lock file, so it can neither take nor drop a lock.
 * `driver.json` is trusted only when it names the locking pid; just after a take it may lag, so this waits up
 * to `settleMs` for it, then answers `unit: false, slug: null`: a manual run of an unknown mission, the
 * cautious answer (start then leaves half-made worktrees alone). With /proc/locks unreadable it can't see the
 * lock, so it trusts a `driver.json` whose pid is alive, again as `unit: false`, and answers null without one.
 */
export function driverHolder(repoRoot: string, opts: HolderOptions = {}): DriverHolder | null {
  let file: string;
  try {
    file = driverLockPath(repoRoot);
    if (!fs.existsSync(file)) return null;
  } catch {
    return null;
  }
  const deadline = Date.now() + (opts.settleMs ?? 500);
  for (;;) {
    const locking = lockingPid(file, opts.procLocks ?? "/proc/locks");
    const info = readInfo(infoPath(file));
    if (locking.pid === null) {
      if (locking.unreadable && info && alive(info.pid)) return { ...info, unit: false };
      debugMiss(file, locking.lines);
      return null;
    }
    if (info?.pid === locking.pid) return info;
    if (Date.now() >= deadline) return { pid: locking.pid, unit: false, slug: null, since: 0 };
    sleepSync(20);
  }
}

/**
 * A holder read while its `driver.json` still lagged: `driverHolder`'s cautious answer. It may be the unit or a
 * manual run, so start and the wake call it "another Captain (pid N)" (re-check N4).
 */
export const lagging = (d: DriverHolder): boolean => !d.unit && d.slug === null && d.since === 0;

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
