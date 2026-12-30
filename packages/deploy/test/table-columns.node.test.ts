import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { MockCloudflareControlPlane } from "../src/target.ts";
import { runOnTables, tablesOf } from "../src/table-columns.ts";
import type { TableColumns } from "../src/table-columns.ts";

// Story 14.44: what Studio reads out of SQL has to be what SQLite makes of it. Each statement runs in both.
const NOTES = `-- a comment; with a semicolon
CREATE TABLE IF NOT EXISTS "ent_notes" (
  "id" TEXT PRIMARY KEY, "workspace_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('a, b', 'c)')),
  "note" TEXT CHECK ("note" IS NOT NULL OR 1), -- not required
  "created_at" TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS "ent_notes_idx" ON "ent_notes"("workspace_id");`;

const STATEMENTS = [
  NOTES,
  NOTES,
  'ALTER TABLE "ent_notes" ADD COLUMN "order" TEXT;',
  'ALTER TABLE "ent_notes" ADD COLUMN "order" TEXT;',
  "ALTER TABLE ent_notes ADD COLUMN group TEXT;",
  "ALTER TABLE notes ADD COLUMN body TEXT;",
  "ALTER TABLE Ent_Notes ADD Body TEXT;",
  "ALTER TABLE ent_notes ADD COLUMN must TEXT NOT NULL;",
  "ALTER TABLE ent_notes ADD COLUMN must TEXT NOT NULL DEFAULT 'x';",
  "ALTER TABLE ent_notes ALTER COLUMN body TYPE INTEGER;",
  "ALTER TABLE ent_notes RENAME COLUMN body TO text2;",
  "ALTER TABLE ent_notes DROP COLUMN body;",
  "ALTER TABLE ent_notes DROP COLUMN text2;",
  "CREATE TABLE ent_new (id TEXT, [from] TEXT NOT NULL, UNIQUE (id)); DROP TABLE ent_notes; ALTER TABLE ent_new RENAME TO ent_notes;",
  "DROP TABLE ent_new;",
  "DROP TABLE IF EXISTS ent_new;",
  "CREATE TABLE ent_dash (id TEXT, a TEXT DEFAULT '--', b TEXT DEFAULT '/*', c TEXT NOT NULL DEFAULT '*/');",
  "ALTER TABLE main.ent_dash ADD COLUMN d TEXT;",
  "DROP TABLE ent_notes;",
];

describe("what SQL does to tables", () => {
  test("each statement leaves the same columns as in SQLite, and fails when SQLite fails", () => {
    const db = new DatabaseSync(":memory:");
    const tables: TableColumns = new Map();
    for (const sql of STATEMENTS) {
      let real: string | null = null;
      try {
        db.exec(sql);
      } catch (error) {
        real = (error as Error).message;
      }
      const ours = runOnTables(tables, sql);
      expect(ours === null, `${sql}: SQLite says ${real}, we say ${ours}`).toBe(real === null);
      const inSqlite = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string; sql: string }>;
      const columns = (t: TableColumns) =>
        Object.fromEntries(
          [...t].sort().map(([name, c]) => [name, Object.fromEntries([...c].map(([n, { mustBeGiven }]) => [n, { mustBeGiven }] as const).sort())]),
        );
      const actual = Object.fromEntries(
        inSqlite.map(({ name }) => {
          const info = db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string; notnull: number; dflt_value: unknown }>;
          return [
            name.toLowerCase(),
            Object.fromEntries(info.map((c) => [c.name.toLowerCase(), { mustBeGiven: c.notnull === 1 && c.dflt_value === null }] as const).sort()),
          ];
        }),
      );
      expect(columns(tables), sql).toEqual(actual);
      // and the same again from the CREATE statement SQLite keeps, which it rewrites with each change
      expect(columns(tablesOf(Object.fromEntries(inSqlite.map((t) => [t.name, t.sql])))), sql).toEqual(actual);
    }
  });

  test("a table made without a list of columns is there, with columns nobody knows", () => {
    const tables: TableColumns = new Map();
    expect(runOnTables(tables, "CREATE TABLE a AS SELECT 1 AS x; ALTER TABLE a RENAME TO b; ALTER TABLE b DROP COLUMN x;")).toBeNull();
    expect([...tables]).toEqual([["b", new Map()]]);
  });

  test("the fake control plane refuses SQL a real database refuses, and doesn't record it as applied", async () => {
    const fake = new MockCloudflareControlPlane();
    fake.registerToken({ token: "t", accountId: "acc", accountName: "Acc" });
    const db = await fake.ensureDatabase("acc", "t", "px-app");
    const run = (name: string, sql: string) => fake.applyDatabaseMigration("acc", "t", db.uuid, { name, sql, sha256: name });
    await run("0001_entity__notes.sql", NOTES);
    await expect(run("9004_add_column__notes_body.sql", "ALTER TABLE notes ADD COLUMN body TEXT;")).rejects.toThrow("no such table: notes");
    // A virtual table lists no columns, which doesn't end the check.
    await run("0002_search.sql", "CREATE VIRTUAL TABLE search_fts USING fts5(body);");
    await expect(run("9004_add_column__notes_body.sql", "ALTER TABLE notes ADD COLUMN body TEXT;")).rejects.toThrow("no such table: notes");
    await run("9004_add_column__notes_body.sql", 'ALTER TABLE "ent_notes" ADD COLUMN "body" TEXT;');
    expect((await fake.getDatabase("acc", "t", "px-app"))!.appliedMigrations.map((m) => m.name)).toEqual([
      "0001_entity__notes.sql",
      "0002_search.sql",
      "9004_add_column__notes_body.sql",
    ]);
  });
});
