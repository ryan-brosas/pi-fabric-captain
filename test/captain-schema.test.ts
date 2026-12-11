import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CaptainStore } from "../src/captain/store.js";
import { SCHEMA_VERSION } from "../src/captain/store-schema.js";

/**
 * The schema each `SCHEMA_VERSION` creates. Nothing migrates while v0.2 is a pre-release, so an older
 * database must be refused, not opened with tables missing. Add a row whenever the schema changes.
 */
const SCHEMA_HASHES: Record<number, string> = {
  3: "f711c7ad5ee72ec883da77aec59e4d263177904b2482fb8ab5bf6bee3c27fb64",
  4: "c816f6f8a2767afac8c0c8f531c53f5cc8b7a02ff08c877a7a85b703aed586d6",
  5: "6e712ddf97a3b74a78add601b059000c516bc87690498951e0b73e37b7eec011",
  6: "ce5479e15e993e81b260ba49f13894313b15b7deb42b3a9e61ef69246e94d1f3",
  7: "ecb36fccfed221a64bd48e729363e7d81aa87e50ae487a3715e0e949f4933525",
};

function withTemp<T>(fn: (repo: string) => T): T {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "captain-schema-"));
  try {
    return fn(repo);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

/** sha256 of every `sqlite_master` statement of a fresh database, whitespace normalized and sorted. */
function freshSchemaHash(): string {
  return withTemp((repo) => {
    const store = new CaptainStore(repo);
    const dbPath = store.dbPath;
    store.close();
    const db = new DatabaseSync(dbPath);
    try {
      const rows = db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL").all() as {
        sql: string;
      }[];
      const sql = rows.map((r) => r.sql.replace(/\s+/g, " ").trim()).sort();
      return createHash("sha256").update(sql.join("\n")).digest("hex");
    } finally {
      db.close();
    }
  });
}

describe("Captain schema version guard", () => {
  test("schema guard: the fresh schema matches the hash recorded for SCHEMA_VERSION", () => {
    const hash = freshSchemaHash();
    const known = SCHEMA_HASHES[SCHEMA_VERSION];
    if (known !== hash) {
      throw new Error(
        `The database schema changed without a SCHEMA_VERSION bump (now ${SCHEMA_VERSION}, schema hash ${hash}, ` +
          `recorded ${known ?? "none"}). Bump SCHEMA_VERSION in src/captain/store-schema.ts and add a row ` +
          `{ ${SCHEMA_VERSION + (known === undefined ? 0 : 1)}: "${hash}" } to SCHEMA_HASHES in this test.`,
      );
    }
    const versions = Object.entries(SCHEMA_HASHES).filter(([, h]) => h === hash);
    expect(versions.map(([v]) => Number(v))).toEqual([SCHEMA_VERSION]);
  });

  test("schema guard: a version 2 database (main, v0.2.0-next.1) is refused with move-aside, not a missing-table crash", () => {
    withTemp((repo) => {
      const store = new CaptainStore(repo);
      const dbPath = store.dbPath;
      store.close();
      const v2 = new DatabaseSync(dbPath);
      v2.exec("DROP TABLE worker_meter; DROP TABLE mission_pauses; PRAGMA user_version = 2");
      v2.close();
      expect(() => new CaptainStore(repo)).toThrow(
        `${dbPath} has schema version 2, not ${SCHEMA_VERSION}. Captain v0.2 can't open it, and nothing migrates. Move it aside to start fresh.`,
      );
    });
  });

  test("schema guard: a version 4 database (4.3a, no rebases table) is refused with move-aside, not a missing-table crash", () => {
    withTemp((repo) => {
      const store = new CaptainStore(repo);
      const dbPath = store.dbPath;
      store.close();
      const v4 = new DatabaseSync(dbPath);
      v4.exec("DROP TABLE rebases; PRAGMA user_version = 4");
      v4.close();
      expect(() => new CaptainStore(repo)).toThrow(
        `${dbPath} has schema version 4, not ${SCHEMA_VERSION}. Captain v0.2 can't open it, and nothing migrates. Move it aside to start fresh.`,
      );
    });
  });

  test("schema guard: a version 5 database (4.3a to 4.5a, no judge_runs table) is refused with move-aside, not a missing-table crash", () => {
    withTemp((repo) => {
      const store = new CaptainStore(repo);
      const dbPath = store.dbPath;
      store.close();
      const v5 = new DatabaseSync(dbPath);
      v5.exec("DROP TABLE judge_runs; PRAGMA user_version = 5");
      v5.close();
      expect(() => new CaptainStore(repo)).toThrow(
        `${dbPath} has schema version 5, not ${SCHEMA_VERSION}. Captain v0.2 can't open it, and nothing migrates. Move it aside to start fresh.`,
      );
    });
  });
});
