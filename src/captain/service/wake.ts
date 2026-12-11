import fs from "node:fs";
import path from "node:path";
import { type DriverHolder, driverHolder, lagging, PI_SETTLE_MS } from "./driver-lock.js";
import { type CommandRunner, firstLine, runCommand } from "./exec.js";
import type { ServiceDrive } from "./lifecycle.js";
import { defaultServicePaths } from "./paths.js";
import type { ServicePaths } from "./types.js";
import { unitName, unitSlug } from "./unit.js";

/** What waking a repo's service did. */
export interface WakeResult {
  woke: boolean;
  /** The unit name, when one is installed. */
  unit: string | null;
  reason: string;
}

/**
 * Starts the repo's Captain service after an answer or a resume, so it applies it. Tests pass a fake. `drive`
 * is `serviceDrive(store, slug)` from a caller with the store; undefined when unknown.
 */
export type Wake = (repoRoot: string, slug: string, drive?: ServiceDrive) => WakeResult;

export interface WakeDeps {
  run?: CommandRunner;
  paths?: ServicePaths;
  /** How long `driverHolder` waits for a lagging `driver.json`. Default `PI_SETTLE_MS`: Pi and `cards` call this. */
  settleMs?: number;
}

/**
 * Who drives `slug` once the unit is started (Q48): a manual `run` of this very mission drives it now; a mission
 * not started (re-check N1) needs a `start`; one whose slices are all done, or that ended, has nothing left
 * for the service (re-check 2 N1); else, beside another manual run, the service drives it once that run ends,
 * the unit waiting for the lock meanwhile. A `driver.json` that lags may be the unit or a manual run, so it
 * reads as "another Captain" (re-check N4). A mission run by hand stays yours until `start` (Q50), so the
 * service takes it over after that run only once started. Done or ended comes first, even beside a manual run of
 * it (review N5): neither that run nor the service has anything left to drive.
 */
function driverNote(d: DriverHolder | null, slug: string, drive: ServiceDrive | undefined): string {
  const manual = d && !d.unit ? d : null;
  const yours = drive === "manual" || drive === "not-started";
  if (drive === "done") return `; every slice of ${slug} is done, so the service has nothing left to drive`;
  if (drive === "ended") return `; mission ${slug} has ended, so the service has nothing left to drive`;
  if (manual?.slug === slug) {
    const after = yours
      ? `; it stays yours when that run ends: run start ${slug} to have the service drive it`
      : ", and the service waits until it ends";
    return `; the manual run (pid ${manual.pid}) drives ${slug} now and picks this up itself${after}`;
  }
  if (yours) return `; run start ${slug} to have the service drive it`;
  if (!manual) return "";
  if (lagging(manual))
    return `; it waits for another Captain (pid ${manual.pid}) and drives ${slug} when that one ends`;
  const of = manual.slug ? ` of mission ${manual.slug}` : "";
  return `; it waits for the manual run (pid ${manual.pid})${of} and drives ${slug} when that run ends`;
}

/**
 * `systemctl --user start <unit>` on the repo's unit, when its file is installed and it drives `slug`: the
 * current unit names no mission and drives every started mission of its repo; a 4.5a unit names one.
 * Starting a running unit is a no-op. A unit that exited on a blocked slice (exit 1) or a pause (exit 3)
 * is not restarted by systemd, so this is what brings it back. It starts the unit beside a manual `run` too
 * (Q48): that run drives only its own mission, and the unit waits for the driver lock; `reason` says who
 * drives `slug`.
 */
export function systemdWake(deps: WakeDeps = {}): Wake {
  const run = deps.run ?? runCommand;
  return (repoRoot, slug, drive) => {
    const paths = deps.paths ?? defaultServicePaths();
    let root: string;
    try {
      root = fs.realpathSync(repoRoot);
    } catch {
      root = path.resolve(repoRoot);
    }
    const name = unitName(root, run);
    const file = path.join(paths.unitDir, name);
    if (!fs.existsSync(file)) {
      return {
        woke: false,
        unit: null,
        reason: `no Captain unit installed for ${root}; start it with pi-fabric-captain start ${root} ${slug}`,
      };
    }
    const named = unitSlug(fs.readFileSync(file, "utf8"));
    if (named !== null && named !== slug) {
      return {
        woke: false,
        unit: name,
        reason: `${name} drives mission ${named}, not ${slug}; not started`,
      };
    }
    // Before the start: once started, the unit itself may hold the lock with a driver.json still lagging.
    const driver = driverHolder(root, { settleMs: deps.settleMs ?? PI_SETTLE_MS });
    const r = run("systemctl", ["--user", "start", name], { timeoutMs: 30_000 });
    if (r.status !== 0)
      return { woke: false, unit: name, reason: `systemctl --user start ${name} failed: ${firstLine(r)}` };
    const note = driverNote(driver, slug, drive);
    return { woke: true, unit: name, reason: `started ${name} (a no-op if it was running)${note}` };
  };
}
