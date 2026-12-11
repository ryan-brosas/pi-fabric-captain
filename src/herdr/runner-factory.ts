import fs from "node:fs";
import path from "node:path";
import type {
  FabricHostedLiveness,
  FabricHostedReporter,
  FabricHostedRunContext,
  FabricHostedRunner,
  FabricRunnerCapabilities,
  FabricRunStopReason,
} from "pi-fabric/runners";
import {
  buildHerdrTaskPrompt,
  captureGitPorcelain,
  evaluateSettlement,
  readHerdrReport,
  verifyReadOnlyUnchanged,
} from "./settlement.js";
import type { HerdrClient, HerdrLocator, HerdrTemplate } from "./types.js";

export interface CreateHerdrRunnerOptions {
  client: HerdrClient;
  residentModule?: string;
  defaultMachine?: string;
  pollFallbackMs?: number;
  idleGraceMs?: number;
}

/** Captain's mission worktrees live under `.pi/captains/`, and only the Captain service starts workers there. */
function refuseMissionWorktree(cwd: string): void {
  const parts = path.resolve(cwd).split(path.sep);
  if (parts.some((part, i) => part === ".pi" && parts[i + 1] === "captains")) {
    throw new Error(
      `${cwd} is a Captain mission worktree: only the Captain service (pi-fabric-captain@<repo>.service) starts workers there.`,
    );
  }
}

function sanitizeTerminalName(runId: string, templateName: string): string {
  const cleanId = runId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "")
    .slice(-12);
  const cleanTpl = templateName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .slice(0, 12);
  return `cap-${cleanTpl}-${cleanId}`.replace(/--+/g, "-").slice(0, 32);
}

function asLocator(raw: unknown): HerdrLocator {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid HerdrLocator payload");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.terminalName !== "string" || typeof obj.template !== "string") {
    throw new Error("HerdrLocator missing required terminalName or template");
  }
  return {
    version: 1,
    runId: String(obj.runId ?? ""),
    terminalName: obj.terminalName,
    address: typeof obj.address === "string" ? obj.address : undefined,
    template: obj.template,
    cwd: String(obj.cwd ?? process.cwd()),
    machine: typeof obj.machine === "string" ? obj.machine : undefined,
    reportPath: String(obj.reportPath ?? ""),
    readOnly: Boolean(obj.readOnly),
    baselinePorcelain: typeof obj.baselinePorcelain === "string" ? obj.baselinePorcelain : null,
    createdAt: typeof obj.createdAt === "number" ? obj.createdAt : Date.now(),
  };
}

function extractQuestionText(answer: unknown): string | null {
  if (!answer || typeof answer !== "object") return null;
  const obj = answer as Record<string, unknown>;
  if (obj.cancelled === true) return null;
  if (typeof obj.value === "string" && obj.value.trim().length > 0) return obj.value.trim();
  return null;
}

function targetAddress(locator: HerdrLocator): string {
  if (locator.address) return locator.address;
  return locator.machine ? `${locator.machine}/${locator.terminalName}` : locator.terminalName;
}

const CAPABILITIES: Readonly<FabricRunnerCapabilities> = Object.freeze({
  recursiveFabric: false,
  steer: true,
  followUp: true,
  persistentSessions: false,
  kernels: false,
  handoff: false,
  modelDiscovery: false,
  imageInput: false,
  compaction: false,
  questions: true,
  sleep: false,
  writePolicy: true,
});

export function createHerdrHostedRunner(
  template: HerdrTemplate,
  options: CreateHerdrRunnerOptions,
): FabricHostedRunner {
  const { client, residentModule, defaultMachine } = options;
  const pollFallbackMs = options.pollFallbackMs ?? 1_500;
  const idleGraceMs = options.idleGraceMs ?? 2_500;

  const activeWatchers = new Map<string, () => void>();

  async function watchUntilSettled(
    locator: HerdrLocator,
    context: FabricHostedRunContext,
    reporter: FabricHostedReporter,
    baselinePorcelain: string | null,
  ): Promise<void> {
    const target = targetAddress(locator);
    const controller = new AbortController();
    let settled = false;
    let asking = false;
    let doneObservedAt: number | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    let unsub: (() => void) | null = null;

    const cleanup = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (unsub) {
        unsub();
        unsub = null;
      }
      controller.abort();
      activeWatchers.delete(locator.runId);
    };

    activeWatchers.set(locator.runId, cleanup);

    const checkOnce = async (): Promise<void> => {
      if (settled || asking) return;
      if (Date.now() > context.deadlineAt) {
        settled = true;
        cleanup();
        await client.kill(target).catch(() => {});
        reporter.fail({ error: `Herdr run ${target} exceeded deadline`, retryable: false });
        return;
      }

      const terminal = await client.get(target);
      const report = locator.reportPath ? readHerdrReport(locator.reportPath) : null;

      if (terminal?.status === "done" && doneObservedAt === null) {
        doneObservedAt = Date.now();
      } else if (terminal?.status !== "done") {
        doneObservedAt = null;
      }

      if (terminal?.status === "working") {
        reporter.progress({ currentTool: `herdr:${locator.template}`, text: `Running in ${target}` });
      }

      const idleGraceElapsed = doneObservedAt !== null && Date.now() - doneObservedAt >= idleGraceMs;
      let screenTail = "";
      if (
        terminal?.state !== "live" ||
        terminal.status === "blocked" ||
        terminal.status === "error" ||
        idleGraceElapsed
      ) {
        screenTail = await client.read(target, 100).catch(() => "");
      }

      const decision = evaluateSettlement({
        terminal,
        report,
        screenTail,
        idleGraceElapsed,
      });

      if (decision.kind === "continue") return;

      if (decision.kind === "question") {
        asking = true;
        try {
          const answer = await reporter.question({
            method: "input",
            title: decision.title,
            message: decision.message,
            placeholder: "Type guidance to send to the terminal, or leave empty to keep waiting",
          });
          const replyText = extractQuestionText(answer);
          if (replyText) {
            await client.send(target, replyText);
          }
        } finally {
          asking = false;
        }
        return;
      }

      settled = true;
      cleanup();

      if (decision.kind === "fail") {
        reporter.fail({ error: decision.error, retryable: decision.retryable });
        return;
      }

      if (locator.readOnly && decision.status === "completed") {
        const cleanCheck = await verifyReadOnlyUnchanged(locator.cwd, baselinePorcelain);
        if (!cleanCheck.ok) {
          reporter.finish({
            status: "failed",
            output: `Read-only writePolicy violation in ${locator.cwd}. Modified files:\n${cleanCheck.diff}`,
          });
          return;
        }
      }

      reporter.transcript({
        type: "message_end",
        message: { role: "assistant", content: decision.output },
      });
      reporter.finish({
        status: decision.status,
        output: decision.output,
        structured: decision.structured,
      });
    };

    return await new Promise<void>((resolve) => {
      const wrapCheck = () => {
        void checkOnce()
          .catch((err) => {
            if (!settled) {
              settled = true;
              cleanup();
              reporter.fail({ error: String(err), retryable: true });
            }
          })
          .finally(() => {
            if (settled) resolve();
          });
      };

      unsub = client.subscribeEvents({
        terminal: target,
        signal: controller.signal,
        onEvent: () => wrapCheck(),
      });

      timer = setInterval(wrapCheck, pollFallbackMs);
      wrapCheck();
    });
  }

  return {
    kind: "hosted",
    id: template.runnerId,
    label: `Herdr template: ${template.name}`,
    capabilities: CAPABILITIES,
    residentModule,

    prepare(context: FabricHostedRunContext): HerdrLocator {
      refuseMissionWorktree(context.cwd);
      const readOnly = Boolean(template.readOnly || context.writePolicy?.readOnly);
      const reportPath = path.join(context.runDirectory, "herdr-report.json");
      return {
        version: 1,
        runId: context.id,
        terminalName: sanitizeTerminalName(context.id, template.name),
        template: template.name,
        cwd: context.cwd,
        machine: defaultMachine,
        reportPath,
        readOnly,
        baselinePorcelain: null,
        createdAt: Date.now(),
      };
    },

    async start(
      rawLocator: unknown,
      context: FabricHostedRunContext,
      reporter: FabricHostedReporter,
    ): Promise<void> {
      const locator = asLocator(rawLocator);
      fs.mkdirSync(path.dirname(locator.reportPath), { recursive: true });
      const baselinePorcelain = locator.readOnly ? await captureGitPorcelain(locator.cwd) : null;

      // Idempotency guard: if a terminal for this Fabric run id already exists, attach instead of spawning twice.
      const existing = await client.ls({
        all: true,
        labels: { "fabric.run": context.idempotencyKey },
      });
      if (existing[0]) {
        locator.address = existing[0].address;
        await watchUntilSettled(locator, context, reporter, baselinePorcelain);
        return;
      }

      const fullPrompt = buildHerdrTaskPrompt(context.task, locator.reportPath, {
        readOnly: locator.readOnly,
      });

      const runResult = await client.run({
        argv: [locator.template, fullPrompt],
        name: locator.terminalName,
        cwd: locator.cwd,
        machine: locator.machine,
        background: true,
        keep: true,
        outliveParent: true,
        noParent: true,
        noNotify: true,
        labels: {
          "fabric.runner": "herdr",
          "fabric.run": context.idempotencyKey,
          "captain.template": locator.template,
          "captain.name": context.name.slice(0, 48),
        },
      });
      locator.address = runResult.address;

      if (runResult.firstMessageSent === false) {
        const screen = await client.read(runResult.address, 60).catch(() => "");
        const answer = await reporter.question({
          method: "input",
          title: `Herdr ${locator.template} did not accept initial prompt`,
          message: `Reason: ${runResult.firstMessageReason ?? "not ready"}.\nScreen:\n${screen.slice(-800)}`,
          placeholder: "Reply with input/keys to unblock, or cancel",
        });
        const replyText = extractQuestionText(answer);
        if (replyText) {
          await client.send(runResult.address, replyText);
        }
      }

      reporter.progress({
        currentTool: `herdr:${locator.template}`,
        text: `Launched ${runResult.address} (${locator.template})`,
      });

      await watchUntilSettled(locator, context, reporter, baselinePorcelain);
    },

    async attach(
      rawLocator: unknown,
      context: FabricHostedRunContext,
      reporter: FabricHostedReporter,
    ): Promise<void> {
      const locator = asLocator(rawLocator);
      const baselinePorcelain = locator.baselinePorcelain;
      await watchUntilSettled(locator, context, reporter, baselinePorcelain);
    },

    async liveness(rawLocator: unknown): Promise<FabricHostedLiveness> {
      const locator = asLocator(rawLocator);
      const info = await client.get(targetAddress(locator));
      if (!info) return "unknown";
      if (info.state !== "live") return "settled";
      if (info.status === "working" || info.status === "blocked") return "running";
      if (info.status === "idle" || info.status === "done") return "sleeping";
      if (info.status === "error") return "interrupted";
      return "running";
    },

    async steer(rawLocator: unknown, message: string): Promise<void> {
      const locator = asLocator(rawLocator);
      const target = targetAddress(locator);
      await client.interrupt(target).catch(() => {});
      await client.send(target, message);
    },

    async followUp(rawLocator: unknown, message: string): Promise<void> {
      const locator = asLocator(rawLocator);
      await client.send(targetAddress(locator), message, { ifStatus: "idle" });
    },

    async stop(rawLocator: unknown, _reason: FabricRunStopReason): Promise<{ confirmed: boolean }> {
      const locator = asLocator(rawLocator);
      const cleanup = activeWatchers.get(locator.runId);
      cleanup?.();
      const target = targetAddress(locator);
      await client.kill(target);
      await client.rm(target);
      const after = await client.get(target);
      return { confirmed: after === null || after.state !== "live" };
    },
  };
}
