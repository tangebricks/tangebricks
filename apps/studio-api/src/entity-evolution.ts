import { EntityDefinitionSchema, toSdkEntity } from "@tangebricks/blueprint";
import { columnDefinitions } from "@tangebricks/sdk";

// The ADD COLUMN statements a deploy plan adds when a deployed entity gains a field.

/**
 * The SDK column definitions (type and CHECK) of a date, longtext, relation or money field; null for the other types,
 * which keep their existing mapping.
 */
function sdkColumnDefinitions(field: { name: string; type: string }): string[] | null {
  if (!["date", "longtext", "relation", "money"].includes(field.type)) return null;
  const declared = EntityDefinitionSchema.safeParse({ name: "entity", workspaceScoped: true, fields: [field] });
  if (!declared.success) return null;
  try {
    return columnDefinitions(toSdkEntity(declared.data).fields[0]!);
  } catch {
    return null;
  }
}

/** One `{column, sql}` per column to add to `table` (the entity's own table, `ent_<name>`) for `field`. */
export function entityAddColumnStatements(table: string, field: { name: string; type: string }): Array<{ column: string; sql: string }> {
  // date, longtext, relation and money: the same type and CHECK a new table gets (money is two columns).
  const definitions = sdkColumnDefinitions(field);
  if (definitions)
    return definitions.map((definition) => ({
      column: /^"([^"]+)"/.exec(definition)?.[1] ?? field.name,
      sql: `ALTER TABLE "${table}" ADD COLUMN ${definition};`,
    }));
  const type = field.type === "number" ? "REAL" : field.type === "integer" || field.type === "boolean" ? "INTEGER" : "TEXT";
  return [{ column: field.name, sql: `ALTER TABLE "${table}" ADD COLUMN "${field.name}" ${type};` }];
}
