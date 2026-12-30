// Story 14.44: the migrations that bring the entity tables of a deployed app from what its database has to what ships.
//
// What the database has is read from its own tables when Studio looked at them (account-tables.ts), and from the migrations
// that ran since, in order. The entities recorded with the last deploy are not enough: after a code rollback, or a deploy that
// stopped half-way, the tables are different. Each change gets a name of its own: a migration counts as applied by its name,
// so a second "add this column" under the first one's name would never run.
import { sha256Hex } from "@tangebricks/assembler";
import { tableName } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { AppliedMigrationSet, migrationKey } from "../../../../packages/deploy/src/migration-key.ts";
import { runOnTables, tablesOf } from "../../../../packages/deploy/src/table-columns.ts";
import type { TableColumns } from "../../../../packages/deploy/src/table-columns.ts";
import type { ProvisionerMigrationItem } from "../../../../packages/deploy/src/target.ts";
import { entityAddColumnStatements } from "../entity-evolution.ts";
import type { PersistedDeployedState } from "./deployed-state.ts";

type Field = { name: string; type: string };
type EntityShape = { name: string; fields: Field[] };
type NamedMigration = ProvisionerMigrationItem & { sha256: string };

export interface EntityMigrationInput {
  /** What Studio has on record about the environment. */
  record: Pick<PersistedDeployedState, "appliedMigrations" | "appliedMigrationSql" | "entities" | "tablesRead">;
  /** The entities that ship. */
  next: EntityShape[];
  /** The migrations of the build that ships. */
  assembled: readonly ProvisionerMigrationItem[];
}

export interface FieldTypeRefusal {
  code: "FIELD_TYPE_CHANGE_UNSUPPORTED";
  message: string;
  remediation: string;
}

/** The names this module gives, without counter: kind, table and column, and which time it is. */
const GENERATED = /^((?:drop_table|drop_column|add_column|create_table)__.+?)(?:\.(\d+))?\.sql$/;
/** The columns every entity's table has besides its fields. */
const SYSTEM_COLUMNS = ["id", "workspace_id", "created_at", "updated_at"];
const columnsOf = (field: Field) => [field.name, ...(field.type === "money" ? [`${field.name}__currency`] : [])];
const tableOf = (entity: string) => tableName({ name: entity });

/** The tables as the database has them now, as far as the record says. */
function tablesNow({ record, next, assembled }: EntityMigrationInput): TableColumns {
  const read = record.tablesRead;
  const tables = tablesOf(read?.tables ?? {});
  const readAfter = new Set(read?.migrations ?? []);
  const entities = [...(record.entities ?? []), ...next];
  for (const name of record.appliedMigrations ?? []) {
    if (readAfter.has(name)) continue;
    const sql = record.appliedMigrationSql?.[name];
    if (sql !== undefined) {
      runOnTables(tables, sql);
      continue;
    }
    // Only the name is on record: what it did follows from the name, and a new table had the last deploy's fields.
    const key = migrationKey(name);
    const change = GENERATED.exec(key)?.[1];
    for (const entity of entities) {
      const table = tableOf(entity.name).toLowerCase();
      if ((key === `entity__${entity.name}.sql` || change === `create_table__${entity.name}`) && !tables.has(table)) {
        const recorded = record.entities?.find((e) => e.name === entity.name);
        const create = assembled.find((m) => migrationKey(m.name) === `entity__${entity.name}.sql`);
        if (recorded)
          tables.set(table, new Map([...SYSTEM_COLUMNS, ...recorded.fields.flatMap(columnsOf)].map((c) => [c.toLowerCase(), { mustBeGiven: false }])));
        else if (create) runOnTables(tables, create.sql);
      } else if (change === `drop_table__${entity.name}`) tables.delete(table);
      for (const column of entity.fields.flatMap(columnsOf)) {
        if (change === `add_column__${entity.name}_${column}`) tables.get(table)?.set(column.toLowerCase(), { mustBeGiven: false });
        else if (change === `drop_column__${entity.name}_${column}`) tables.get(table)?.delete(column.toLowerCase());
      }
    }
  }
  return tables;
}

/**
 * Names each change once. The first one keeps the name this always had, so a database that ran it does not run it again; the
 * next ones are numbered from what the database has applied, so planning or retrying the same deploy gives the same name. A
 * dot can't be part of an entity or field name.
 */
function changeNames(applied: readonly string[]): (counter: string, base: string) => string {
  const last = new Map<string, number>();
  for (const name of applied) {
    const generated = GENERATED.exec(migrationKey(name));
    if (generated) last.set(generated[1]!, Math.max(last.get(generated[1]!) ?? 0, Number(generated[2] ?? 1)));
  }
  return (counter, base) => {
    const n = (last.get(base) ?? 0) + 1;
    last.set(base, n);
    return `${counter}_${base}${n === 1 ? "" : `.${n}`}.sql`;
  };
}

/** How SQLite keeps a field: it can't change a column's type, and money is two columns that check each other. */
const storedAs = (type: string) => (type === "money" ? "money" : ["number", "integer", "boolean"].includes(type) ? "number" : "text");

function typeRefusal(entity: string, before: Field, after: Field): FieldTypeRefusal {
  return {
    code: "FIELD_TYPE_CHANGE_UNSUPPORTED",
    message: `The field "${after.name}" of "${entity}" was ${before.type} when this app was last deployed here and is ${after.type} now. The database can't change that for a table that exists. Nothing was deployed.`,
    remediation: `Set "${after.name}" back to ${before.type}, and add a field with another name for the ${after.type} values.`,
  };
}

export async function entityMigrations(
  input: EntityMigrationInput,
): Promise<{ ok: true; migrations: NamedMigration[] } | { ok: false; error: FieldTypeRefusal }> {
  const { record, next, assembled } = input;
  const tables = tablesNow(input);
  const names = record.appliedMigrations ?? [];
  const nameOf = changeNames(names);
  const applied = new AppliedMigrationSet(names);
  const recorded = new Map((record.entities ?? []).map((e) => [e.name, e]));
  const changes: Array<{ name: string; sql: string }> = [];
  const dropColumns = (entity: string, field: string, columns: string[]) =>
    changes.push({
      name: nameOf("9002", `drop_column__${entity}_${field}`),
      sql: columns.map((column) => `ALTER TABLE "${tableOf(entity)}" DROP COLUMN "${column}";`).join("\n"),
    });

  for (const entity of recorded.keys()) {
    if (next.some((e) => e.name === entity) || !tables.has(tableOf(entity).toLowerCase())) continue;
    changes.push({ name: nameOf("9001", `drop_table__${entity}`), sql: `DROP TABLE "${tableOf(entity)}";` });
  }

  for (const entity of next) {
    const columns = tables.get(tableOf(entity.name).toLowerCase());
    if (!columns) {
      // A new entity is created by the app's own migration. When that one counts as applied, the table was dropped since.
      const create = assembled.find((m) => migrationKey(m.name) === `entity__${entity.name}.sql`);
      if (create && applied.has(create.name)) changes.push({ name: nameOf("9005", `create_table__${entity.name}`), sql: create.sql });
      continue;
    }
    const has = (column: string) => columns.has(column.toLowerCase());
    const dropped = new Set<string>();
    for (const field of recorded.get(entity.name)?.fields ?? []) {
      const kept = entity.fields.find((f) => f.name === field.name);
      if (kept) {
        if (has(field.name) && storedAs(field.type) !== storedAs(kept.type)) return { ok: false, error: typeRefusal(entity.name, field, kept) };
        continue;
      }
      // The currency column's CHECK reads the amount, so it goes first.
      const there = columnsOf(field).reverse().filter(has);
      if (there.length > 0) dropColumns(entity.name, field.name, there);
      for (const column of there) dropped.add(column.toLowerCase());
    }
    // A required column that no field fills (left by a rollback or a failed deploy) makes every new row fail.
    const wanted = new Set([...SYSTEM_COLUMNS, ...entity.fields.flatMap(columnsOf)].map((c) => c.toLowerCase()));
    const leftOver = [...columns].filter(([name, c]) => c.mustBeGiven && !wanted.has(name) && !dropped.has(name)).map(([name]) => name);
    // A money field's currency column first, as above.
    for (const column of leftOver.sort((a, b) => Number(b.endsWith("__currency")) - Number(a.endsWith("__currency"))))
      dropColumns(entity.name, column, [column]);
    for (const field of entity.fields) {
      for (const { column, sql } of entityAddColumnStatements(tableOf(entity.name), field)) {
        if (!has(column)) changes.push({ name: nameOf("9004", `add_column__${entity.name}_${column}`), sql });
      }
    }
  }
  return { ok: true, migrations: await Promise.all(changes.map(async (change) => ({ ...change, sha256: await sha256Hex(change.sql) }))) };
}

/** For a preview sandbox, whose tables Studio can read: the fields and tables its entities lack. Nothing is dropped. */
export async function missingFields(db: D1Like, p: { migrations: string[]; assembled: readonly ProvisionerMigrationItem[]; next: EntityShape[] }) {
  const { results: rows = [] } = await db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name GLOB 'ent_*'")
    .all<{ name: string; sql?: string }>();
  // The in-memory sandbox of a local setup keeps no CREATE statements, and accepts any column.
  if (rows.some((r) => typeof r.sql !== "string")) return [];
  const tablesRead = { migrations: p.migrations, tables: Object.fromEntries(rows.map((r) => [r.name, r.sql!])) };
  const planned = await entityMigrations({ record: { appliedMigrations: p.migrations, tablesRead }, next: p.next, assembled: p.assembled });
  return planned.ok ? planned.migrations.filter((m) => !migrationKey(m.name).startsWith("drop_")) : [];
}
