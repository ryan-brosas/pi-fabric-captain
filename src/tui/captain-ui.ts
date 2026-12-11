import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { pauseFromPi, piActor, resumeFromPi } from "../captain/provider-control.js";
import { startFromPi } from "../captain/service/pi-start.js";
import type { StartDeps } from "../captain/service/start.js";
import { CaptainStore } from "../captain/store.js";
import type { MissionRecord } from "../captain/types.js";
import { CliHerdrClient } from "../herdr/hc-client.js";
import {
  discoverHerdrTemplates,
  installStarterTemplates,
  resolveHerdrTemplatesDir,
} from "../herdr/templates.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const STARTER_TEMPLATES_DIR = path.resolve(MODULE_DIR, "../../templates");

/** Spend against caps, for example `tokens 1200/50000, minutes 3/120, dollars 0.00/off`. */
export function formatSpend({ caps, spend }: MissionRecord): string {
  const cap = (n: number | null, show: (v: number) => string = String) => (n === null ? "off" : show(n));
  const dollars = (cents: number) => (cents / 100).toFixed(2);
  return [
    `tokens ${spend.tokens}/${cap(caps.tokens)}`,
    `minutes ${Math.floor(spend.workerSeconds / 60)}/${cap(caps.minutes)}`,
    `dollars ${dollars(spend.dollarCents)}/${cap(caps.dollarCents, dollars)}`,
  ].join(", ");
}

function formatMissionSummary(repoRoot: string, slug?: string): string {
  const dbPath = path.join(repoRoot, ".pi", "captains", "captain.sqlite");
  if (!fs.existsSync(dbPath)) {
    return "No Captain missions in this repo yet. Run captain.init inside fabric_exec to start one.";
  }

  const store = new CaptainStore(repoRoot);
  try {
    const missions = slug ? [store.getMission(slug)].filter((m) => m !== null) : store.listMissions();
    if (missions.length === 0) {
      return slug ? `Mission not found: ${slug}` : "No Captain missions recorded.";
    }

    const lines: string[] = [];
    for (const m of missions) {
      const slices = store.listSlices(m.slug);
      const openDecisions = store.listDecisions(m.slug).filter((d) => d.status === "open");
      lines.push(
        `[${m.status}] ${m.slug} — ${m.goal} (${formatSpend(m)}, open decisions ${openDecisions.length})`,
      );
      for (const s of slices) {
        const seat = s.terminalAddress ? `${s.seatRunner} @ ${s.terminalAddress}` : s.seatRunner;
        lines.push(`  - ${s.id} [${s.status}] ${s.title} (${seat})`);
      }
      for (const d of openDecisions) {
        lines.push(`  ! decision ${d.id}: ${d.title} — ${d.summary}`);
      }
    }
    return lines.join("\n");
  } finally {
    store.close();
  }
}

/** `/captain start|pause|resume <slug>`; false when `sub` is none of them or the slug is missing. */
async function control(
  sub: string,
  tokens: string[],
  ctx: ExtensionCommandContext,
  startOverrides?: Partial<StartDeps>,
): Promise<boolean> {
  const slug = tokens[1];
  if (!slug || !["start", "pause", "resume"].includes(sub)) return false;
  if (sub === "start") {
    const r = await startFromPi({
      repo: ctx.cwd,
      slug,
      yes: tokens.slice(2).includes("--yes"),
      yesName: "--yes",
      confirm: ctx.hasUI ? (title, message) => ctx.ui.confirm(title, message) : undefined,
      overrides: startOverrides,
    });
    ctx.ui.notify(r.started ? r.message : [r.message, ...r.output].join("\n"), r.started ? "info" : "error");
    return true;
  }
  if (!fs.existsSync(path.join(ctx.cwd, ".pi", "captains", "captain.sqlite"))) {
    ctx.ui.notify(`No Captain store in ${ctx.cwd}`, "error");
    return true;
  }
  const store = new CaptainStore(ctx.cwd);
  try {
    const reason = tokens.slice(2).join(" ") || "no reason given";
    const by = piActor(ctx);
    const r = sub === "pause" ? pauseFromPi(store, slug, by, reason) : resumeFromPi(store, slug, by, reason);
    ctx.ui.notify(r.message, "info");
  } catch (e) {
    ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
  } finally {
    store.close();
  }
  return true;
}

export function registerCaptainUi(
  pi: ExtensionAPI,
  herdrClient = new CliHerdrClient(),
  startOverrides?: Partial<StartDeps>,
): void {
  pi.registerCommand("captain", {
    description:
      "Inspect Captain missions, start, pause or resume one (/captain start|pause|resume <slug>), list/init herdr-core templates, or keep/park live Herdr crew terminals.",
    handler: async (rawArgs: string, ctx: ExtensionCommandContext) => {
      const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
      const sub = tokens[0] ?? "status";
      if (await control(sub, tokens, ctx, startOverrides)) return;

      if (sub === "templates") {
        const dir = resolveHerdrTemplatesDir();
        if (tokens[1] === "init") {
          const res = installStarterTemplates(STARTER_TEMPLATES_DIR, dir);
          ctx.ui.notify(
            `Templates dir: ${dir}\nInstalled: ${res.installed.join(", ") || "none"}\nKept existing: ${res.skipped.join(", ") || "none"}`,
            "info",
          );
          return;
        }
        const templates = discoverHerdrTemplates(dir);
        if (templates.length === 0) {
          ctx.ui.notify(
            `No herdr-core templates found in ${dir}. Run '/captain templates init' to install starter templates.`,
            "info",
          );
          return;
        }
        const lines = templates.map(
          (t) => `- ${t.runnerId} (${t.readOnly ? "read-only" : "rw"}) — ${t.description}`,
        );
        ctx.ui.notify(`Discovered herdr-core templates (${dir}):\n${lines.join("\n")}`, "info");
        return;
      }

      if (sub === "keep" && tokens[1]) {
        const place = tokens[2] ?? "right";
        await herdrClient.appCommand?.("terminal.keep", { terminal: tokens[1], place });
        ctx.ui.notify(`Kept Herdr terminal ${tokens[1]} in ${place}.`, "info");
        return;
      }

      if (sub === "park" && tokens[1]) {
        await herdrClient.appCommand?.("terminal.park", { terminal: tokens[1] });
        ctx.ui.notify(`Parked Herdr terminal ${tokens[1]} to background.`, "info");
        return;
      }

      if (sub === "peek" && tokens[1]) {
        await herdrClient.appCommand?.("terminal.peek", { terminal: tokens[1] });
        ctx.ui.notify(`Peeking Herdr terminal ${tokens[1]}.`, "info");
        return;
      }

      const slug = sub === "status" ? tokens[1] : sub;
      const summary = formatMissionSummary(ctx.cwd, slug);
      ctx.ui.notify(summary, "info");
    },
  });
}
