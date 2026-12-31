import { splitStatements } from "@tangebricks/sdk";
import { GRAPH_TABLE, LATENCY_TABLE, TELEMETRY_MIGRATION } from "./worker/graph-run.ts";

// Story 11.26: the SQL a Studio deploy sends to the environment's D1 database over the REST /query endpoint, built as whole
// statement lists so one deploy sends few batches: every pending migration in one, the stored graphs and schedule rows in one
// more, and the deploy-state record last on its own (after the deploy's step is recorded). A batch is one /query call (one
// subrequest), however many statements it holds; a write over BATCH_LIMITS is split into several, in order.
//
// Atomicity. Cloudflare documents the Workers binding's db.batch() as one transaction (none of it applies when a statement
// fails); the REST /query page only says a batch is "executed as a batch" and does not promise a transaction. So each batch is
// ordered to be safe either way: each migration's ledger row follows that migration's own statements. As one transaction, a
// failing statement leaves nothing of its batch applied. If the REST batch ever stopped at the failing statement without
// rolling back, what is left is the migrations before it, each with its ledger row, which is what the old one-call-per-migration
// loop left; the deploy-state record is then not written, so the next deploy writes again. A set split over several batches is
// all-or-nothing per batch only: a failing batch leaves the batches before it applied, each migration with its ledger row.

// Old internal name, kept: renaming would break deployed apps.
export const MIGRATIONS_TABLE = "_projectx_migrations"; // same as provisioner/deploy.ts (not imported: that module is Node-side)
export const STUDIO_STATE_TABLE = "_projectx_studio_state";

const BOOKKEEPING_SQL = [
  `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ${STUDIO_STATE_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`,
];
/** The deploy's own tables (the graph rows the deployed GraphRunner reads, its scratch table, the runtime's telemetry tables). Not project migrations, so not recorded as such. */
const PLATFORM_TABLES_SQL = [
  `CREATE TABLE IF NOT EXISTS ${GRAPH_TABLE} (workspace_id TEXT NOT NULL, id TEXT NOT NULL, graph TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (workspace_id, id))`,
  `CREATE TABLE IF NOT EXISTS ${LATENCY_TABLE} (id TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  ...splitStatements(TELEMETRY_MIGRATION.sql),
];
/** The tables, and the indexes, triggers and views (those made by a constraint have no SQL). */
export const LIST_TABLES_SQL = "SELECT type, name, sql FROM sqlite_master WHERE type = 'table' OR sql IS NOT NULL ORDER BY type = 'table', name";

export interface D1Statement {
  sql: string;
  params?: unknown[];
}

export interface DeployMigration {
  name: string;
  sql: string;
  sha256: string;
}

export interface DeployRecords {
  /** Stored graph rows: [workspaceId, graphId, graphJson]. */
  graphs?: ReadonlyArray<{ workspaceId: string; graphId: string; graphJson: string }>;
  schedules?: Array<Record<string, unknown>>;
  /** The deploy-state record (the hashes the next plan reads). */
  state?: { buildHash?: string; codeHash?: string; graphHash?: string };
}

const sql = (statements: readonly string[]): D1Statement[] => statements.map((s) => ({ sql: s }));

const upsertState = (key: string, value: string, at: string): D1Statement => ({
  sql: `INSERT INTO ${STUDIO_STATE_TABLE} (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  params: [key, value, at],
});

const upsertGraph = (workspaceId: string, graphId: string, graphJson: string, at: string): D1Statement => ({
  sql: `INSERT INTO ${GRAPH_TABLE} (workspace_id, id, graph, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(workspace_id, id) DO UPDATE SET graph = excluded.graph, updated_at = excluded.updated_at`,
  params: [workspaceId, graphId, graphJson, at],
});

/** A new database's tables, then the table list (read in the same call, so creating a database costs one /query). */
export const bootstrapBatch = (): D1Statement[] => [...sql([...BOOKKEEPING_SQL, ...PLATFORM_TABLES_SQL]), { sql: LIST_TABLES_SQL }];

/**
 * The most one /query batch carries: statements and bytes (SQL text plus bound values). Cloudflare documents no batch
 * limit for the REST endpoint; these are kept well under its per-statement and request-body limits. A larger write is split
 * into several batches, sent in order; a group (one migration and its ledger row) is never split across batches.
 */
export const BATCH_LIMITS = { statements: 50, bytes: 256 * 1024 };

const sizeOf = (s: D1Statement) => s.sql.length + (s.params ? JSON.stringify(s.params).length : 0);

/**
 * Packs groups into batches in order, each batch starting with `prelude` (the CREATE TABLE IF NOT EXISTS it needs). A group
 * larger than the limits on its own goes alone, whole. Atomicity, then, holds per batch: when a write is split, a failing
 * batch leaves the batches before it applied (each migration still with its ledger row).
 */
export function packBatches(prelude: readonly D1Statement[], groups: ReadonlyArray<readonly D1Statement[]>, limits = BATCH_LIMITS): D1Statement[][] {
  const out: D1Statement[][] = [];
  const preludeBytes = prelude.reduce((n, s) => n + sizeOf(s), 0);
  let batch: D1Statement[] = [];
  let count = 0;
  let bytes = 0;
  for (const group of groups) {
    const groupBytes = group.reduce((n, s) => n + sizeOf(s), 0);
    if (count > 0 && (prelude.length + count + group.length > limits.statements || preludeBytes + bytes + groupBytes > limits.bytes)) {
      out.push([...prelude, ...batch]);
      batch = [];
      count = 0;
      bytes = 0;
    }
    batch.push(...group);
    count += group.length;
    bytes += groupBytes;
  }
  if (count > 0) out.push([...prelude, ...batch]);
  return out;
}

/** The pending migrations as few batches as the limits allow (usually one), each migration followed by its ledger row. */
export function migrationsBatches(migrations: readonly DeployMigration[], at: string, limits = BATCH_LIMITS): D1Statement[][] {
  const groups = migrations.map((m) => [
    ...sql(splitStatements(m.sql)),
    { sql: `INSERT INTO ${MIGRATIONS_TABLE} (name, sha256, applied_at) VALUES (?, ?, ?)`, params: [m.name, m.sha256, at] },
  ]);
  return packBatches(sql(BOOKKEEPING_SQL), groups, limits);
}

/** The stored graphs, the schedule rows and the deploy-state record as few batches as the limits allow, the record last. */
export function deployRecordsBatches(records: DeployRecords, at: string, limits = BATCH_LIMITS): D1Statement[][] {
  const graphs = records.graphs ?? [];
  const state = records.state ?? {};
  const stateWrites = (["buildHash", "codeHash", "graphHash"] as const)
    .filter((k) => state[k] !== undefined)
    .map((k) => upsertState(k === "buildHash" ? "build_hash" : k === "codeHash" ? "code_hash" : "graph_hash", state[k]!, at));
  const groups = [
    ...graphs.map((g) => [upsertGraph(g.workspaceId, g.graphId, g.graphJson, at)]),
    ...(records.schedules ? [[upsertState("schedules", JSON.stringify(records.schedules), at)]] : []),
    ...(stateWrites.length > 0 ? [stateWrites] : []),
  ];
  const prelude = [...(graphs.length > 0 ? sql([PLATFORM_TABLES_SQL[0]!]) : []), ...(records.schedules || stateWrites.length > 0 ? sql(BOOKKEEPING_SQL) : [])];
  return packBatches(prelude, groups, limits);
}

/** The batched writes a control plane may offer (the HTTP client does); without them a deploy writes item by item. */
export interface D1BatchWriter {
  /** Every pending migration in one /query call, or a few when over the batch limits (see migrationsBatches). */
  applyDatabaseMigrations(accountId: string, token: string, databaseId: string, migrations: readonly DeployMigration[]): Promise<void>;
  /** The stored graphs, schedule rows and deploy-state record in one /query call, or a few (see deployRecordsBatches). */
  writeDeployRecords(accountId: string, token: string, databaseId: string, records: DeployRecords): Promise<void>;
}
