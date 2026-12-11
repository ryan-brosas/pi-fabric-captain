import { fileURLToPath } from "node:url";
import { getAgentRunner, registerAgentRunner } from "pi-fabric/runners";
import { CliHerdrClient } from "./herdr/hc-client.js";
import { createHerdrHostedRunner } from "./herdr/runner-factory.js";
import { discoverHerdrTemplates, resolveHerdrTemplatesDir } from "./herdr/templates.js";
import type { HerdrClient, HerdrTemplate } from "./herdr/types.js";

export interface RegisterHerdrRunnersOptions {
  templatesDir?: string;
  client?: HerdrClient;
  residentModule?: string;
  defaultMachine?: string;
  env?: NodeJS.ProcessEnv;
}

export interface RegisteredHerdrRunners {
  templates: HerdrTemplate[];
  runnerIds: string[];
  unregister: () => void;
}

const THIS_MODULE_PATH = fileURLToPath(import.meta.url);

export function registerHerdrTemplateRunners(
  options: RegisterHerdrRunnersOptions = {},
): RegisteredHerdrRunners {
  const templatesDir = options.templatesDir ?? resolveHerdrTemplatesDir(options.env);
  const templates = discoverHerdrTemplates(templatesDir);
  const client = options.client ?? new CliHerdrClient({ env: options.env });
  const residentModule = options.residentModule ?? THIS_MODULE_PATH;

  const cleanups: Array<() => void> = [];
  const runnerIds: string[] = [];

  for (const template of templates) {
    const adapter = createHerdrHostedRunner(template, {
      client,
      residentModule,
      defaultMachine: options.defaultMachine,
    });
    if (getAgentRunner(adapter.id)) {
      runnerIds.push(adapter.id);
      continue;
    }
    cleanups.push(registerAgentRunner(adapter));
    runnerIds.push(adapter.id);
  }

  return {
    templates,
    runnerIds,
    unregister: () => {
      for (const fn of cleanups) {
        try {
          fn();
        } catch {
          // Ignore teardown errors during reload/unload
        }
      }
    },
  };
}

// Auto-register when imported via pi-fabric `runnerModules` or `residentModule`.
const AUTO_REGISTERED_KEY = Symbol.for("pi-fabric-captain.herdrRunnersLoaded.v1");
const g = globalThis as unknown as Record<symbol, RegisteredHerdrRunners | undefined>;
if (!g[AUTO_REGISTERED_KEY] && process.env.PI_CAPTAIN_SKIP_AUTO_REGISTER !== "1") {
  g[AUTO_REGISTERED_KEY] = registerHerdrTemplateRunners();
}
