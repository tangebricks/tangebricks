import { describe, expect, test } from "vitest";
import { D1_TIME_TRAVEL_RETENTION_DAYS, describeDataRestoreWindow, reviewRollbackSchema } from "../src/rollback-review.ts";

// Story 6.4: a rollback restores the code by default and keeps the data. Whether older code fits the schema is judged on
// the migrations since the target, against an allowlist of additive statements; a target whose migrations the database
// lacks is refused; a data restore states its loss window in plain words.

const side = (migrations: Record<string, string>) => ({ appliedMigrations: Object.keys(migrations), appliedMigrationSql: migrations });
const BASE = { "0001_app__0001_orders.sql": "CREATE TABLE orders (id TEXT PRIMARY KEY, total REAL, note TEXT);" };
const since = (sql: string) => reviewRollbackSchema(side({ ...BASE, "0002_app__0002_x.sql": sql }), side(BASE));

describe("reviewRollbackSchema", () => {
  test("no migration since the target: code only, the data is kept as it is", () => {
    const review = reviewRollbackSchema(side(BASE), side(BASE));
    expect(review).toMatchObject({ codeOnlyAllowed: true, rollbackAllowed: true, migrationsSinceTarget: [], targetMigrationsMissing: [] });
    expect(review.note).toContain("data is kept");
  });

  test("the additive allowlist: a new table, a non-unique index, a nullable or defaulted column, an insert into a table made here", () => {
    const current = side({
      ...BASE,
      "0002_app__0002_invoices.sql": "-- a new table\nCREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, total REAL CHECK (total >= 0));",
      "0003_app__0003_cols.sql": "ALTER TABLE orders ADD COLUMN memo TEXT;\nALTER TABLE orders ADD COLUMN flags INTEGER NOT NULL DEFAULT 0;",
      "0004_app__0004_idx.sql": "CREATE INDEX IF NOT EXISTS orders_total_idx ON orders(total) WHERE total > 0;",
      "0005_app__0005_seed.sql": "CREATE TABLE plans (id TEXT PRIMARY KEY, name TEXT);\nINSERT INTO plans (id, name) VALUES ('free', 'Free');",
    });
    const review = reviewRollbackSchema(current, side(BASE));
    expect(review.migrationsSinceTarget.map((m) => [m.name, m.additive])).toEqual([
      ["0002_app__0002_invoices.sql", true],
      ["0003_app__0003_cols.sql", true],
      ["0004_app__0004_idx.sql", true],
      ["0005_app__0005_seed.sql", true],
    ]);
    expect(review.codeOnlyAllowed).toBe(true);
    expect(review.note).toMatch(/older code runs on the current schema, which has 4 newer migration/);
  });

  test.each([
    ["a dropped column", "ALTER TABLE orders DROP COLUMN total;"],
    ["a dropped table", "DROP TABLE orders;"],
    ["a dropped view", "DROP VIEW IF EXISTS order_totals;"],
    ["a dropped index", "DROP INDEX IF EXISTS orders_total_idx;"],
    ["a renamed table", "ALTER TABLE orders RENAME TO purchases;"],
    ["a renamed column", "ALTER TABLE orders RENAME COLUMN note TO memo;"],
    ["a unique index", "CREATE UNIQUE INDEX orders_note_idx ON orders(note);"],
    ["a trigger", "CREATE TRIGGER orders_touch AFTER INSERT ON orders BEGIN UPDATE orders SET note = 'x' WHERE id = NEW.id; END;"],
    ["a view", "CREATE VIEW order_totals AS SELECT SUM(total) AS t FROM orders;"],
    ["a column with CHECK", "ALTER TABLE orders ADD COLUMN status TEXT CHECK (status IN ('a', 'b'));"],
    ["a column with REFERENCES", "ALTER TABLE orders ADD COLUMN customer_id TEXT REFERENCES customers(id);"],
    ["a NOT NULL column with no default", "ALTER TABLE orders ADD COLUMN code TEXT NOT NULL;"],
    ["a REPLACE", "REPLACE INTO orders (id, total) VALUES ('1', 2);"],
    ["an INSERT OR REPLACE", "INSERT OR REPLACE INTO orders (id, total) VALUES ('1', 2);"],
    ["an INSERT into an existing table", "INSERT INTO orders (id, total) VALUES ('1', 2);"],
    ["an UPDATE backfill", "UPDATE orders SET total = 0 WHERE total IS NULL;"],
    ["a DELETE", "DELETE FROM orders;"],
    ["a CREATE TABLE of an existing name", "CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY);"],
    [
      "a table rebuild",
      "CREATE TABLE orders_new (id TEXT PRIMARY KEY);\nINSERT INTO orders_new SELECT id FROM orders;\nDROP TABLE orders;\nALTER TABLE orders_new RENAME TO orders;",
    ],
    ["a PRAGMA", "PRAGMA foreign_keys = OFF;"],
  ])("not additive: %s (code-only refused, with the reason)", (_what, sql) => {
    const review = since(sql);
    expect(review.codeOnlyAllowed).toBe(false);
    expect(review.rollbackAllowed).toBe(true);
    expect(review.migrationsSinceTarget).toEqual([
      { name: "0002_app__0002_x.sql", additive: false, reason: expect.stringContaining("statement not recognised as additive") },
    ]);
    expect(review.note).toMatch(/code-only rollback is refused/);
  });

  describe("a field with a CHECK that Studio added (story 14.15)", () => {
    const amount = `ALTER TABLE "ent_notes" ADD COLUMN "fee" INTEGER CHECK (typeof("fee") IN ('integer', 'null'));`;
    const currency = `ALTER TABLE "ent_notes" ADD COLUMN "fee__currency" TEXT CHECK ("fee__currency" IN ('INR', 'USD') AND (("fee" IS NULL) = ("fee__currency" IS NULL)));`;
    const due = `ALTER TABLE "ent_notes" ADD COLUMN "due" TEXT CHECK ("due" IS date("due"));`;
    const allowed = (added: Record<string, string>, before: Record<string, string> = BASE) =>
      reviewRollbackSchema(side({ ...before, ...added }), side(before)).codeOnlyAllowed;

    test("does not stop older code, which never writes the new column", () => {
      expect(
        allowed({
          "9004_add_column__notes_due.sql": due,
          "9004_add_column__notes_body.2.sql": `ALTER TABLE "ent_notes" ADD COLUMN "body" TEXT CHECK (length("body") <= 20000);`,
          "9004_add_column__notes_parent.sql": `ALTER TABLE "ent_notes" ADD COLUMN "parent" TEXT CHECK (length("parent") = 36);`,
          "9004_add_column__notes_fee.sql": amount,
          "9004_add_column__notes_fee__currency.sql": currency,
        }),
      ).toBe(true);
    });

    test("the currency of an amount that was there before does: older code writes the amount without it", () => {
      expect(allowed({ "9004_add_column__notes_fee__currency.sql": currency })).toBe(false);
      expect(allowed({ "9004_add_column__notes_fee__currency.sql": currency }, { ...BASE, "9004_add_column__notes_fee.sql": amount })).toBe(false);
      const plain = `ALTER TABLE "ent_notes" ADD COLUMN "fee" INTEGER DEFAULT 5;`;
      expect(allowed({ "9004_add_column__notes_fee.sql": plain, "9004_add_column__notes_fee__currency.sql": currency })).toBe(false);
      const other = { "9004_add_column__tasks_fee.sql": amount.replace("ent_notes", "ent_tasks") };
      expect(allowed({ ...other, "9004_add_column__notes_fee__currency.sql": currency })).toBe(false);
    });

    test.each([
      ["another migration's name", "0002_custom.sql", due],
      ["another column's name", "9004_add_column__notes_day.sql", due],
      ["another table", "9004_add_column__notes_due.sql", due.replace("ent_notes", "ent_tasks")],
      ["a CHECK that reads another column", "9004_add_column__notes_due.sql", due.replace(`date("due")`, `date("title")`)],
      ["a longer CHECK", "9004_add_column__notes_due.sql", due.replace(`date("due"))`, `date("due") AND "title" IS NOT NULL)`)],
      ["a CHECK that NULL fails", "9004_add_column__notes_due.sql", `ALTER TABLE "ent_notes" ADD COLUMN "due" TEXT CHECK ("due" IS NOT NULL);`],
      ["a required column", "9004_add_column__notes_due.sql", due.replace("TEXT CHECK", "TEXT NOT NULL CHECK")],
      ["a default", "9004_add_column__notes_due.sql", due.replace(";", " DEFAULT 'x';")],
      ["a statement after it", "9004_add_column__notes_due.sql", `${due}\nDELETE FROM "ent_notes";`],
    ])("everything else stays refused: %s", (_what, name, sql) => {
      expect(allowed({ [name]: sql })).toBe(false);
    });
  });

  test("the same name with other SQL is another migration (story 14.15)", () => {
    const [target, current] = ["CREATE TABLE extra (id TEXT);", "ALTER TABLE orders RENAME COLUMN note TO memo;"].map((sql) =>
      side({ ...BASE, "9900_custom_migration.sql": sql }),
    );
    expect(reviewRollbackSchema(current!, target!)).toMatchObject({ rollbackAllowed: false, targetMigrationsMissing: ["9900_custom_migration.sql"] });
    expect(reviewRollbackSchema({ ...current!, appliedMigrationSql: BASE }, target!).codeOnlyAllowed).toBe(false);
    expect(reviewRollbackSchema(target!, target!).codeOnlyAllowed).toBe(true);
  });

  test("a migration whose SQL is not on record cannot be shown to only add", () => {
    const review = reviewRollbackSchema({ appliedMigrations: [...Object.keys(BASE), "0002_x.sql"], appliedMigrationSql: BASE }, side(BASE));
    expect(review.codeOnlyAllowed).toBe(false);
    expect(review.migrationsSinceTarget[0]!.reason).toMatch(/not on record/);
  });

  test("keyed: a migration renumbered by a later brick migration is the same one, not a newer one", () => {
    const target = side({ "0001_a__0001_x.sql": "CREATE TABLE x (id TEXT);", "0002_b__0001_y.sql": "CREATE TABLE y (id TEXT);" });
    const current = side({
      "0001_a__0001_x.sql": "CREATE TABLE x (id TEXT);",
      "0002_a__0002_z.sql": "CREATE TABLE z (id TEXT);",
      "0003_b__0001_y.sql": "CREATE TABLE y (id TEXT);",
    });
    const review = reviewRollbackSchema(current, target);
    expect(review.migrationsSinceTarget.map((m) => m.name)).toEqual(["0002_a__0002_z.sql"]);
    expect(review.targetMigrationsMissing).toEqual([]);
  });

  test("a roll forward to a target whose migrations the database lacks (after a data restore) is refused: deploy it forward", () => {
    const newer = side({ ...BASE, "0002_app__0002_memo.sql": "ALTER TABLE orders ADD COLUMN memo TEXT;" });
    const review = reviewRollbackSchema(side(BASE), newer);
    expect(review).toMatchObject({ rollbackAllowed: false, codeOnlyAllowed: false, targetMigrationsMissing: ["0002_app__0002_memo.sql"] });
    expect(review.note).toMatch(/Deploy that revision forward instead/);
  });
});

describe("describeDataRestoreWindow", () => {
  const now = Date.parse("2026-11-30T14:39:30.000Z");

  test("states the loss window in plain words: the bookmark's time, and how long ago", () => {
    const w = describeDataRestoreWindow("2026-11-30T14:02:00.000Z", now);
    expect(w).toMatchObject({ takenAt: "2026-11-30T14:02:00.000Z", minutesAgo: 37, ago: "about 37 minutes ago", expired: false, pastFreePlanRetention: false });
    expect(w.sentence).toBe("Restoring data loses every write made since 14:02 UTC on 2026-11-30 (about 37 minutes ago).");
    expect(describeDataRestoreWindow("2026-11-30T14:39:10.000Z", now).ago).toBe("less than a minute ago");
    expect(describeDataRestoreWindow("2026-11-30T10:00:00.000Z", now).ago).toBe("about 5 hours ago");
    expect(describeDataRestoreWindow("2026-11-25T10:00:00.000Z", now).ago).toBe("about 5 days ago");
  });

  test("retention: past 7 days only a Workers Paid account still has it; within an hour of 30 days it counts as expired", () => {
    expect(D1_TIME_TRAVEL_RETENTION_DAYS).toEqual({ paid: 30, free: 7 });
    const day = 24 * 60 * 60 * 1000;
    const hour = 60 * 60 * 1000;
    expect(describeDataRestoreWindow(new Date(now - 6 * day).toISOString(), now)).toMatchObject({ pastFreePlanRetention: false, expired: false });
    expect(describeDataRestoreWindow(new Date(now - 8 * day).toISOString(), now)).toMatchObject({ pastFreePlanRetention: true, expired: false });
    expect(describeDataRestoreWindow(new Date(now - 30 * day + 2 * hour).toISOString(), now)).toMatchObject({ expired: false });
    expect(describeDataRestoreWindow(new Date(now - 30 * day + 30 * 60 * 1000).toISOString(), now)).toMatchObject({ expired: true });
    expect(describeDataRestoreWindow(new Date(now - 31 * day).toISOString(), now)).toMatchObject({ pastFreePlanRetention: true, expired: true });
    expect(() => describeDataRestoreWindow("not a time", now)).toThrow();
  });
});
