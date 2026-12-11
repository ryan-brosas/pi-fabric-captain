import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HerdrTemplate } from "./types.js";

const READ_ONLY_NAME_PATTERN =
  /(?:^|[-_])(review|reviewer|audit|auditor|law-guard|guard|inspector)(?:$|[-_])/i;
const READ_ONLY_BODY_PATTERN = /\bSTRICT\s+READ-ONLY\b|--mode\s+plan\b/i;

export function resolveHerdrTemplatesDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_CONFIG_HOME) {
    return path.join(env.XDG_CONFIG_HOME, "herdr-core", "templates");
  }
  if (process.platform === "win32" && env.APPDATA) {
    return path.join(env.APPDATA, "herdr-core", "templates");
  }
  return path.join(env.HOME ?? os.homedir(), ".config", "herdr-core", "templates");
}

export function sanitizeTemplateRunnerId(templateName: string): string {
  const cleaned = templateName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .replace(/[._-]{2,}/g, "-");
  const suffix = cleaned.length > 0 ? cleaned : "default";
  return `herdr.${suffix}`.slice(0, 64);
}

/**
 * Parses a herdr-core agent template markdown file strictly per herdr-core/docs/templates.md:
 * - Filename without `.md` is the template name (header `name` is ignored).
 * - Plain `key: value` lines between `---` fences (not full YAML; no quoting).
 */
export function parseHerdrTemplateMarkdown(filePath: string, rawContent: string): HerdrTemplate | null {
  const filename = path.basename(filePath);
  if (!filename.endsWith(".md")) return null;
  const name = filename.slice(0, -3).trim();
  if (!name) return null;

  const lines = rawContent.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") return null;

  let endFence = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === "---") {
      endFence = i;
      break;
    }
  }
  if (endFence === -1) return null;

  const fields = new Map<string, string>();
  for (let i = 1; i < endFence; i += 1) {
    const line = lines[i] ?? "";
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = line.slice(colonIdx + 1).trim();
    if (key && key !== "name") {
      fields.set(key, val);
    }
  }

  const command = fields.get("command") ?? "";
  if (!command) return null;

  const body = lines
    .slice(endFence + 1)
    .join("\n")
    .trim();
  const description = fields.get("description") ?? `Herdr template ${name}`;
  const readyRaw = fields.get("ready");
  const ready = readyRaw === "quiet" ? "quiet" : "status";
  const pasteGapRaw = fields.get("paste_gap_ms");
  const pasteGapMs =
    pasteGapRaw !== undefined && /^\d+$/.test(pasteGapRaw) ? Number.parseInt(pasteGapRaw, 10) : undefined;

  const readOnly =
    READ_ONLY_NAME_PATTERN.test(name) ||
    READ_ONLY_BODY_PATTERN.test(command) ||
    READ_ONLY_BODY_PATTERN.test(body);

  return {
    name,
    runnerId: sanitizeTemplateRunnerId(name),
    filePath,
    command,
    description,
    ready,
    submit: fields.get("submit"),
    stop: fields.get("stop"),
    pasteGapMs,
    body,
    readOnly,
  };
}

export function discoverHerdrTemplates(templatesDir = resolveHerdrTemplatesDir()): HerdrTemplate[] {
  if (!fs.existsSync(templatesDir)) return [];
  const entries = fs.readdirSync(templatesDir, { withFileTypes: true });
  const results: HerdrTemplate[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const fullPath = path.join(templatesDir, entry.name);
    try {
      const content = fs.readFileSync(fullPath, "utf8");
      const parsed = parseHerdrTemplateMarkdown(fullPath, content);
      if (parsed) results.push(parsed);
    } catch {
      // Skip unreadable template files rather than failing runner discovery
    }
  }
  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

export function installStarterTemplates(
  starterDir: string,
  targetDir = resolveHerdrTemplatesDir(),
): { installed: string[]; skipped: string[] } {
  fs.mkdirSync(targetDir, { recursive: true });
  const installed: string[] = [];
  const skipped: string[] = [];

  if (!fs.existsSync(starterDir)) return { installed, skipped };
  for (const entry of fs.readdirSync(starterDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const dest = path.join(targetDir, entry.name);
    if (fs.existsSync(dest)) {
      skipped.push(entry.name);
      continue;
    }
    fs.copyFileSync(path.join(starterDir, entry.name), dest);
    installed.push(entry.name);
  }
  return { installed, skipped };
}
