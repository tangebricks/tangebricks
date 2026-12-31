// Story 14.51: the rules read from a column, the wider rule of two, and the SQL that brings it, held against SQLite.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, test } from "vitest";
import { columnDefinitions, splitStatements } from "@tangebricks/sdk";
import type { EntityField } from "@tangebricks/sdk";
import { columnRule, finishSql, onlyWidens, stricter, widenSql, widerRule } from "../src/field-rules.ts";
import { lintMigration } from "../src/migration-lint.ts";
import { reviewRollbackSchema } from "../src/rollback-review.ts";
import { LIST_TABLES_SQL } from "../src/d1-deploy-sql.ts";
import { runOnTables, tablesOf } from "../src/table-columns.ts";

const base = { name: "f", required: false } as const;
const FIELDS: Array<[EntityField, unknown[]]> = [
  [{ ...base, type: "text", maxLength: 3 }, ["", "abc", "ä€😀"]],
  [{ ...base, type: "text", maxLength: 40 }, ["x".repeat(40)]],
  [{ ...base, type: "longtext", maxLength: 9000 }, ["x".repeat(9000)]],
  [{ ...base, type: "enum", values: ["a", "bcde"] }, ["a", "bcde"]],
  [{ ...base, type: "enum", values: ["z", "a"] }, ["z"]],
  [{ ...base, type: "date" }, ["2026-12-31"]],
  [{ ...base, type: "relation", relation: "x" }, ["11111111-1111-4111-8111-111111111111"]],
];
const NUMBERS: Array<[EntityField, unknown[]]> = [
  [{ ...base, type: "number" }, [-(2 ** 53) + 1, 2 ** 53 - 1]],
  [{ ...base, type: "number", min: -5, max: 5 }, [-5, 5]],
  [{ ...base, type: "number", min: 3 }, [3, 1e12]],
  [{ ...base, type: "number", max: -3 }, [-3, -1e12]],
  [{ ...base, type: "boolean" }, [0, 1]],
];

describe("a column's rule", () => {
  test.each([FIELDS, NUMBERS])("for every pair of rules: the wider column takes what either takes, and values are kept", (...pairs) => {
    for (const [from, old] of pairs)
      for (const [to, fresh] of pairs) {
        const db = new DatabaseSync(":memory:");
        db.exec(`CREATE TABLE ent_t (id INTEGER PRIMARY KEY, ${columnDefinitions(from)[0]!.replace(/^("f" \w+)/, "$1 NOT NULL")})`);
        const insert = (value: unknown) => db.prepare("INSERT INTO ent_t (f) VALUES (?)").run(value as string);
        for (const v of old) insert(v);
        const database = { ...columnRule(columnDefinitions(from)[0]!), notNull: true };
        const app = columnRule(columnDefinitions(to)[0]!);
        expect(stricter(database, app)).toBe(true); // NOT NULL
        const before = db.prepare("SELECT * FROM ent_t").all();
        db.exec(widenSql("ent_t", "f", [{ column: "f", rule: widerRule(database, app)! }], []));
        expect(db.prepare("SELECT * FROM ent_t").all()).toEqual(before);
        for (const v of [...old, ...fresh, null]) insert(v);
        // Read again from SQLite's own text, it is as wide as the app wants, and as before.
        const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'ent_t'").get() as { sql: string };
        const now = columnRule(tablesOf({ ent_t: sql }).get("ent_t")!.get("f")!.sql!);
        expect(stricter(now, app), sql).toBe(false);
        expect(stricter(now, { ...database, notNull: false }), sql).toBe(false);
      }
  });

  test("a CHECK or constraint that Studio didn't write is not taken apart", () => {
    for (const rest of [
      "TEXT CHECK (f <> 'x')",
      "TEXT CHECK (f IN ('a')) CHECK (length(f) <= 3)",
      "TEXT UNIQUE",
      "UNIQUE",
      "TEXT COLLATE NOCASE CHECK (f IN ('a'))",
      "TEXT DEFAULT (upper('a'))",
      "TEXT CHECK (f IN ('a') OR f IN ('b'))",
      "TEXT NOT NULL REFERENCES x(id)",
    ]) {
      const rule = columnRule(`"f" ${rest}`);
      expect(rule.accepts.kind, rest).toBe("other");
      expect(rule.notNull, rest).toBe(rest.includes("NOT NULL"));
      expect(widerRule(rule, columnRule(`"f" TEXT`)), rest).toBeNull();
    }
    expect(columnRule(`f TEXT NOT NULL DEFAULT 'it''s'`)).toEqual({ type: "TEXT", notNull: true, default: "'it''s'", accepts: { kind: "any" } });
    // A default outside the rule: a row without a value couldn't be saved, and the column couldn't be added.
    expect(widerRule(columnRule(`f TEXT DEFAULT 'zz' CHECK (f IN ('a'))`), columnRule(`f TEXT CHECK (f IN ('a', 'b'))`))).toBeNull();
  });
});

const CREATE = `CREATE TABLE "ent_t" ("id" TEXT PRIMARY KEY, "f" TEXT NOT NULL CHECK ("f" IN ('a')), "g" TEXT);`;
const wide = columnRule(`"f" TEXT CHECK ("f" IN ('a', 'b'))`);
const aside = [{ name: "by_f", kind: "INDEX", sql: `CREATE UNIQUE INDEX by_f ON ent_t("f")` }];
const SQL = widenSql("ent_t", "f", [{ column: "f", rule: wide }], aside);
const NAME = "9003_widen_column__t_f.sql";

describe("the migration of a wider rule", () => {
  test("is a copy for the lint; one that loses a value is not", () => {
    expect(lintMigration(NAME, SQL, [CREATE])).toMatchObject({ class: "rewrite", findings: [] });
    const retry = widenSql("ent_t", "f", [{ column: "f", rule: wide }], [], ["_new_f"]);
    expect(lintMigration(NAME, retry, [CREATE]).findings).toEqual([]);
    const lossy = [
      SQL.replace(/UPDATE.*\n/, ""),
      SQL.replace('= "f";', `= "f" WHERE "g" IS NULL;`),
      SQL.replace('= "f";', `= "g";`),
      SQL.replace('= "f";', `= "f"; UPDATE ent_t SET "_new_f" = NULL;`),
      SQL.replace('= "f";', `= "f"; DELETE FROM ent_t WHERE g = 1;`),
      SQL.replace(/ALTER.*RENAME.*\n/, ""),
      SQL.replace('"_new_f" TEXT', '"_new_f" INTEGER'),
      SQL.replace('DROP COLUMN "f"', 'DROP COLUMN "f"; ALTER TABLE "ent_t" DROP COLUMN "g"'),
    ];
    lossy.push(
      SQL.replace('= "f";', `= "g", "_new_f" = "f";`),
      SQL.replace('"_new_f" TEXT', '"_new_f" DATE'),
      SQL.replace('"_new_f" TEXT', '"_new_f" "INTEGER"'),
      SQL.replace("ALTER", `CREATE TRIGGER x AFTER UPDATE ON ent_t BEGIN UPDATE ent_t SET "_new_f" = 'a'; END; ALTER`),
    );
    expect(lintMigration("9950_mine.sql", retry, [CREATE]).findings.map((f) => f.affectedColumn)).toEqual(["_new_f"]);
    for (const sql of lossy) expect(lintMigration(NAME, sql, [CREATE]).class, sql).toBe("destructive");
    // A new column of the person's own that is dropped first had values.
    const own = SQL.replaceAll("_new_f", "h").replace("ALTER", 'ALTER TABLE "ent_t" DROP COLUMN "h"; ALTER');
    expect(lintMigration(NAME, own, [CREATE]).findings.map((f) => f.affectedColumn)).toEqual(["h"]);
  });

  test("lets a rollback go back over it; another migration with its name does not", () => {
    const review = (name: string, sql: string) =>
      reviewRollbackSchema(
        { appliedMigrations: ["0001_entity__t.sql", name], appliedMigrationSql: { "0001_entity__t.sql": CREATE, [name]: sql } },
        { appliedMigrations: ["0001_entity__t.sql"], appliedMigrationSql: { "0001_entity__t.sql": CREATE } },
      ).codeOnlyAllowed;
    expect(review(NAME, SQL)).toBe(true);
    expect(review("9003_widen_column__t_f.3.sql", SQL)).toBe(true);
    expect(review("9950_mine.sql", SQL)).toBe(false);
    expect(review("9003_widen_column__t_g.sql", SQL)).toBe(false);
    for (const other of [`DROP TABLE x;`, `CREATE UNIQUE INDEX u ON ent_t(g);`, `ALTER TABLE "ent_t" DROP COLUMN "g";`, `UPDATE "ent_t" SET "g" = "f";`])
      expect(review(NAME, `${SQL}\n${other}`), other).toBe(false);
    expect(review(NAME, SQL.replace(/CREATE UNIQUE.*/, ""))).toBe(false);
    expect(review(NAME, SQL.replace(/UPDATE.*\n/, ""))).toBe(false);
    expect(onlyWidens(NAME, splitStatements(finishSql("ent_t", "f", ["f"], [], [])))).toBe(true);
  });

  test("leaves in our reading of the tables what it leaves in SQLite, indexes and triggers included", () => {
    const db = new DatabaseSync(":memory:");
    const extra = `CREATE UNIQUE INDEX IF NOT EXISTS by_f ON ent_t("f"); CREATE TRIGGER tr AFTER UPDATE OF g ON ent_t BEGIN SELECT 'f; x', new.f; END;
      CREATE VIEW v AS SELECT f FROM ent_t; DROP VIEW v;`;
    const tables = tablesOf({});
    for (const sql of [CREATE, extra, SQL, `ALTER TABLE ent_t RENAME COLUMN f TO h;`]) {
      if (sql === SQL) {
        db.exec("DROP TRIGGER tr");
        runOnTables(tables, "DROP TRIGGER tr");
      }
      db.exec(sql);
      expect(runOnTables(tables, sql)).toBeNull();
      const rows = db.prepare(LIST_TABLES_SQL).all() as Array<{ name: string; sql: string }>;
      const read = tablesOf(Object.fromEntries(rows.map((r) => [r.name, r.sql])));
      const rule = (t: typeof tables) => [...t.get("ent_t")!].map(([name, c]) => [name, columnRule(c.sql!)]);
      expect(rule(tables)).toEqual(rule(read));
      const plain = (t: typeof tables) => [...(t.objects ?? [])].map(([n, o]) => [n, o.kind, o.table, o.sql.replaceAll('"', "")]).sort();
      expect(plain(tables)).toEqual(plain(read));
    }
  });
});
