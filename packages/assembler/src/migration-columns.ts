// Story 14.17: the columns a brick's migrations leave behind, so a manifest's privacy rule can only leave out of an export
// a column that exists. Used by assemble() and by catalog conformance (scripts/check-manifests.ts).
import { splitStatements } from "@tangebricks/sdk";
import { cleanSqlIdentifier, parseCreateTableColumns } from "./migration-lint.ts";
import type { PrivacyTableDefinition } from "./schemas.ts";

/** Each table's column names, spelt as the migrations spell them (an exported row's keys), after every migration ran in order. */
export function columnsOf(migrations: readonly string[]): Map<string, Set<string>> {
  const tables = new Map<string, Set<string>>();
  for (const sql of migrations)
    for (const statement of splitStatements(sql)) {
      const created = parseCreateTableColumns(statement);
      if (created) {
        if (!tables.has(created.tableName)) tables.set(created.tableName, new Set(Object.keys(created.columns)));
        continue;
      }
      const dropped = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([^\s;]+)/i.exec(statement);
      if (dropped) {
        tables.delete(cleanSqlIdentifier(dropped[1]!));
        continue;
      }
      const altered = /^ALTER\s+TABLE\s+([^\s]+)\s+([\s\S]+)$/i.exec(statement);
      const name = altered && cleanSqlIdentifier(altered[1]!);
      const columns = name ? tables.get(name) : undefined;
      if (!altered || !name || !columns) continue;
      const change = altered[2]!;
      const renamedTable = /^RENAME\s+TO\s+([^\s;]+)/i.exec(change);
      const renamed = /^RENAME\s+(?:COLUMN\s+)?([^\s]+)\s+TO\s+([^\s;]+)/i.exec(change);
      const added = /^ADD\s+(?:COLUMN\s+)?([^\s;]+)/i.exec(change);
      const removed = /^DROP\s+(?:COLUMN\s+)?([^\s;]+)/i.exec(change);
      if (renamedTable) {
        tables.delete(name);
        tables.set(cleanSqlIdentifier(renamedTable[1]!), columns);
      } else if (renamed) {
        columns.delete(cleanSqlIdentifier(renamed[1]!));
        columns.add(cleanSqlIdentifier(renamed[2]!));
      } else if (added) columns.add(cleanSqlIdentifier(added[1]!));
      else if (removed) columns.delete(cleanSqlIdentifier(removed[1]!));
    }
  return tables;
}

/** One problem per `exportOmit` column that the brick's own migrations do not create. */
export function unknownOmittedColumns(rules: Readonly<Record<string, PrivacyTableDefinition>> | undefined, migrations: readonly string[]): string[] {
  const omitting = Object.entries(rules ?? {}).filter(([, rule]) => rule.exportOmit);
  if (omitting.length === 0) return [];
  const tables = columnsOf(migrations);
  return omitting.flatMap(([table, rule]) =>
    rule
      .exportOmit!.filter(({ column }) => !tables.get(table)?.has(column))
      .map(({ column }) => `privacy table "${table}" leaves column "${column}" out of the export, but its migrations create no such column`),
  );
}
