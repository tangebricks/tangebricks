// Story 16.2: the parts of Studio's schema step (`ensureStudioD1Schema`, blueprint-do.ts) that keep it off the request path.
//
// Every D1 statement sent on its own is a network round trip, and the whole step used to run two to six times per request.
// Now an isolate remembers what the schema of a database looked like when it last passed the step, and each request
// compares that with the schema as it is now: one small read, sent in the same batch as the request's own first read
// when there is one. A new, half-migrated or restored database does not match, so it gets the whole step at once, as before.
// (Parts of the step that already ran once per isolate still do: the telemetry tables, the sandbox step times and the purge
// markers. If a restore takes those away under a running isolate, the next isolate puts them back.)
//
// Nothing else is remembered between requests: no session, role, membership, token or project.
import { AsyncLocalStorage } from "node:async_hooks";
import type { D1Like, D1Result, D1Statement } from "@tangebricks/sdk";

/** The schema each database had after its last complete step, by binding object, so two databases never share an answer. */
const checkedSchemas = new WeakMap<object, string>();

/** The databases the current request has already compared; within one request the step is not asked for again. */
const requestChecks = new AsyncLocalStorage<WeakSet<object>>();

/** Middleware: one schema comparison per request. Outside it (a Durable Object, a script) every call compares. */
export function oneSchemaCheckPerRequest(_c: unknown, next: () => Promise<void>): Promise<void> {
  return requestChecks.run(new WeakSet(), next);
}

/**
 * Changes whenever a table, index, trigger or column is added, dropped or made again: how many there are, how long their
 * SQL is, and in what order and where they were made.
 */
const SCHEMA_SHAPE_SQL =
  "SELECT COUNT(*) AS n, TOTAL(LENGTH(sql)) AS size, TOTAL(LENGTH(sql) * rowid) AS placed, TOTAL(LENGTH(name) * rowid) AS named, TOTAL(rootpage) AS pages FROM sqlite_master";

function shapeOf(result: D1Result | undefined): string {
  return JSON.stringify(result?.results?.[0] ?? null);
}

function passed(db: D1Like, shape: string): boolean {
  if (checkedSchemas.get(db as object) !== shape) return false;
  requestChecks.getStore()?.add(db as object);
  return true;
}

/** Whether `db` still has the schema it had when this isolate last completed the step on it. */
export async function isStudioSchemaCurrent(db: D1Like): Promise<boolean> {
  if (requestChecks.getStore()?.has(db as object)) return true;
  if (!checkedSchemas.has(db as object)) return false;
  return passed(db, shapeOf(await db.prepare(SCHEMA_SHAPE_SQL).all()));
}

/** Call only when every part of the step succeeded; otherwise the database is not remembered and the next call runs it again. */
export async function rememberStudioSchema(db: D1Like): Promise<void> {
  checkedSchemas.set(db as object, shapeOf(await db.prepare(SCHEMA_SHAPE_SQL).all()));
  requestChecks.getStore()?.add(db as object);
}

/**
 * The first row of a read, with the schema comparison in the same round trip. When the schema is not the remembered one
 * (or the read fails because a table is missing), what was read is thrown away, `ensureSchema` runs, and it is read again.
 */
export async function firstRowOnCurrentSchema<T>(db: D1Like, ensureSchema: (db: D1Like) => Promise<void>, read: D1Statement): Promise<T | null> {
  if (checkedSchemas.has(db as object) && !requestChecks.getStore()?.has(db as object)) {
    const answers = await db.batch([db.prepare(SCHEMA_SHAPE_SQL), read]).catch(() => null);
    if (answers && passed(db, shapeOf(answers[0]))) return (answers[1]?.results?.[0] as T | undefined) ?? null;
  }
  await ensureSchema(db);
  return read.first<T>();
}

function errorText(error: unknown): string {
  return error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? "")}` : String(error);
}

export interface AddedColumn {
  table: string;
  column: string;
  type: string;
}

/**
 * Columns added to tables that older databases made without them. The table shapes are read in one round trip and only a
 * missing column is altered in; if that read fails, every column is tried, and a duplicate-column error means it is there.
 * Returns whether all of them are present. Any other failure is logged and reported as false, never thrown.
 */
export async function addMissingColumns(db: D1Like, columns: readonly AddedColumn[]): Promise<boolean> {
  const tables = [...new Set(columns.map((c) => c.table))];
  const present = new Set<string>();
  try {
    const shapes = await db.batch(tables.map((table) => db.prepare(`PRAGMA table_info(${table})`)));
    tables.forEach((table, i) => {
      for (const row of (shapes[i]?.results ?? []) as Array<{ name: string }>) present.add(`${table}.${row.name}`);
    });
  } catch {
    present.clear();
  }
  let allPresent = true;
  for (const { table, column, type } of columns) {
    if (present.has(`${table}.${column}`)) continue;
    try {
      await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
    } catch (error) {
      if (/duplicate column/i.test(errorText(error))) continue; // another isolate added it first
      allPresent = false;
      console.error(`${table}.${column} column not added:`, error instanceof Error ? error.message : error);
    }
  }
  return allPresent;
}
