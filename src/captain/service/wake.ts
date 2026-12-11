import fs from "node:fs";
import path from "node:path";
import { type DriverHolder, driverHolder, PI_SETTLE_MS } from "./driver-lock.js";
import { type CommandRunner, firstLine, runCommand } from "./exec.js";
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

/** Starts the repo's Captain service after an answer or a resume, so it applies it. Tests pass a fake. */
export type Wake = (repoRoot: string, slug: string) => WakeResult;

export interface WakeDeps {
  run?: CommandRunner;
  paths?: ServicePaths;
  /** How long `driverHolder` waits for a lagging `driver.json`. Default `PI_SETTLE_MS`: Pi and `cards` call this. */
  settleMs?: number;
}

/**
 * Who drives `slug` once the unit is started while a manual `run` holds the repo's driver lock (Q48): the
 * manual run when it runs this very mission, else the service once the manual run ends. The unit waits for
 * the lock meanwhile. A `driver.json` that lags reads as a manual run of an unknown mission.
 */
function manualNote(d: DriverHolder, slug: string): string {
  if (d.slug === slug)
    return `; the manual run (pid ${d.pid}) drives ${slug} now and picks this up itself, and the service waits until it ends`;
  const of = d.slug ? ` of mission ${d.slug}` : "";
  return `; it waits for the manual run (pid ${d.pid})${of} and drives ${slug} when that run ends`;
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
  return (repoRoot, slug) => {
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
    const drives = unitSlug(fs.readFileSync(file, "utf8"));
    if (drives !== null && drives !== slug) {
      return {
        woke: false,
        unit: name,
        reason: `${name} drives mission ${drives}, not ${slug}; not started`,
      };
    }
    // Before the start: once started, the unit itself may hold the lock with a driver.json still lagging.
    const driver = driverHolder(root, { settleMs: deps.settleMs ?? PI_SETTLE_MS });
    const r = run("systemctl", ["--user", "start", name], { timeoutMs: 30_000 });
    if (r.status !== 0)
      return { woke: false, unit: name, reason: `systemctl --user start ${name} failed: ${firstLine(r)}` };
    const note = driver && !driver.unit ? manualNote(driver, slug) : "";
    return { woke: true, unit: name, reason: `started ${name} (a no-op if it was running)${note}` };
  };
}
