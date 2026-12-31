// Story 14.51: a changed rule of a field (its values, length, bounds, currencies, or whether it is required) and the table that
// is there. Where the database is stricter than the app, its column gets a wider rule (field-rules.ts); where the app is
// stricter, the database stays as it is, so that no row is lost or stops being usable, and the plan says so.
import { EntityDefinitionSchema, toSdkEntity } from "@tangebricks/blueprint";
import { columnDefinitions, fieldColumns, tableName } from "@tangebricks/sdk";
import { columnRule, finishSql, restoreSql, stricter, temporary, widenSql, widerRule } from "../../../../packages/deploy/src/field-rules.ts";
import type { ColumnRule, SetAside } from "../../../../packages/deploy/src/field-rules.ts";
import { migrationKey } from "../../../../packages/deploy/src/migration-key.ts";
import { mentions, runOnTables } from "../../../../packages/deploy/src/table-columns.ts";
import type { Columns, TableColumns } from "../../../../packages/deploy/src/table-columns.ts";

type Field = { name: string; type: string; required?: boolean };

/** D1 allows this many columns in a table. */
const MAX_COLUMNS = 100;

/** The field with every rule filled in, for the record of a deploy: the next plan compares with it. */
export function withRules<T extends Field>(field: T): T {
  const declared = EntityDefinitionSchema.safeParse({ name: "entity", workspaceScoped: true, fields: [field] });
  if (!declared.success) return field;
  const { type: _type, ...rules } = toSdkEntity(declared.data).fields[0]!;
  return { ...rules, name: field.name, type: field.type } as unknown as T;
}

/** The field's columns with the rule the app keeps for each; null when the declaration can't be read. */
function appRules(field: Field | undefined): Array<{ column: string; rule: ColumnRule }> | null {
  const declared = field && EntityDefinitionSchema.safeParse({ name: "entity", workspaceScoped: true, fields: [field] });
  if (!declared?.success) return null;
  const sdk = toSdkEntity(declared.data).fields[0]!;
  const definitions = columnDefinitions(sdk);
  return fieldColumns(sdk).map((column, i) => ({ column, rule: { ...columnRule(definitions[i]!), notNull: sdk.required } }));
}

/** What the last deploy's app kept to. A record from before 14.51 has no lengths, values or bounds: then not known. */
function recordedRules(field: Field | undefined) {
  const incomplete =
    field &&
    (/^(text|longtext|string|json|datetime)$/.test(field.type) ? !("maxLength" in field) : field.type === "number" && !("min" in field || "max" in field));
  return incomplete ? null : appRules(field);
}

/** What a try that stopped half-way set aside and did not bring back. */
function lostObjects(p: { tables: TableColumns; tried: ReadonlyArray<readonly [string, string]>; entity: string; field: Field }): SetAside[] {
  const own = new RegExp(`^widen_column__${p.entity}_${p.field.name}(?:\\.\\d+)?\\.sql$`);
  const made: TableColumns = new Map();
  for (const [name, sql] of p.tried) if (own.test(migrationKey(name))) runOnTables(made, sql);
  return [...(made.objects ?? [])].filter(([key]) => !p.tables.objects?.has(key)).map(([, o]) => ({ ...o, lost: true }));
}

/** Whether a trigger relies on how many columns the table has and in which order: a widened one goes to the end. */
const countsColumns = (sql: string, table: string) =>
  mentions(sql, table) &&
  (/(?:\bSELECT|,)\s*(?:"?\w+"?\.)?\*/i.test(sql) || new RegExp(`\\bINTO\\s+["\`[]?${table}["\`\\]]?\\s+(?:VALUES|SELECT)\\b`, "i").test(sql));

export function ruleChanges(p: {
  /** The tables as they are when this runs; they follow what it does. */
  tables: TableColumns;
  /** Name and SQL of the field changes that a deploy began and that are not known to have run. */
  tried: ReadonlyArray<readonly [string, string]>;
  entity: string;
  field: Field;
  recorded: Field | undefined;
}): { sql: string[]; note?: string } {
  const table = tableName({ name: p.entity });
  const key = table.toLowerCase();
  const wanted = appRules(p.field);
  const there = () => p.tables.get(key) ?? (new Map() as Columns);
  const has = (column: string) => there().has(column.toLowerCase());
  if (!wanted) return { sql: [] };
  const names = wanted.map((w) => w.column);
  const sql: string[] = [];
  const run = (text: string) => {
    sql.push(text);
    runOnTables(p.tables, text);
  };

  const reads = (text: string) => names.some((n) => mentions(text, n));
  // Every deployed app's database has the view of its run log. It reads no entity, and it is not on Studio's record.
  const objects = [...(p.tables.objects?.values() ?? [])].filter((o) => o.name !== "px_steps");
  // SQLite checks every view when a column goes, and a view may read the table through another one: all of them are set aside.
  // So is what fires on the table or a view, or reads one: a trigger must not run for the copy.
  const read = [table, ...objects.filter((o) => o.kind === "VIEW").map((o) => o.name)];
  const isAside = (o: (typeof objects)[number]) =>
    o.kind === "INDEX" ? o.table === key && reads(o.sql) : o.kind === "VIEW" || o.table === key || read.some((name) => mentions(o.sql, name));
  const aside: SetAside[] = objects.filter(isAside);
  aside.push(...lostObjects(p));
  const leftOver = names.map(temporary).filter(has);
  if (names.some((n) => !has(n) && has(temporary(n)))) {
    const held = names.filter((n) => has(temporary(n)));
    run(finishSql(table, p.field.name, held, held.filter(has), aside));
    // The rule may have changed again since that try.
    const next = ruleChanges(p);
    return { ...next, sql: [...sql, ...next.sql] };
  }
  const restore = () => {
    if (aside.some((o) => o.lost))
      run(
        restoreSql(
          table,
          p.field.name,
          aside.filter((o) => o.lost),
        ),
      );
  };
  // A column that isn't there is added elsewhere.
  if (!names.every(has)) return { sql };

  const database = names.map((n) => {
    const definition = there().get(n.toLowerCase())?.sql;
    return definition === undefined ? null : columnRule(definition);
  });
  if (database.some((rule) => rule === null)) return { sql };
  const rules = database as ColumnRule[];
  const before = recordedRules(p.recorded)?.map((r) => r.rule);
  const what = `"${p.field.name}" of "${p.entity}"`;
  const narrower = wanted.some(({ rule }, i) => stricter(rule, before?.[i] ?? rules[i]!) && rules[i]!.accepts.kind !== "other");
  const note = narrower ? `The new rule of ${what} counts for what is saved from now on. The rows that are there are not changed.` : undefined;
  const tooStrict = rules.some((rule, i) => stricter(rule, wanted[i]!.rule));
  if (!tooStrict) {
    restore();
    return { sql, ...(note ? { note } : {}) };
  }

  const wider = rules.map((rule, i) => widerRule(rule, wanted[i]!.rule));
  const mine = new Set([...names, ...names.map(temporary)].map((n) => n.toLowerCase()));
  const others = [...[...there()].filter(([n]) => !mine.has(n)).map(([, c]) => c.sql ?? ""), ...(there().constraints ?? [])];
  const movable =
    wider.every((rule) => rule !== null && (names.length === 1 || rule.default === undefined)) &&
    !others.some(reads) &&
    !aside.some((o) => o.kind === "TRIGGER" && countsColumns(o.sql, table)) &&
    there().size - leftOver.length + names.length <= MAX_COLUMNS;
  if (movable) {
    run(widenSql(table, p.field.name, names.map((column, i) => ({ column, rule: wider[i]! })), aside, leftOver)); // prettier-ignore
    return { sql, ...(note ? { note } : {}) };
  }
  restore();
  // A CHECK of the person's own may well take everything the app does: said only with the change that raises the question.
  const known = rules.some((rule, i) => (rule.accepts.kind === "other" ? rule.notNull && !wanted[i]!.rule.notNull : stricter(rule, wanted[i]!.rule)));
  const changed = before === undefined || JSON.stringify(before) !== JSON.stringify(wanted.map((w) => w.rule));
  if (!known && !changed) return { sql };
  return {
    sql,
    note: `The database may still refuse new values of ${what}: a custom migration changed its table or added something that reads it, so Studio leaves the column's rule as it is. Change it with a migration of your own.`,
  };
}
