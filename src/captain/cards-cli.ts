import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AnswerValues, answerCard } from "./cards.js";
import { refuseMissionFolder } from "./control-guard.js";
import type { Wake } from "./service/wake.js";
import { CaptainStore } from "./store.js";
import type { DecisionCard } from "./types.js";

export const CARDS_USAGE = [
  "       pi-fabric-captain cards list <repo> [<slug>] [--json]",
  "       pi-fabric-captain cards answer <repo> <slug> <card-id> --option <id> [--tokens N] [--minutes N] [--dollars N] [--answered-by <name>] [--json]",
].join("\n");

export interface CardsIo {
  out: (line: string) => void;
  err: (line: string) => void;
  wake: Wake;
  /** The caller's cwd for the mission-folder guard; default `process.cwd()`. */
  cwd?: string;
}

const VALUE_FLAGS = { "--tokens": "tokens", "--minutes": "minutes", "--dollars": "dollars" } as const;

/** Splits `args` into positionals and `--flag value` pairs (`--json` takes none). Null on a bad flag. */
function parse(args: readonly string[], valued: readonly string[]) {
  const pos: string[] = [];
  const flags = new Map<string, string>();
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] as string;
    if (a === "--json") json = true;
    else if (valued.includes(a)) {
      const v = args[i + 1];
      if (v === undefined || flags.has(a)) return null;
      flags.set(a, v);
      i += 1;
    } else if (a.startsWith("--")) return null;
    else pos.push(a);
  }
  return { pos, flags, json };
}

function openStore(repo: string, io: CardsIo): CaptainStore | null {
  const root = path.resolve(repo);
  if (!fs.existsSync(path.join(root, ".pi", "captains", "captain.sqlite"))) {
    io.err(`No Captain store in ${root}`);
    return null;
  }
  return new CaptainStore(root);
}

function cardLines(c: DecisionCard): string[] {
  const where = c.sliceId ? ` slice ${c.sliceId}` : "";
  const lines = [`${c.missionSlug} ${c.id} [${c.kind}, ${c.status}]${where}: ${c.title}`, `  ${c.summary}`];
  if (c.status === "open")
    lines.push(`  options: ${c.options.map((o) => `${o.id} (${o.label})`).join("; ")}`);
  if (c.answer)
    lines.push(
      `  answered ${c.answer.option} by ${c.answer.answeredBy} via ${c.answer.via}${c.result ? `: ${c.result}` : ""}`,
    );
  return lines;
}

/** `cards list|answer ...`: 0 on success, 1 when refused, 2 on a usage error. */
export function cardsCommand(args: readonly string[], io: CardsIo): number {
  const [sub, ...rest] = args;
  if (sub === "list") {
    const a = parse(rest, []);
    const [repo, slug, extra] = a?.pos ?? [];
    if (!a || !repo || extra !== undefined) return usage(io);
    const store = openStore(repo, io);
    if (!store) return 1;
    try {
      const slugs = slug ? [slug] : store.listMissions().map((m) => m.slug);
      if (slug && !store.getMission(slug)) {
        io.err(`No mission ${slug} in ${store.repoRoot}`);
        return 1;
      }
      const cards = slugs.flatMap((s) => store.listDecisions(s));
      if (a.json) io.out(JSON.stringify(cards, null, 2));
      else if (cards.length === 0) io.out("no cards");
      else for (const c of cards) for (const l of cardLines(c)) io.out(l);
      return 0;
    } finally {
      store.close();
    }
  }
  if (sub === "answer") {
    const a = parse(rest, ["--option", "--answered-by", ...Object.keys(VALUE_FLAGS)]);
    const [repo, slug, cardId, extra] = a?.pos ?? [];
    const option = a?.flags.get("--option");
    if (!a || !repo || !slug || !cardId || extra !== undefined || !option) return usage(io);
    const values: AnswerValues = {};
    for (const [flag, name] of Object.entries(VALUE_FLAGS)) {
      const raw = a.flags.get(flag);
      if (raw === undefined) continue;
      const n = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(n)) {
        io.err(`${flag} must be a number, got ${raw}`);
        return 2;
      }
      values[name] = n;
    }
    try {
      refuseMissionFolder(io.cwd ?? process.cwd());
    } catch (err) {
      io.err(`answer refused: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    const store = openStore(repo, io);
    if (!store) return 1;
    try {
      const answeredBy = a.flags.get("--answered-by") ?? `${os.userInfo().username} (cli)`;
      const r = answerCard(store, { slug, cardId, option, values, answeredBy, via: "cli" }, io.wake);
      if (a.json) io.out(JSON.stringify(r, null, 2));
      else if (r.ok) io.out(r.message);
      else io.err(`answer refused: ${r.reason}`);
      return r.ok ? 0 : 1;
    } finally {
      store.close();
    }
  }
  return usage(io);
}

function usage(io: CardsIo): number {
  io.err(`usage:\n${CARDS_USAGE}`);
  return 2;
}
