// Story 14.44: before a deploy writes anything, the plan's field changes are compared with what the account's database has.
// Studio's record can be wrong: the environment was connected to another account, or a deploy ran and could not be recorded.
// Then nothing is deployed, the record takes over what the database says, and the person plans again.
import type { D1Like } from "@tangebricks/sdk";
import { AppliedMigrationSet } from "../../../../packages/deploy/src/migration-key.ts";
import type { CloudflareD1DatabaseState, ProvisionerMigrationItem } from "../../../../packages/deploy/src/target.ts";
import type { ProjectEnvironmentTargetRecord } from "../security/token-vault.ts";
import type { PersistedDeployedState } from "./deployed-state.ts";
import { entityMigrations } from "./entity-migrations.ts";
import type { EntityMigrationInput } from "./entity-migrations.ts";
import { StudioDeployRefusal } from "./refusal.ts";

export interface PlannedOnRecord {
  envRecord: ProjectEnvironmentTargetRecord;
  deployedState: PersistedDeployedState;
  /** What the entity migrations were planned for, and the result. */
  shipping: Pick<EntityMigrationInput, "next" | "assembled">;
  entityChanges: readonly ProvisionerMigrationItem[];
}

/** The record with what the database itself says about its migrations and tables. */
function asRead(state: PersistedDeployedState, live: CloudflareD1DatabaseState | null): PersistedDeployedState {
  const names = live?.appliedMigrations.map((m) => m.name) ?? [];
  const known = Object.entries(state.appliedMigrationSql ?? {}).filter(([name]) => names.includes(name));
  return {
    ...state,
    appliedMigrations: names,
    appliedMigrationSql: Object.fromEntries(known),
    tablesRead: { migrations: names, tables: live?.tableSql ?? {} },
  };
}

/**
 * Throws the reason to stop when the planned field changes are wrong for the account's database (`live`, null when it has
 * none). A database whose tables could not be read is not compared.
 */
export async function planMustFit(db: D1Like, plan: PlannedOnRecord, live: CloudflareD1DatabaseState | null): Promise<void> {
  if (live && !live.tableSql) return;
  const { envRecord, shipping } = plan;
  const right = await entityMigrations({ ...shipping, record: asRead(plan.deployedState, live) });
  const ran = new AppliedMigrationSet(live?.appliedMigrations.map((m) => m.name) ?? []);
  const text = (migrations: readonly ProvisionerMigrationItem[]) => JSON.stringify(migrations.map((m) => [m.name, m.sql]));
  if (right.ok && text(right.migrations) === text(plan.entityChanges.filter((m) => !ran.has(m.name)))) return;

  const where = "project_id = ? AND env_name = ? AND org_id = ? AND account_id = ?";
  const environment = [envRecord.projectId, envRecord.envName, envRecord.orgId, envRecord.target.accountId];
  const row = await db
    .prepare(`SELECT deployed_state_json FROM project_environments WHERE ${where}`)
    .bind(...environment)
    .first<{ deployed_state_json: string | null }>();
  // Only over the record that was read: another deploy may have finished meanwhile, and the next plan starts from its record.
  if (row)
    await db
      .prepare(`UPDATE project_environments SET deployed_state_json = ?, updated_at = ? WHERE ${where} AND deployed_state_json IS ?`)
      .bind(
        JSON.stringify(asRead(JSON.parse(row.deployed_state_json ?? "{}") as PersistedDeployedState, live)),
        new Date().toISOString(),
        ...environment,
        row.deployed_state_json,
      )
      .run();
  throw new StudioDeployRefusal(
    "DATABASE_NOT_AS_RECORDED",
    `The database of ${envRecord.envName} is not as Studio had it on record, so the planned field changes don't fit it. Nothing was deployed. Studio has read the database now: plan again, check the changes, then deploy.`,
    409,
  );
}
