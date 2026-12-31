/**
 * Story 14.15: what `/readyz` makes of an entity's migration. The text of its CREATE TABLE follows the declared fields, so
 * after a field change it is another one than the text that ran, while the table got its columns from ALTERs recorded
 * under names of their own. The sha256 can't tell whether such a table is right; its columns can:
 *   - every declared column is there, and no unknown one has to be given: applied;
 *   - a declared column is missing, or an unknown required one makes every insert fail: `pending`;
 *   - there is no table: `mismatched` when the recorded sha256 differs, else `pending`.
 * Only `entity__<name>.sql` of an entity in entities.json is read this way; every other migration keeps the sha256 rule.
 *
 * The rule is a few lines put in the place of others, so an app's own src/index.ts (created or ejected before) can get it
 * from the upgrade command: none of these lines is the query `eject` replaces, or the MIGRATIONS list.
 */
import { MONEY_CURRENCY_SUFFIX, tableName } from "@tangebricks/sdk";

const TABLE_PREFIX = tableName({ name: "" });
const SYSTEM_COLUMNS = ["id", "workspace_id", "created_at", "updated_at"];
// One statement for all tables: D1 allows few terms in a UNION, and each statement is a round trip.
export const COLUMNS_QUERY =
  "SELECT lower(m.name) AS tbl, lower(c.name) AS col, (c.[notnull] = 1 AND c.dflt_value IS NULL AND c.pk = 0) AS needed " +
  `FROM sqlite_master AS m JOIN pragma_table_info(m.name) AS c WHERE m.type = 'table' AND lower(substr(m.name, 1, ${TABLE_PREFIX.length})) = '${TABLE_PREFIX}'`;

interface Replacement {
  from: readonly string[];
  to: readonly string[];
}

const REPLACEMENTS: readonly Replacement[] = [
  {
    from: ["      const res = await Promise.race([query, timeout]);"],
    to: [
      `      const columnQuery = db!.prepare(${JSON.stringify(COLUMNS_QUERY)}).all<{ tbl: string; col: string; needed: number }>();`,
      "      const [res, columnRows] = await Promise.race([Promise.all([query, columnQuery]), timeout]);",
      "      // A field change alters an entity's table and leaves its CREATE TABLE unrun, so its columns decide, not the sha256.",
      "      const columns = new Map<string, Map<string, number>>();",
      "      for (const r of columnRows.results ?? []) columns.set(r.tbl, (columns.get(r.tbl) ?? new Map<string, number>()).set(r.col, r.needed));",
      '      const entityTables = new Map<string, "missing" | "incomplete" | "complete">();',
      "      for (const e of entities as ReadonlyArray<{ name: string; fields: ReadonlyArray<{ name: string; type: string }> }>) {",
      `        const has = columns.get(\`${TABLE_PREFIX}\${e.name}\`);`,
      `        const needs = new Set([...${JSON.stringify(SYSTEM_COLUMNS)}, ...e.fields.flatMap((f) => (f.type === "money" ? [f.name, \`\${f.name}${MONEY_CURRENCY_SUFFIX}\`] : [f.name]))]);`,
      "        const complete = has !== undefined && [...needs].every((c) => has.has(c)) && [...has].every(([c, needed]) => !needed || needs.has(c));",
      '        entityTables.set(`entity__${e.name}.sql`, has === undefined ? "missing" : complete ? "complete" : "incomplete");',
      "      }",
    ],
  },
  {
    from: ["        } else if (applied.get(key(m.name)) && applied.get(key(m.name)) !== m.sha256) {", "          mismatched.push(m.name);", "        }"],
    to: [
      '        } else if (entityTables.get(key(m.name)) === "incomplete") {',
      "          pending.push(m.name);",
      '        } else if (entityTables.get(key(m.name)) === "complete") {',
      "          continue;",
      "        } else if (applied.get(key(m.name)) && applied.get(key(m.name)) !== m.sha256) {",
      "          mismatched.push(m.name);",
      "        } else if (entityTables.has(key(m.name))) {",
      "          pending.push(m.name);",
      "        }",
    ],
  },
];

const ENTITIES_IMPORT = /^import entities from ["']\.\/entities\.json["'];?\r?$/m;

/**
 * A generated src/index.ts whose `/readyz` reads the entities' columns. Unchanged when the app has no entities, has these
 * lines already, or no longer has the generated ones (its own readiness check is left alone).
 */
export function withEntityReadiness(entry: string): string {
  if (!ENTITIES_IMPORT.test(entry)) return entry;
  const newline = entry.includes("\r\n") ? "\r\n" : "\n";
  let out = entry;
  for (const { from, to } of REPLACEMENTS) {
    const parts = out.split(from.join(newline));
    if (parts.length !== 2) return entry;
    out = parts.join(to.join(newline));
  }
  return out;
}
