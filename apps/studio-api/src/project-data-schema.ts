import { splitStatements } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";

// Story 11.25: the path that applies a project's data schema (the app's migrations, as describeProjectEnvironmentData lists
// them) to its test store, inside the test store's Durable Object. Each schema entry runs once per store and is recorded
// there by its content hash, so a migration that is not idempotent (a column rename, a data update) never runs twice; a
// failure is an error with a code, never swallowed. A preview store is migrated through its sandbox platform's ledger
// instead (project-data-store.ts), the one its deploys write.

/** The table in a project data store that records which schema entries have been applied. */
export const SCHEMA_APPLIED_TABLE = "_px_schema_applied";

export class ProjectDataSchemaError extends Error {
  readonly code = "DATA_SCHEMA_APPLY_FAILED";
  constructor(message: string) {
    super(message);
    this.name = "ProjectDataSchemaError";
  }
  /** Studio's app.onError answers it as 422 with its code. */
  getResponse(): Response {
    return Response.json({ error: { code: this.code, message: `The project's data tables could not be created. ${this.message}` } }, { status: 422 });
  }
}

/** A project data store that cannot be used, with its code and status (Studio's app.onError answers it as is). */
export class ProjectDataStoreError extends Error {
  readonly code: "TEST_STORE_ID_TAKEN" | "PROJECT_STATE_UNAVAILABLE";
  readonly status: 409 | 503;
  constructor(code: "TEST_STORE_ID_TAKEN" | "PROJECT_STATE_UNAVAILABLE", status: 409 | 503, message: string) {
    super(message);
    this.name = "ProjectDataStoreError";
    this.code = code;
    this.status = status;
  }
  getResponse(): Response {
    return Response.json({ error: { code: this.code, message: this.message } }, { status: this.status });
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A hash of the whole schema, in order: the test store is rebuilt when it changes. */
export async function projectDataSchemaHash(schemaSql: readonly string[]): Promise<string> {
  return sha256Hex(JSON.stringify(schemaSql));
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause !== undefined ? ` (${String((error.cause as { message?: unknown })?.message ?? error.cause)})` : "";
  return `${message}${cause}`.slice(0, 500);
}

function withoutComments(statement: string): string {
  return statement
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ")
    .trim();
}

/** An entry that only creates what is missing (every statement CREATE ... IF NOT EXISTS): running it again changes nothing. */
function isCreateOnlySchemaEntry(sqlText: string): boolean {
  const statements = splitStatements(sqlText)
    .map(withoutComments)
    .filter((statement) => statement !== "");
  return statements.length > 0 && statements.every((statement) => /^CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\b/i.test(statement));
}

/**
 * Applies only the create-only entries (no record: running them again changes nothing, and every CREATE a deploy emits is
 * IF NOT EXISTS too, so neither side can trip on the other). Each entry is one batch. For a preview store whose blueprint
 * does not assemble (its deploy runs no migrations); a failure is ProjectDataSchemaError.
 */
export async function applyCreateOnlySchema(db: D1Like, schemaSql: readonly string[]): Promise<number> {
  let applied = 0;
  for (const [index, sqlText] of schemaSql.entries()) {
    if (!isCreateOnlySchemaEntry(sqlText)) continue;
    const statements = splitStatements(sqlText).filter((statement) => withoutComments(statement) !== "");
    try {
      await db.batch(statements.map((statement) => db.prepare(statement)));
    } catch (error) {
      throw new ProjectDataSchemaError(`Schema entry ${index + 1} of ${schemaSql.length} failed: ${describeError(error)}`);
    }
    applied += 1;
  }
  return applied;
}

/**
 * Applies the schema entries the store has not recorded yet, in order. Each entry runs as one batch (one transaction)
 * with its own record, so an entry that fails part way leaves nothing of itself behind and is tried whole next time; the
 * first failure throws ProjectDataSchemaError. Used for the test store only (story 11.25): a preview store's schema
 * ledger is its sandbox platform's, which its deploys write (applyPreviewDataSchema in project-data-store.ts), so no preview store
 * ever has two.
 */
export async function applyProjectDataSchema(db: D1Like, schemaSql: readonly string[]): Promise<{ applied: number }> {
  await db.prepare(`CREATE TABLE IF NOT EXISTS ${SCHEMA_APPLIED_TABLE} (hash TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`).run();
  const done = new Set(((await db.prepare(`SELECT hash FROM ${SCHEMA_APPLIED_TABLE}`).all<{ hash: string }>()).results ?? []).map((r) => r.hash));
  let applied = 0;
  for (const [index, sqlText] of schemaSql.entries()) {
    const hash = await sha256Hex(sqlText);
    if (done.has(hash)) continue;
    const statements = splitStatements(sqlText).filter((statement) => withoutComments(statement) !== "");
    const record = db.prepare(`INSERT OR IGNORE INTO ${SCHEMA_APPLIED_TABLE} (hash, applied_at) VALUES (?, ?)`).bind(hash, new Date().toISOString());
    try {
      // The entry and its record in one transaction: all of it, or none of it.
      await db.batch([...statements.map((statement) => db.prepare(statement)), record]);
    } catch (error) {
      throw new ProjectDataSchemaError(`Schema entry ${index + 1} of ${schemaSql.length} failed: ${describeError(error)}`);
    }
    done.add(hash);
    applied += 1;
  }
  return { applied };
}
