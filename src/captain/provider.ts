import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  FabricActionDescriptor,
  FabricInvocationContext,
  FabricProvider,
  FabricProviderListRequest,
} from "pi-fabric/protocol";
import { CliHerdrClient } from "../herdr/hc-client.js";
import {
  discoverHerdrTemplates,
  installStarterTemplates,
  resolveHerdrTemplatesDir,
} from "../herdr/templates.js";
import type { HerdrClient } from "../herdr/types.js";
import { prepareBaseWorktree } from "./git-refinery.js";
import { CONTROL_DESCRIPTORS, controlRoot, invokeControl, isControlAction } from "./provider-control.js";
import type { StartDeps } from "./service/start.js";
import type { Wake } from "./service/wake.js";
import { CaptainStore } from "./store.js";
import type { SliceKind } from "./types.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const STARTER_TEMPLATES_DIR = path.resolve(MODULE_DIR, "../../templates");

export interface CaptainProviderOptions {
  herdrClient?: HerdrClient;
  templatesDir?: string;
  /** Overrides for `captain.start`; tests point every path at a temp dir and stub systemd. */
  start?: Partial<StartDeps>;
  /** Starts the repo's service after a card answer or a resume. Default: `systemctl --user start`. */
  wake?: Wake;
}

const DESCRIPTORS: FabricActionDescriptor[] = [
  {
    name: "init",
    description:
      "Initialize or resume a Captain mission with SQLite WAL store, Capy Drive files, and isolated integration worktree.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slug", "goal"],
      properties: {
        slug: { type: "string", minLength: 1 },
        goal: { type: "string", minLength: 1 },
        repoRoot: { type: "string" },
        baseBranch: { type: "string" },
        tokenCap: { type: "integer", minimum: 1 },
        minuteCap: { type: "integer", minimum: 1 },
        dollarCap: { type: "number", minimum: 0 },
        gracePercent: { type: "integer", minimum: 0 },
        maxRetries: { type: "integer", minimum: 0 },
        maxSplitDepth: { type: "integer", minimum: 0 },
        prepareWorktree: { type: "boolean" },
      },
    },
  },
  {
    name: "status",
    description: "Read mission state, spend against caps, slices, and open Accept Card decisions.",
    risk: "read",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        slug: { type: "string" },
        repoRoot: { type: "string" },
      },
    },
  },
  {
    name: "slice_add",
    description:
      "Add a slice node with dependencies, file-scope globs, and preferred runner seat to a mission DAG.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slug", "id", "title"],
      properties: {
        slug: { type: "string" },
        id: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        kind: { type: "string", enum: ["parallel", "stacked", "research", "formal"] },
        seatRunner: { type: "string" },
        seatMachine: { type: "string" },
        scopeGlobs: { type: "array", items: { type: "string" } },
        dependsOn: { type: "array", items: { type: "string" } },
        parentSliceId: { type: "string" },
        repoRoot: { type: "string" },
      },
    },
  },
  {
    name: "decision_record",
    description:
      "Record a note card from Pi (information only), shown with the mission's Accept Cards in /captain and herdr-app. status cancelled closes it. The id may not have the service's c<N> format (use n1, n2, ...). The service's own cards are answered with captain.card_answer. Refused from a Captain mission folder.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slug", "id", "title", "summary", "status"],
      properties: {
        slug: { type: "string" },
        id: { type: "string" },
        sliceId: { type: "string" },
        title: { type: "string" },
        summary: { type: "string" },
        changesSummary: { type: "string" },
        checksSummary: { type: "string" },
        proofPaths: { type: "array", items: { type: "string" } },
        terminalAddress: { type: "string" },
        fabricDecisionId: { type: "string" },
        status: { type: "string", enum: ["open", "cancelled"] },
        repoRoot: { type: "string" },
      },
    },
  },
  {
    name: "herdr_templates",
    description:
      "List discovered herdr-core templates and their pi-fabric runner IDs, optionally installing missing starter templates.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        installMissing: { type: "boolean" },
      },
    },
  },
  {
    name: "herdr_keep",
    description: "Bring a background herdr-core crew terminal into a live herdr-app pane (terminal.keep).",
    risk: "execute",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["terminal"],
      properties: {
        terminal: { type: "string", minLength: 1 },
        place: { type: "string", enum: ["tab", "right", "down"] },
      },
    },
  },
  {
    name: "herdr_park",
    description:
      "Park a visible herdr-app crew pane back into the background while it keeps running (terminal.park).",
    risk: "execute",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["terminal"],
      properties: {
        terminal: { type: "string", minLength: 1 },
      },
    },
  },
  {
    name: "herdr_peek",
    description:
      "Peek at a background herdr-core crew terminal over the active herdr-app tab (terminal.peek).",
    risk: "execute",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["terminal"],
      properties: {
        terminal: { type: "string", minLength: 1 },
      },
    },
  },
  ...CONTROL_DESCRIPTORS,
];

const DESCRIPTOR_MAP = new Map(DESCRIPTORS.map((d) => [d.name, d]));

/** Loop actions only the Captain service runs. Pi sessions plan and steer; they never drive. */
const SERVICE_ONLY = new Set(["slice_claim", "slice_update", "verify", "integrate"]);

function serviceOnlyMessage(actionName: string): string {
  return `captain.${actionName} is run only by the Captain service (pi-fabric-captain@<repo>.service), the only driver of a repo's missions. From Pi, use captain.status, captain.slice_add, captain.decision_record, captain.card_answer, captain.start, captain.pause, captain.resume and captain.set_caps.`;
}

/** `notPermitted` is how pi-fabric names a refused action when `describe` misses, instead of "Unknown Fabric action". */
export type CaptainProvider = FabricProvider & { notPermitted(actionName: string): string | undefined };

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function optStr(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optNum(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function strArr(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.map(String) : undefined;
}

export function createCaptainProvider(options: CaptainProviderOptions = {}): CaptainProvider {
  const herdrClient = options.herdrClient ?? new CliHerdrClient();

  function openStore(repoRoot: string): CaptainStore {
    return new CaptainStore(repoRoot);
  }

  return {
    name: "captain",
    description:
      "Plan Captain missions (init, slice_add, status), start, pause and resume them, set caps, record Accept Cards, and control herdr-core workers. The Captain service drives the loop.",

    async list(request: FabricProviderListRequest): Promise<FabricActionDescriptor[]> {
      let items = DESCRIPTORS;
      if (request.query) {
        const q = request.query.toLowerCase();
        items = items.filter(
          (d) => d.name.toLowerCase().includes(q) || d.description.toLowerCase().includes(q),
        );
      }
      if (request.limit && request.limit > 0) {
        return items.slice(0, request.limit);
      }
      return items;
    },

    async describe(actionName: string): Promise<FabricActionDescriptor | undefined> {
      return DESCRIPTOR_MAP.get(actionName);
    },

    notPermitted(actionName: string): string | undefined {
      return SERVICE_ONLY.has(actionName) ? serviceOnlyMessage(actionName) : undefined;
    },

    async invoke(
      actionName: string,
      args: Record<string, unknown>,
      context: FabricInvocationContext,
    ): Promise<unknown> {
      const repoRoot = optStr(args.repoRoot) ?? context.cwd;

      if (actionName === "herdr_templates") {
        const templatesDir = options.templatesDir ?? resolveHerdrTemplatesDir();
        let installResult: { installed: string[]; skipped: string[] } | undefined;
        if (args.installMissing === true) {
          installResult = installStarterTemplates(STARTER_TEMPLATES_DIR, templatesDir);
        }
        const templates = discoverHerdrTemplates(templatesDir);
        return {
          templatesDir,
          installResult,
          templates: templates.map((t) => ({
            name: t.name,
            runnerId: t.runnerId,
            description: t.description,
            readOnly: t.readOnly,
            ready: t.ready,
          })),
        };
      }

      if (actionName === "herdr_keep") {
        const terminal = str(args.terminal);
        const place = optStr(args.place) ?? "right";
        const out = await herdrClient.appCommand?.("terminal.keep", { terminal, place });
        return { ok: true, terminal, place, output: out ?? "" };
      }

      if (actionName === "herdr_park") {
        const terminal = str(args.terminal);
        const out = await herdrClient.appCommand?.("terminal.park", { terminal });
        return { ok: true, terminal, output: out ?? "" };
      }

      if (actionName === "herdr_peek") {
        const terminal = str(args.terminal);
        const out = await herdrClient.appCommand?.("terminal.peek", { terminal });
        return { ok: true, terminal, output: out ?? "" };
      }

      if (SERVICE_ONLY.has(actionName)) {
        throw new Error(serviceOnlyMessage(actionName));
      }

      if (isControlAction(actionName))
        return invokeControl(actionName, args, context, options.start, options.wake);

      // A note goes through the controls' caller guard: a worker's own session may not write cards.
      const store = openStore(
        actionName === "decision_record" ? controlRoot(context.cwd, optStr(args.repoRoot)) : repoRoot,
      );
      try {
        switch (actionName) {
          case "init": {
            const slug = str(args.slug);
            context.activity?.({
              type: "entity",
              id: `captain:${slug}`,
              kind: "custom",
              name: `Captain ${slug}`,
            });
            const mission = store.initMission({
              slug,
              goal: str(args.goal),
              baseBranch: optStr(args.baseBranch),
              caps: {
                tokens: optNum(args.tokenCap),
                minutes: optNum(args.minuteCap),
                dollarCents:
                  typeof args.dollarCap === "number" ? Math.round(args.dollarCap * 100) : undefined,
                gracePercent: optNum(args.gracePercent),
                maxRetries: optNum(args.maxRetries),
                maxSplitDepth: optNum(args.maxSplitDepth),
              },
            });
            let worktree: { integrationDir: string; integrationBranch: string } | undefined;
            if (args.prepareWorktree !== false) {
              worktree = prepareBaseWorktree(store, slug);
            }
            return { mission: store.getMission(slug) ?? mission, worktree };
          }

          case "status": {
            const slug = optStr(args.slug);
            if (!slug) {
              return { missions: store.listMissions() };
            }
            const mission = store.getMission(slug);
            if (!mission) return { found: false, slug };
            return {
              found: true,
              mission,
              readySlices: store.listReadySlices(slug).map((s) => s.id),
              slices: store.listSlices(slug),
              decisions: store.listDecisions(slug),
            };
          }

          case "slice_add": {
            const slice = store.addSlice({
              missionSlug: str(args.slug),
              id: str(args.id),
              title: str(args.title),
              description: optStr(args.description),
              kind: optStr(args.kind) as SliceKind | undefined,
              seatRunner: optStr(args.seatRunner),
              seatMachine: optStr(args.seatMachine),
              scopeGlobs: strArr(args.scopeGlobs),
              dependsOn: strArr(args.dependsOn),
              parentSliceId: optStr(args.parentSliceId),
            });
            return { slice };
          }

          case "decision_record": {
            const card = store.recordNote(
              {
                id: str(args.id),
                missionSlug: str(args.slug),
                sliceId: optStr(args.sliceId) ?? null,
                title: str(args.title),
                summary: str(args.summary),
                changesSummary: optStr(args.changesSummary) ?? "",
                checksSummary: optStr(args.checksSummary) ?? "",
                proofPaths: strArr(args.proofPaths) ?? [],
                terminalAddress: optStr(args.terminalAddress) ?? null,
                fabricDecisionId: optStr(args.fabricDecisionId) ?? null,
              },
              str(args.status) === "cancelled",
            );
            return { ok: true, decision: card };
          }

          default:
            throw new Error(`Unknown captain action: ${actionName}`);
        }
      } finally {
        store.close();
      }
    },
  };
}
