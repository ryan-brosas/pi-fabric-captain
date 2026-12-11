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
import { integrateSlice, prepareBaseWorktree, prepareSliceWorktree, verifySlice } from "./git-refinery.js";
import { CaptainStore } from "./store.js";
import type { AutonomyMode, DecisionCard, ReviewVerdict, SliceKind } from "./types.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const STARTER_TEMPLATES_DIR = path.resolve(MODULE_DIR, "../../templates");

export interface CaptainProviderOptions {
  herdrClient?: HerdrClient;
  templatesDir?: string;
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
        autonomy: { type: "string", enum: ["integration", "main", "manual"] },
        maxDispatches: { type: "integer", minimum: 1 },
        maxConcurrent: { type: "integer", minimum: 1 },
        maxRetries: { type: "integer", minimum: 0 },
        maxCostUsd: { type: "number", minimum: 0 },
        prepareWorktree: { type: "boolean" },
      },
    },
  },
  {
    name: "status",
    description: "Read mission state, budget counters, slices, and open Accept Card decisions.",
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
    name: "slice_claim",
    description:
      "Claim a ready slice under proven CaptainBudgetGate limits and exclusive file-scope leases, optionally creating its git worktree.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slug", "sliceId"],
      properties: {
        slug: { type: "string" },
        sliceId: { type: "string" },
        seatRunner: { type: "string" },
        seatMachine: { type: "string" },
        terminalAddress: { type: "string" },
        prepareWorktree: { type: "boolean" },
        repoRoot: { type: "string" },
      },
    },
  },
  {
    name: "slice_update",
    description:
      "Update a slice status, attach review/security/formal verdicts, or release/retry a failed slice.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slug", "sliceId"],
      properties: {
        slug: { type: "string" },
        sliceId: { type: "string" },
        action: { type: "string", enum: ["complete", "retry", "release", "review", "security", "formal"] },
        terminalAddress: { type: "string" },
        headSha: { type: "string" },
        reason: { type: "string" },
        verdict: {
          type: "object",
          properties: {
            reviewer: { type: "string" },
            runner: { type: "string" },
            passed: { type: "boolean" },
            findings: { type: "string" },
            artifactPath: { type: "string" },
          },
          required: ["reviewer", "runner", "passed", "findings"],
        },
        repoRoot: { type: "string" },
      },
    },
  },
  {
    name: "verify",
    description:
      "Verify a slice worktree: reject dirty trees, capture HEAD SHA and diff stats, classify security/formal risk, and run repo checks with raw EXIT_CODE receipts.",
    risk: "execute",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slug", "sliceId"],
      properties: {
        slug: { type: "string" },
        sliceId: { type: "string" },
        commands: { type: "array", items: { type: "string" } },
        repoRoot: { type: "string" },
      },
    },
  },
  {
    name: "integrate",
    description:
      "Enforce SHA binding, required blind tribunal + security + formal receipts, --no-ff merge into the isolated integration worktree, run post-merge tests, and auto-revert HEAD~1 on failure.",
    risk: "execute",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["slug", "sliceId"],
      properties: {
        slug: { type: "string" },
        sliceId: { type: "string" },
        postMergeCommands: { type: "array", items: { type: "string" } },
        cleanup: { type: "boolean" },
        repoRoot: { type: "string" },
      },
    },
  },
  {
    name: "decision_record",
    description:
      "Create or update an Accept Card decision record mirrored to the mission snapshot for /captain TUI and herdr-app.",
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
        status: { type: "string", enum: ["open", "approved", "rejected", "expired"] },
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
];

const DESCRIPTOR_MAP = new Map(DESCRIPTORS.map((d) => [d.name, d]));

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function optStr(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function strArr(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.map(String) : undefined;
}

export function createCaptainProvider(options: CaptainProviderOptions = {}): FabricProvider {
  const herdrClient = options.herdrClient ?? new CliHerdrClient();

  function openStore(repoRoot: string): CaptainStore {
    return new CaptainStore(repoRoot);
  }

  return {
    name: "captain",
    description:
      "Captain mission DAG, SQLite WAL state, proven budget/lease gates, repo-agnostic git Refinery, Accept Cards, and herdr-core template controls.",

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

      const store = openStore(repoRoot);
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
              autonomy: optStr(args.autonomy) as AutonomyMode | undefined,
              budget: {
                maxDispatches: typeof args.maxDispatches === "number" ? args.maxDispatches : undefined,
                maxConcurrent: typeof args.maxConcurrent === "number" ? args.maxConcurrent : undefined,
                maxRetries: typeof args.maxRetries === "number" ? args.maxRetries : undefined,
                maxCostUsd: typeof args.maxCostUsd === "number" ? args.maxCostUsd : undefined,
              },
            });
            let worktree: { integrationDir: string; targetBranch: string } | undefined;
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

          case "slice_claim": {
            const slug = str(args.slug);
            const sliceId = str(args.sliceId);
            context.activity?.({ type: "progress", message: `Claiming slice ${sliceId}` });
            const claimed = store.claimSlice(slug, sliceId, {
              seatRunner: optStr(args.seatRunner),
              seatMachine: optStr(args.seatMachine),
              terminalAddress: optStr(args.terminalAddress),
            });
            if (!claimed.ok) return claimed;

            let worktree: { worktreePath: string; branchName: string; baseRef: string } | undefined;
            if (args.prepareWorktree !== false) {
              worktree = prepareSliceWorktree(store, slug, sliceId);
            }
            return {
              ok: true,
              slice: store.getSlice(slug, sliceId) ?? claimed.slice,
              worktree,
            };
          }

          case "slice_update": {
            const slug = str(args.slug);
            const sliceId = str(args.sliceId);
            const action = optStr(args.action) ?? "complete";
            if (action === "complete") {
              const slice = store.markSliceCompleted(slug, sliceId, {
                headSha: optStr(args.headSha),
                terminalAddress: optStr(args.terminalAddress),
              });
              return { ok: true, slice };
            }
            if (action === "retry") {
              return store.retrySlice(slug, sliceId, optStr(args.reason) ?? "Retry requested");
            }
            if (action === "release") {
              return store.releaseSlice(slug, sliceId, optStr(args.reason) ?? "Released");
            }
            if (action === "review" || action === "security" || action === "formal") {
              const rawV = (args.verdict ?? {}) as Record<string, unknown>;
              const verdict: ReviewVerdict = {
                reviewer: str(rawV.reviewer, "reviewer"),
                runner: str(rawV.runner, "herdr.reviewer"),
                passed: Boolean(rawV.passed),
                findings: str(rawV.findings, ""),
                artifactPath: optStr(rawV.artifactPath),
                recordedAt: Date.now(),
              };
              const slice = store.recordReview(slug, sliceId, action, verdict);
              return { ok: true, slice };
            }
            throw new Error(`Unsupported slice_update action: ${action}`);
          }

          case "verify": {
            const slug = str(args.slug);
            const sliceId = str(args.sliceId);
            context.activity?.({ type: "progress", message: `Verifying slice ${sliceId}` });
            return verifySlice(store, slug, sliceId, {
              commands: strArr(args.commands),
            });
          }

          case "integrate": {
            const slug = str(args.slug);
            const sliceId = str(args.sliceId);
            context.activity?.({ type: "progress", message: `Integrating slice ${sliceId}` });
            return integrateSlice(store, slug, sliceId, {
              postMergeCommands: strArr(args.postMergeCommands),
              cleanup: args.cleanup !== false,
            });
          }

          case "decision_record": {
            const slug = str(args.slug);
            const card: DecisionCard = {
              id: str(args.id),
              missionSlug: slug,
              sliceId: optStr(args.sliceId) ?? null,
              title: str(args.title),
              summary: str(args.summary),
              changesSummary: optStr(args.changesSummary) ?? "",
              checksSummary: optStr(args.checksSummary) ?? "",
              proofPaths: strArr(args.proofPaths) ?? [],
              terminalAddress: optStr(args.terminalAddress) ?? null,
              fabricDecisionId: optStr(args.fabricDecisionId) ?? null,
              status: str(args.status) as DecisionCard["status"],
              createdAt: Date.now(),
              updatedAt: Date.now(),
            };
            store.upsertDecision(card);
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
