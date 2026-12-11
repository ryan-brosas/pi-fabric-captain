import os from "node:os";
import path from "node:path";
import type { ServicePaths } from "./types.js";

/** The real service paths, honouring `XDG_CONFIG_HOME` and `XDG_DATA_HOME` like systemd does. */
export function defaultServicePaths(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): ServicePaths {
  const config = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const data = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return {
    unitDir: path.join(config, "systemd", "user"),
    envFile: path.join(config, "pi-fabric-captain", "env"),
    releasesRoot: path.join(data, "pi-fabric-captain", "releases"),
  };
}

export { isBelow, isWithin, realish, unsafeBelow } from "../fs-paths.js";
