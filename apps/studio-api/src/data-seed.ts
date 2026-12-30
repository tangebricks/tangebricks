// Story 14.15: the rows a seed of preview data asks for, and the statements that add them. A request is read whole before
// anything is written, and is written whole or not at all; a row that is there already is left as it is.
import type { D1Like } from "@tangebricks/sdk";

/** Column names go into SQL text, so only plain identifiers are taken. */
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]*$/;

type Row = Record<string, unknown>;
const isObject = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);

/** The rows of each table a body names (`tables`: table to rows; `rows`: table and values), or what is wrong with it. */
export function seedRowsOf(body: { tables?: unknown; rows?: unknown }): { ok: true; tables: Map<string, Row[]> } | { ok: false; message: string } {
  const invalid = (message: string) => ({ ok: false as const, message });
  if (body.tables !== undefined && body.tables !== null && !isObject(body.tables)) return invalid("tables must be an object of table names and lists of rows");
  if (body.rows !== undefined && body.rows !== null && !Array.isArray(body.rows)) return invalid("rows must be a list of { table, values }");
  const tables = new Map<string, Row[]>();
  const add = (table: string, row: unknown, where: string): string | null => {
    if (!isObject(row) || Object.keys(row).length === 0) return `${where} must be an object of column names and values`;
    const column = Object.keys(row).find((name) => !COLUMN.test(name));
    if (column !== undefined) return `${where} has a column name that can't be used: ${JSON.stringify(column.slice(0, 64))}`;
    tables.set(table, [...(tables.get(table) ?? []), row]);
    return null;
  };
  for (const [table, rows] of Object.entries((body.tables as Row | null | undefined) ?? {})) {
    if (!Array.isArray(rows)) return invalid(`tables.${table} must be a list of rows`);
    if (!tables.has(table)) tables.set(table, []);
    for (const [index, row] of rows.entries()) {
      const wrong = add(table, row, `tables.${table}[${index}]`);
      if (wrong) return invalid(wrong);
    }
  }
  for (const [index, item] of ((body.rows as unknown[] | null | undefined) ?? []).entries()) {
    if (!isObject(item) || typeof item.table !== "string") return invalid(`rows[${index}] must be { table, values }`);
    const wrong = add(item.table, item.values, `rows[${index}].values`);
    if (wrong) return invalid(wrong);
  }
  return { ok: true, tables };
}

function stored(value: unknown): unknown {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value ?? null;
}

/** Adds the rows in one batch. `invalid` is what the database said about a row it does not take: then none is added. */
export async function addSeedRows(db: D1Like, tables: ReadonlyMap<string, Row[]>): Promise<{ added: Record<string, number> } | { invalid: string }> {
  const writes = [...tables].flatMap(([table, rows]) =>
    rows.map((row) => {
      const columns = Object.keys(row);
      const names = columns.map((name) => `"${name}"`).join(", ");
      const values = columns.map((_, index) => `?${index + 1}`).join(", ");
      const sql = `INSERT INTO "${table}" (${names}) VALUES (${values}) ON CONFLICT("id") DO NOTHING`;
      return { table, statement: db.prepare(sql).bind(...columns.map((name) => stored(row[name]))) };
    }),
  );
  const added: Record<string, number> = Object.fromEntries([...tables.keys()].map((table) => [table, 0]));
  if (writes.length === 0) return { added };
  try {
    const results = await db.batch(writes.map((write) => write.statement));
    for (const [index, { table }] of writes.entries()) added[table]! += results[index]?.meta?.changes ?? 0;
    return { added };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The schema or a constraint refuses a row. Anything else is no fault of the request.
    const refused = /has no column named|no such column|constraint failed|datatype mismatch|variables/i.exec(message);
    if (!refused) throw error;
    return { invalid: message.replace(/^D1_ERROR:\s*/, "").slice(0, 300) };
  }
}
