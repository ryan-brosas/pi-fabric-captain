import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  FABRIC_PROVIDER_DISCOVER_EVENT,
  FABRIC_PROVIDER_REGISTER_EVENT,
  FABRIC_PROVIDER_WITHDRAW_EVENT,
  type FabricProviderDiscovery,
  type FabricProviderRegistration,
  type FabricProviderWithdrawalV1,
} from "pi-fabric/protocol";
import { createCaptainProvider } from "./captain/provider.js";
import { type RegisteredHerdrRunners, registerHerdrTemplateRunners } from "./herdr-runners.js";
import { registerCaptainUi } from "./tui/captain-ui.js";

export * from "./captain/index.js";
export * from "./herdr/hc-client.js";
export * from "./herdr/runner-factory.js";
export * from "./herdr/settlement.js";
export * from "./herdr/spawn-fence.js";
export * from "./herdr/templates.js";
export * from "./herdr/types.js";
export { registerHerdrTemplateRunners } from "./herdr-runners.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const RESIDENT_RUNNER_MODULE = path.join(THIS_DIR, "herdr-runners.js");

export default function piFabricCaptainExtension(pi: ExtensionAPI): void {
  const provider = createCaptainProvider();
  let runners: RegisteredHerdrRunners | null = null;
  let withdrawn = false;

  try {
    runners = registerHerdrTemplateRunners({ residentModule: RESIDENT_RUNNER_MODULE });
  } catch {
    runners = null;
  }

  const registerPayload: FabricProviderRegistration = {
    version: 1,
    provider,
    overwrite: true,
  };
  pi.events.emit(FABRIC_PROVIDER_REGISTER_EVENT, registerPayload);

  pi.events.on(FABRIC_PROVIDER_DISCOVER_EVENT, (event: unknown) => {
    if (withdrawn) return;
    const discovery = event as FabricProviderDiscovery | undefined;
    if (discovery && typeof discovery.register === "function") {
      discovery.register(provider, { overwrite: true });
    }
  });

  registerCaptainUi(pi);

  pi.on("session_shutdown", () => {
    withdrawn = true;
    const withdrawal: FabricProviderWithdrawalV1 = { name: provider.name };
    pi.events.emit(FABRIC_PROVIDER_WITHDRAW_EVENT, withdrawal);
    runners?.unregister();
    runners = null;
  });
}
