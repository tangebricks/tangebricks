// Story 14.15: after a field change an entity's CREATE TABLE text is another one than the text that ran, and the deploy runs
// ALTERs under names of their own instead. /readyz then looks at the columns the table really has. Run against the
// assembled entity-graph app in workerd, on a real D1, with the database brought from an earlier declaration to this one.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import { applyMigration, columnDefinitions, entityDdl, parseEntities } from "@tangebricks/sdk";
import type { D1Like, Entity } from "@tangebricks/sdk";
import { columnRule, widenSql } from "../../deploy/src/field-rules.ts";
import { sha256Sync } from "../src/index.ts";
import { resetAndMigrate } from "./support/assembled-app.ts";
import type { App } from "./support/assembled-app.ts";

const entryLoaders = import.meta.glob("../../../out/entity-graph/src/index.ts") as Record<string, () => Promise<{ default: App }>>;
const app = (await Object.values(entryLoaders)[0]?.())?.default;
const files = import.meta.glob("../../../out/entity-graph/migrations/*.sql", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const migrations = Object.fromEntries(Object.entries(files).map(([path, sql]) => [path.split("/").pop()!, sql]));
const declared = Object.values(import.meta.glob("../../../out/entity-graph/src/entities.json", { import: "default", eager: true }))[0];
const db = env.DB as unknown as D1Like;

const parsed = parseEntities(declared);
if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
/** The entity as the app declares it: lease_id, amount (money, required), stage (required), due_on. */
const application = parsed.entities.find((e) => e.name === "application")!;
const MIGRATION = Object.keys(migrations).find((name) => name.endsWith("_entity__application.sql"))!;
const field = (name: string) => application.fields.find((f) => f.name === name)!;
const without = (...names: string[]): Entity => ({ ...application, fields: application.fields.filter((f) => !names.includes(f.name)) });
const text = (name: string, required = false): Entity["fields"][number] => ({ name, type: "text", required, maxLength: 500 });

async function record(name: string, sql: string): Promise<void> {
  await db.prepare("INSERT OR REPLACE INTO _projectx_migrations (name, sha256) VALUES (?, ?)").bind(name, sha256Sync(sql)).run();
}

/** Runs a migration and records it, as a deploy does. */
async function deploy(name: string, sql: string): Promise<void> {
  await applyMigration(db, sql);
  await record(name, sql);
}

const add = (name: string, counter = "") =>
  Promise.all(
    columnDefinitions(field(name)).map((definition, i) =>
      deploy(
        `9004_add_column__application_${name}${i === 0 ? "" : "__currency"}${counter}.sql`,
        `ALTER TABLE "ent_application" ADD COLUMN ${definition.replaceAll("\n", " ")};`,
      ),
    ),
  );

/** Everything ran, and the entity's table was made from `before`. */
async function deployedWith(before: Entity): Promise<void> {
  const all = { ...migrations, [MIGRATION]: entityDdl(before) };
  await resetAndMigrate(db, all);
  await db.prepare("CREATE TABLE _projectx_migrations (name TEXT PRIMARY KEY, sha256 TEXT)").run();
  for (const [name, sql] of Object.entries(all)) await record(name, sql);
}

async function status(): Promise<unknown> {
  const res = await app!.fetch(new Request("http://localhost/readyz"), env);
  return ((await res.json()) as { checks: { migrations: unknown } }).checks.migrations;
}

describe("/readyz after a field change (story 14.15)", () => {
  beforeEach(() => expect(app, "out/entity-graph/src/index.ts was not assembled").toBeDefined());

  test("nothing changed: ready", async () => {
    await deployedWith(application);
    expect(await status()).toBe("ok");
  });

  test("a field was added: ready once its column is there, pending until then", async () => {
    await deployedWith(without("due_on"));
    expect(await status()).toBe(`pending: ${MIGRATION}`);
    await add("due_on");
    expect(await status()).toBe("ok");
  });

  test("a money field needs both its columns", async () => {
    await deployedWith(without("amount"));
    const [amount, currency] = columnDefinitions(field("amount"));
    await deploy("9004_add_column__application_amount.sql", `ALTER TABLE "ent_application" ADD COLUMN ${amount};`);
    expect(await status()).toBe(`pending: ${MIGRATION}`);
    await deploy("9004_add_column__application_amount__currency.sql", `ALTER TABLE "ent_application" ADD COLUMN ${currency};`);
    expect(await status()).toBe("ok");
  });

  test("a field was removed: ready once its column is gone, or while it may stay empty", async () => {
    await deployedWith({ ...application, fields: [...application.fields, text("old_note")] });
    expect(await status()).toBe("ok");
    await deploy("9002_drop_column__application_old_note.sql", 'ALTER TABLE "ent_application" DROP COLUMN "old_note";');
    expect(await status()).toBe("ok");
  });

  test("a required column the app no longer fills makes every new row fail: pending until it is dropped", async () => {
    await deployedWith({ ...application, fields: [...application.fields, text("old_code", true)] });
    expect(await status()).toBe(`pending: ${MIGRATION}`);
    await deploy("9002_drop_column__application_old_code.sql", 'ALTER TABLE "ent_application" DROP COLUMN "old_code";');
    expect(await status()).toBe("ok");
  });

  test("a field got a wider rule: ready, its new column has the name", async () => {
    await deployedWith(application);
    const rule = columnRule(`"due_on" TEXT CHECK (length("due_on") <= 500)`);
    await deploy("9003_widen_column__application_due_on.sql", widenSql("ent_application", "due_on", [{ column: "due_on", rule }], []));
    expect(await status()).toBe("ok");
  });

  test("a field was removed and added again: the first text is back, and its column decides", async () => {
    await deployedWith(application);
    await deploy("9002_drop_column__application_due_on.sql", 'ALTER TABLE "ent_application" DROP COLUMN "due_on";');
    expect(await status()).toBe(`pending: ${MIGRATION}`);
    await add("due_on");
    expect(await status()).toBe("ok");
  });

  test("a table that was dropped and not made again is not ready, whatever text is on record", async () => {
    await deployedWith(application);
    await db.prepare('DROP TABLE "ent_application"').run();
    expect(await status()).toBe(`pending: ${MIGRATION}`);
    await record(MIGRATION, entityDdl(without("due_on")));
    expect(await status()).toBe(`mismatched: ${MIGRATION}`);
    await deploy("9005_create_table__application.sql", migrations[MIGRATION]!);
    expect(await status()).toBe("ok");
  });

  test("column names are compared without case", async () => {
    await deployedWith(without("due_on"));
    await deploy("9100_own.sql", 'ALTER TABLE "ent_application" ADD COLUMN "Due_On" TEXT;');
    expect(await status()).toBe("ok");
  });

  test("a brick's migration, or a custom one, with other content stays mismatched", async () => {
    await deployedWith(without("due_on"));
    await add("due_on");
    const brick = Object.keys(migrations).find((name) => !name.includes("_entity__"))!;
    await record(brick, `${migrations[brick]!}-- edited\n`);
    expect(await status()).toBe(`mismatched: ${brick}`);
  });
});
