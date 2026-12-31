// Story 14.15: what is saved in an environment's deployed state outside the record of a deploy. Each write sets only what it is
// about, on the row as it is by then: a deploy that ended since the state was read keeps its versions and secret hashes.
import type { D1Like } from "@tangebricks/sdk";
import type { ProjectEnvironmentTargetRecord } from "../security/token-vault.ts";
import type { PersistedDeployedState } from "./deployed-state.ts";
import { CLAIM_IS_OURS } from "./environment-claim.ts";
import type { EnvironmentClaim } from "./environment-claim.ts";

/** The environment as it was read before the work began: its project, organization, name and account. */
export type EnvironmentRead = Pick<ProjectEnvironmentTargetRecord, "projectId" | "orgId" | "envName" | "target" | "accountName">;

/** The row still is that environment: of the same organization, and still connected to the same account. */
export const SAME_ENVIRONMENT = "project_id = ? AND env_name = ? AND org_id = ? AND account_id = ?";
export const sameEnvironment = (e: EnvironmentRead): string[] => [e.projectId, e.envName, e.orgId, e.target.accountId];

/** Saves the custom migrations that wait for the next deploy. False when the environment was removed or connected to another account meanwhile. */
export async function savePendingMigrations(
  db: D1Like,
  environment: EnvironmentRead,
  pending: NonNullable<PersistedDeployedState["pendingCustomMigrations"]>,
): Promise<boolean> {
  const write = await db
    .prepare(
      `UPDATE project_environments SET deployed_state_json = json_set(COALESCE(deployed_state_json, '{}'), '$.pendingCustomMigrations', json(?)), updated_at = ?
       WHERE ${SAME_ENVIRONMENT}`,
    )
    .bind(JSON.stringify(pending), new Date().toISOString(), ...sameEnvironment(environment))
    .run();
  return write.meta?.changes !== 0;
}

/**
 * Saves the migrations a rollback's review read from the database, and that its state is known again. False when the state is not
 * the unknown one from `since` any more: something else was recorded meanwhile, and this reading may be older.
 */
export async function saveReconciled(
  db: D1Like,
  environment: EnvironmentRead,
  since: string,
  { appliedMigrations, appliedMigrationSql }: PersistedDeployedState,
): Promise<boolean> {
  const write = await db
    .prepare(
      `UPDATE project_environments SET deployed_state_json = json_remove(
         json_set(deployed_state_json, '$.appliedMigrations', json(?), '$.appliedMigrationSql', json(?)), '$.dataStateUnknown'), updated_at = ?
       WHERE ${SAME_ENVIRONMENT} AND json_extract(deployed_state_json, '$.dataStateUnknown.since') = ?`,
    )
    .bind(JSON.stringify(appliedMigrations ?? []), JSON.stringify(appliedMigrationSql ?? {}), new Date().toISOString(), ...sameEnvironment(environment), since)
    .run();
  return write.meta?.changes !== 0;
}

/**
 * Keeps the SQL of the field changes and custom migrations a deploy is about to run. If it fails after they ran, nothing else
 * says what they did, and a rollback's review could not tell whether they only add. The record of a deploy that passes takes its place.
 */
export async function noteMigrations(
  db: D1Like,
  environment: EnvironmentRead,
  migrations: ReadonlyArray<{ name: string; sql: string }>,
  claim: EnvironmentClaim,
): Promise<void> {
  if (migrations.length === 0) return;
  await db
    .prepare(
      `UPDATE project_environments
       SET deployed_state_json = json_set(deployed_state_json, '$.fieldChangesTried', json_patch(COALESCE(json_extract(deployed_state_json, '$.fieldChangesTried'), '{}'), ?))
       WHERE ${SAME_ENVIRONMENT} AND ${CLAIM_IS_OURS} AND deployed_state_json IS NOT NULL`,
    )
    .bind(JSON.stringify(Object.fromEntries(migrations.map((m) => [m.name, m.sql]))), ...sameEnvironment(environment), ...claim.ours())
    .run();
}

const WAITING = "COALESCE(json_extract(deployed_state_json, '$.pendingCustomMigrations'), '[]')";

/**
 * The value a deploy or rollback records as the state. Custom migrations that were planned while it ran are not among those it
 * read, so they go on waiting. Its binds are `recordedStateBinds`.
 */
export const RECORDED_STATE = `CASE WHEN ${WAITING} = ? THEN ? ELSE json_set(?, '$.pendingCustomMigrations', json(${WAITING})) END`;
export function recordedStateBinds(state: string, read: ProjectEnvironmentTargetRecord["deployedState"]): string[] {
  return [JSON.stringify((read as PersistedDeployedState | null)?.pendingCustomMigrations ?? []), state, state];
}
