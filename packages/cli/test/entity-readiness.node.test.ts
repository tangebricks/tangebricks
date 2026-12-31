// Story 14.15: a field change in Studio leaves an entity's CREATE TABLE with another text than the one that ran, and its
// ALTERs under names no file has. The ejected /readyz, the upgrade of an app made before, and the hand-over of its database
// judge such a table by its columns. The generated readiness check itself runs here, on a real SQLite database.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { entityDdl, parseEntities } from "@tangebricks/sdk";
import type { Entity } from "@tangebricks/sdk";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import { WRANGLER_MIGRATIONS_TABLE } from "../src/index.ts";
import { PIPELINE_MIGRATIONS_TABLE, adoptDatabase, main as adoptMain } from "../src/adopt-database.ts";
import type { Execute } from "../src/adopt-database.ts";
import { columnRule, widenSql } from "../../deploy/src/field-rules.ts";
import { PATCH, app, fakeRegistry, files, made, patch, read, run } from "./upgrade-fixture.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const ENTRY = "src/index.ts";
const parsed = parseEntities(JSON.parse(files["src/entities.json"]!));
if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
/** The app's own table: projects, with title (required) and status. */
const projects = parsed.entities.find((e) => e.name === "projects")!;
const before: Entity = { ...projects, fields: projects.fields.filter((f) => f.name !== "status") };
const migrations = Object.entries(files)
  .filter(([path]) => /^migrations\/[^/]+\.sql$/.test(path))
  .map(([path, sql]) => ({ name: path.slice("migrations/".length), sql }))
  .sort((a, b) => (a.name < b.name ? -1 : 1));
const MIGRATION = migrations.find((m) => m.name.endsWith("_entity__projects.sql"))!.name;
const ADD_STATUS = { name: "9004_add_column__projects_status.sql", sql: 'ALTER TABLE "ent_projects" ADD COLUMN "status" TEXT;' };

function deploy(db: DatabaseSync, m: { name: string; sql: string }): void {
  db.exec(m.sql);
  db.prepare(`INSERT INTO ${PIPELINE_MIGRATIONS_TABLE} (name, sha256, applied_at) VALUES (?, ?, 't')`).run(m.name, sha256(m.sql));
}

/** A database Studio deployed the app to when its table was `entity`. */
function studioDatabase(entity: Entity): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE ${PIPELINE_MIGRATIONS_TABLE} (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL)`);
  for (const m of migrations) deploy(db, m.name === MIGRATION ? { ...m, sql: entityDdl(entity) } : m);
  return db;
}

/** What the readiness check of this src/index.ts says about the migrations of `db`. */
async function readiness(entry: string, db: DatabaseSync): Promise<string> {
  const text = entry.replaceAll("\r\n", "\n");
  const start = text.indexOf("const MIGRATIONS");
  const source = text.slice(start, text.indexOf("\n});\n", text.indexOf('app.get("/readyz"')) + "\n});\n".length);
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const handlers: Record<string, (c: unknown) => Promise<{ checks: { migrations: string } }>> = {};
  const target = { get: (path: string, handler: (typeof handlers)[string]) => (handlers[path] = handler) };
  new Function("app", "entities", code)(target, JSON.parse(files["src/entities.json"]!));
  const prepare = (sql: string) => ({ run: async () => db.prepare(sql).all(), all: async () => ({ results: db.prepare(sql).all() }) });
  return (await handlers["/readyz"]!({ env: { DB: { prepare } }, json: (body: unknown) => body })).checks.migrations;
}

const execute =
  (db: DatabaseSync, seen: string[] = []): Execute =>
  async (sql) =>
    sql.split(/;\s*\n/).map((statement) => {
      seen.push(statement);
      if (/^\s*select\b/i.test(statement)) return { results: db.prepare(statement).all() };
      db.exec(statement);
      return { results: [] };
    });
const fileList = () => migrations.map((m) => ({ name: m.name, sha256: sha256(m.sql) }));
const wranglerNames = (db: DatabaseSync) =>
  db
    .prepare(`SELECT name FROM ${WRANGLER_MIGRATIONS_TABLE} ORDER BY id`)
    .all()
    .map((r) => String(r.name));

describe("the ejected /readyz after a field change (story 14.15)", () => {
  test("pending until the column is there, then ready; also with wrangler's table beside the recorded ones", async () => {
    const db = studioDatabase(before);
    expect(await readiness(files[ENTRY]!, db)).toBe(`pending: ${MIGRATION}`);
    deploy(db, ADD_STATUS);
    expect(await readiness(files[ENTRY]!, db)).toBe("ok");
    expect(await adoptDatabase({ execute: execute(db), files: fileList(), entities: parsed.entities, log: () => {} })).toMatchObject({ ok: true });
    expect(await readiness(files[ENTRY]!, db)).toBe("ok");
  });

  test("a database only wrangler migrated is ready, and a changed brick migration is still mismatched", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE ${WRANGLER_MIGRATIONS_TABLE} (id INTEGER PRIMARY KEY, name TEXT)`);
    for (const m of migrations) {
      db.exec(m.sql);
      db.prepare(`INSERT INTO ${WRANGLER_MIGRATIONS_TABLE} (name) VALUES (?)`).run(m.name);
    }
    expect(await readiness(files[ENTRY]!, db)).toBe("ok");
    const changed = studioDatabase(projects);
    changed.prepare(`UPDATE ${PIPELINE_MIGRATIONS_TABLE} SET sha256 = 'other' WHERE name = ?`).run(migrations[0]!.name);
    expect(await readiness(files[ENTRY]!, changed)).toBe(`mismatched: ${migrations[0]!.name}`);
  });
});

/** src/index.ts as an app made before this has it: the readiness check of @tangebricks/cli 0.6.0. */
const OLD_CHECK: Array<[from: RegExp, to: string]> = [
  [/ {6}const columnQuery = [\s\S]*?\n {6}\}\n(?= {6}\/\/ Compared without)/, "      const res = await Promise.race([query, timeout]);\n"],
  [/ {8}\} else if \(entityTables\.get[\s\S]*?(?= {8}\} else if \(applied\.get)([\s\S]*?) {8}\} else if \(entityTables\.has[^\n]*\n[^\n]*\n/, "$1"],
];
const oldEntry = OLD_CHECK.reduce((text, [from, to]) => text.replace(from, to), files[ENTRY]!);

describe("an app made before (story 14.15)", () => {
  test("the upgrade gives its /readyz the new check, keeps the rest of the file, and says so", async () => {
    expect(oldEntry).not.toContain("entityTables");
    const db = studioDatabase(before);
    deploy(db, ADD_STATUS);
    expect(await readiness(oldEntry, db)).toBe(`mismatched: ${MIGRATION}`);

    const dir = app();
    const own = `${oldEntry}\n// a line of the user's\n`;
    writeFileSync(join(dir, ENTRY), own);
    const registry = fakeRegistry({ [PATCH]: { version: patch.version } });
    const preview = run(dir, [], registry);
    expect(preview.out).toContain("src/index.ts: /readyz looks at the columns of your tables");
    expect(read(dir, ENTRY)).toBe(own);
    const applied = run(dir, ["--apply"], registry);
    expect(applied.code, applied.out).toBe(0);
    expect(read(dir, ENTRY)).toBe(`${files[ENTRY]!}\n// a line of the user's\n`);
    expect(await readiness(read(dir, ENTRY), db)).toBe("ok");
    // Once is enough.
    expect(run(dir, [], fakeRegistry({})).out).not.toContain("/readyz looks at");
  });

  test("with Windows line ends too; a readiness check the user changed is left alone", () => {
    for (const [own, expected] of [
      [oldEntry.replaceAll("\n", "\r\n"), files[ENTRY]!.replaceAll("\n", "\r\n")],
      [oldEntry.replace("mismatched.push(m.name);", "mismatched.push(m.name.toUpperCase());"), undefined],
    ] as const) {
      const dir = app();
      writeFileSync(join(dir, ENTRY), own);
      const applied = run(dir, ["--apply"], fakeRegistry({ [PATCH]: { version: patch.version } }));
      expect(applied.code, applied.out).toBe(0);
      expect(read(dir, ENTRY)).toBe(expected ?? own);
    }
  });
});

describe("the hand-over after a field change in Studio (story 14.15)", () => {
  const adopt = (db: DatabaseSync, seen: string[] = []) => {
    const lines: string[] = [];
    return adoptDatabase({ execute: execute(db, seen), files: fileList(), entities: parsed.entities, log: (l) => lines.push(l) }).then((r) => ({
      ...r,
      lines: lines.join("\n"),
    }));
  };

  test("the table's migration is handed over, its ALTERs get no row, and the script reads src/entities.json itself", async () => {
    const db = studioDatabase({ ...before, fields: [...before.fields, { name: "old_note", type: "longtext", required: false, maxLength: 100 }] });
    deploy(db, ADD_STATUS);
    deploy(db, { name: "9002_drop_column__projects_old_note.sql", sql: 'ALTER TABLE "ent_projects" DROP COLUMN "old_note";' });
    deploy(db, { name: "9002_drop_column__projects_status.2.sql", sql: 'ALTER TABLE "ent_projects" DROP COLUMN "status";' });
    deploy(db, { name: "9004_add_column__projects_status.2.sql", sql: ADD_STATUS.sql });
    const wider = [{ column: "status", rule: columnRule(`"status" TEXT CHECK (length("status") <= 900)`) }];
    deploy(db, { name: "9003_widen_column__projects_status.sql", sql: widenSql("ent_projects", "status", wider, []) });
    const dir = mkdtempSync(join(tmpdir(), "px-entity-handover-"));
    made.push(dir);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    const lines: string[] = [];
    expect(await adoptMain(["--local"], { cwd: dir, execute: execute(db), log: (l) => lines.push(l) }), lines.join("\n")).toBe(0);
    expect(wranglerNames(db)).toEqual(migrations.map((m) => m.name));
    expect(await adoptMain(["--local", "--check"], { cwd: dir, execute: execute(db), log: () => {} })).toBe(0);
    expect(readFileSync(join(dir, "scripts", "adopt-database.lib.mjs"), "utf8")).toContain("completeEntities");
  });

  test("refused with nothing written: a column is missing, a brick's migration differs, or a name is not one of the app's tables", async () => {
    const missing = studioDatabase(before);
    const brick = studioDatabase(before);
    deploy(brick, ADD_STATUS);
    brick.prepare(`UPDATE ${PIPELINE_MIGRATIONS_TABLE} SET sha256 = 'other' WHERE name = ?`).run(migrations[0]!.name);
    const refusals: Array<[DatabaseSync, string]> = [
      [missing, `${MIGRATION} ran with sha256`],
      [brick, `${migrations[0]!.name} ran with sha256`],
    ];
    for (const name of ["9004_add_column__invoices_total.sql", "9004_add_column__projects.sql", "9006_rename_column__projects_status.sql", "0050_own.sql"]) {
      const db = studioDatabase(projects);
      deploy(db, { name, sql: "SELECT 1" });
      refusals.push([db, `${name} ran on this database but is not in migrations/`]);
    }
    for (const [db, problem] of refusals) {
      const seen: string[] = [];
      const result = await adopt(db, seen);
      expect(result, problem).toMatchObject({ ok: false, written: 0 });
      expect(result.plan.problems, problem).toHaveLength(1);
      expect(result.lines).toContain(problem);
      expect(seen.every((sql) => /^\s*select/i.test(sql))).toBe(true);
    }
  });
});
