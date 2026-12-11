import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  discoverHerdrTemplates,
  installStarterTemplates,
  parseHerdrTemplateMarkdown,
  resolveHerdrTemplatesDir,
  sanitizeTemplateRunnerId,
} from "../src/herdr/templates.js";

describe("herdr-core template parser and discovery", () => {
  test("parses plain key:value header, ignores frontmatter name, and detects read-only reviewers", () => {
    const raw = [
      "---",
      "name: ignored-name",
      "description: Read-only code review",
      "command: exec agy --mode plan --dangerously-skip-permissions",
      "ready: quiet",
      "paste_gap_ms: 120",
      "---",
      "STRICT READ-ONLY: do not edit files.",
    ].join("\n");

    const parsed = parseHerdrTemplateMarkdown("/tmp/agy-reviewer.md", raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.name).toBe("agy-reviewer");
    expect(parsed?.runnerId).toBe("herdr.agy-reviewer");
    expect(parsed?.ready).toBe("quiet");
    expect(parsed?.pasteGapMs).toBe(120);
    expect(parsed?.readOnly).toBe(true);
  });

  test("discovers starter templates and never overwrites customized user templates on install", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "captain-tpl-"));
    try {
      const starterDir = path.resolve(import.meta.dir, "../templates");
      const customPath = path.join(dir, "builder.md");
      fs.writeFileSync(
        customPath,
        "---\ndescription: Custom builder\ncommand: pi --model custom\n---\nKeep me.",
        "utf8",
      );

      const installed = installStarterTemplates(starterDir, dir);
      expect(installed.skipped).toContain("builder.md");
      expect(installed.installed).toContain("agy.md");
      expect(installed.installed).toContain("bend-prover.md");
      expect(installed.installed).toContain("law-guard.md");
      expect(installed.installed).toContain("security-reviewer.md");
      expect(installed.installed.length + installed.skipped.length).toBe(7);

      const discovered = discoverHerdrTemplates(dir);
      const builder = discovered.find((t) => t.name === "builder");
      expect(builder?.command).toBe("pi --model custom");
      expect(builder?.readOnly).toBe(false);
      expect(discovered.find((t) => t.name === "law-guard")?.readOnly).toBe(true);
      expect(discovered.find((t) => t.name === "security-reviewer")).toMatchObject({
        runnerId: "herdr.security-reviewer",
        command: "pi --thinking medium",
        readOnly: true,
      });
      expect(sanitizeTemplateRunnerId("My Custom_Role!")).toBe("herdr.my-custom_role");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolves user ~/.config/herdr-core/templates cleanly when present", () => {
    const dir = resolveHerdrTemplatesDir();
    if (fs.existsSync(dir)) {
      const found = discoverHerdrTemplates(dir);
      expect(found.length).toBeGreaterThan(0);
      for (const tpl of found) {
        expect(tpl.runnerId).toMatch(/^herdr\.[a-z0-9._-]+$/);
      }
    }
  });
});
