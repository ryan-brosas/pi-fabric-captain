import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { formatSpend } from "../captain/caps.js";
import {
  controlRoot,
  pauseFromPi,
  piActor,
  resumeCheckFor,
  resumeChecksFor,
  resumeFromPi,
  wakeFor,
} from "../captain/provider-control.js";
import { startFromPi } from "../captain/service/pi-start.js";
import type { StartDeps } from "../captain/service/start.js";
import type { Wake } from "../captain/service/wake.js";
import { CaptainStore } from "../captain/store.js";
import { CliHerdrClient } from "../herdr/hc-client.js";
import {
  discoverHerdrTemplates,
  installStarterTemplates,
  resolveHerdrTemplatesDir,
} from "../herdr/templates.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const STARTER_TEMPLATES_DIR = path.resolve(MODULE_DIR, "../../templates");

export { formatSpend } from "../captain/caps.js";

/** Long enough for Pi's TUI to draw a notice (it throttles frames to 16 ms) before a blocking step. */
const TUI_FRAME_MS = 50;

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
        `[${m.status}] ${m.slug} — ${m.goal} (${formatSpend(m)}, open cards ${openDecisions.length})`,
      );
      for (const s of slices) {
        const seat = s.terminalAddress ? `${s.seatRunner} @ ${s.terminalAddress}` : s.seatRunner;
        lines.push(`  - ${s.id} [${s.status}] ${s.title} (${seat})`);
      }
      for (const d of openDecisions) {
        lines.push(`  ! card ${d.id} [${d.kind}]: ${d.title} — ${d.summary}`);
        lines.push(`    options: ${d.options.map((o) => o.id).join(", ")}`);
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
  wake: Wake = wakeFor(startOverrides),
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
  // The same caller guard as captain.pause and captain.resume: no mission folder, only this session's repo.
  let root: string;
  try {
    root = controlRoot(ctx.cwd, undefined);
  } catch (e) {
    ctx.ui.notify(e instanceof Error ? e.message : String(e), "error");
    return true;
  }
  if (!fs.existsSync(path.join(root, ".pi", "captains", "captain.sqlite"))) {
    ctx.ui.notify(`No Captain store in ${root}`, "error");
    return true;
  }
  const store = new CaptainStore(root);
  try {
    const reason = tokens.slice(2).join(" ") || "no reason given";
    const by = piActor(ctx);
    if (sub === "pause") ctx.ui.notify(pauseFromPi(store, slug, by, reason).message, "info");
    else {
      // N4: resume's probes run synchronously (up to 60 s per tool), so say so and let the TUI draw it first.
      if (resumeChecksFor(store, slug, startOverrides)) {
        ctx.ui.notify(`checking tools for ${slug} ...`, "info");
        await new Promise((r) => setTimeout(r, TUI_FRAME_MS));
      }
      const check = resumeCheckFor(startOverrides);
      const r = resumeFromPi(store, slug, by, reason, wake, Date.now(), check);
      ctx.ui.notify(r.message, r.refusals.length > 0 ? "error" : "info");
    }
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
  wake?: Wake,
): void {
  pi.registerCommand("captain", {
    description:
      "Inspect Captain missions, start, pause or resume one (/captain start|pause|resume <slug>), list/init herdr-core templates, or keep/park live Herdr crew terminals.",
    handler: async (rawArgs: string, ctx: ExtensionCommandContext) => {
      const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
      const sub = tokens[0] ?? "status";
      if (await control(sub, tokens, ctx, startOverrides, wake)) return;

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
