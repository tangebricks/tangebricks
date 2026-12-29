import type { D1BatchWriter, DeployMigration, DeployRecords } from "./d1-deploy-sql.ts";
import type { CloudflareApiClient } from "./target/control-plane.ts";

// Story 11.26: the BYOC apply's writes to the environment's database, sent as few calls as the control plane allows. The HTTP
// client batches (one /query for every pending migration, one for the graphs, schedule rows and deploy-state record); a control
// plane without batched writes (the in-memory fake) gets the same writes item by item, as before.

type DeployClient = CloudflareApiClient & Partial<D1BatchWriter>;

interface Where {
  accountId: string;
  token: string;
  databaseId: string;
}

/** Applies the pending migrations, in order: one batch when the client batches (a failing one leaves none applied). */
export async function applyPendingMigrations(client: DeployClient, where: Where, migrations: readonly DeployMigration[]): Promise<void> {
  if (migrations.length === 0) return;
  if (client.applyDatabaseMigrations) return client.applyDatabaseMigrations(where.accountId, where.token, where.databaseId, migrations);
  for (const m of migrations) await client.applyDatabaseMigration(where.accountId, where.token, where.databaseId, m);
}

/** Writes the stored graphs, the schedule rows and the deploy-state record: one batch when the client batches, state last. */
export async function writeDeployRecords(
  client: DeployClient,
  where: Where & { scriptName: string; databaseName: string },
  records: DeployRecords,
): Promise<void> {
  const schedules = records.schedules && client.putScheduleRows ? records.schedules : undefined;
  const state = client.recordDeployState ? records.state : undefined;
  const writes: DeployRecords = { ...(records.graphs ? { graphs: records.graphs } : {}), ...(schedules ? { schedules } : {}), ...(state ? { state } : {}) };
  if (client.writeDeployRecords) return client.writeDeployRecords(where.accountId, where.token, where.databaseId, writes);
  for (const g of writes.graphs ?? []) await client.putStoredGraph(where.accountId, where.token, where.databaseId, g.workspaceId, g.graphId, g.graphJson);
  if (writes.schedules) await client.putScheduleRows!(where.accountId, where.token, where.databaseId, writes.schedules);
  if (writes.state) await client.recordDeployState!(where.accountId, where.token, where.scriptName, where.databaseName, writes.state);
}

/**
 * Story 11.26: the secrets an upload carries as secret_text bindings. Story 4.8 carried the ones the Worker lacks; a held
 * secret whose value changed (`changed`, named by the caller, who keeps the value hashes) now rides on the same upload instead
 * of one secret put each. Secrets the upload does not carry keep their values (the upload keeps secret bindings by type).
 */
export function carriedUploadSecrets(
  uploadSecrets: Record<string, string> | undefined,
  held: ReadonlySet<string>,
  changed: readonly string[] | undefined,
): Array<[string, string]> {
  const changedSet = new Set(changed ?? []);
  return Object.entries(uploadSecrets ?? {}).filter(([name]) => !held.has(name) || changedSet.has(name));
}

/** The schedule rows a deploy stores: a bare cron expression becomes a numbered active row. */
export const scheduleRowsOf = (schedules: ReadonlyArray<string | Record<string, unknown>>): Array<Record<string, unknown>> =>
  schedules.map((s, idx) => (typeof s === "string" ? { id: `sched_${idx + 1}`, cron_expression: s, active: 1 } : s));
