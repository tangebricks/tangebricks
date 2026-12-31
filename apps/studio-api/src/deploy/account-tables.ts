// Story 14.44: before a deploy writes anything, the plan's field changes are compared with what the account's database has.
// Studio's record can be wrong: the environment was connected to another account, or a deploy ran and could not be recorded.
// Then nothing is deployed, the record takes over what the database says, and the person plans again.
import type { D1Like } from "@tangebricks/sdk";
import { AppliedMigrationSet, migrationKey } from "../../../../packages/deploy/src/migration-key.ts";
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
  /** Everything the deploy would run, with the custom migrations. */
  allMigrations: readonly ProvisionerMigrationItem[];
  plan: { d1: { destructiveWarnings: ReadonlyArray<{ migrationName: string; kind: string }> } };
}

/** The record with what the database itself says about its migrations and tables. */
function asRead(state: PersistedDeployedState, live: CloudflareD1DatabaseState | null, planned: PlannedOnRecord["allMigrations"]): PersistedDeployedState {
  const names = live?.appliedMigrations.map((m) => m.name) ?? [];
  // The SQL of a migration that ran unrecorded, when this deploy has the same one under that name.
  const same = (live?.appliedMigrations ?? []).flatMap((m) => {
    const found = planned.find((p) => migrationKey(p.name) === migrationKey(m.name) && p.sha256 === m.sha256);
    return found ? [[m.name, found.sql] as const] : [];
  });
  const known = [...same, ...Object.entries(state.appliedMigrationSql ?? {})].filter(([name]) => names.includes(name));
  return {
    ...state,
    appliedMigrations: names,
    appliedMigrationSql: Object.fromEntries(known),
    tablesRead: { migrations: names, tables: live?.tableSql ?? {} },
  };
}

/**
 * A custom migration whose name ran in this account with other SQL would be skipped without a word. It is also taken off the
 * record, where it waits for the next deploy: under that name it can never run.
 */
async function refuseUsedNames(db: D1Like, plan: PlannedOnRecord, live: CloudflareD1DatabaseState | null): Promise<void> {
  const onRecord = new AppliedMigrationSet(Object.keys(plan.deployedState.appliedMigrationSql ?? {}));
  const others = new Set([...plan.shipping.assembled, ...plan.entityChanges].map((m) => m.name));
  const ran = new Map(live?.appliedMigrations.map((m) => [migrationKey(m.name), m.sha256]));
  const used = plan.allMigrations.find((m) => {
    const hash = ran.get(migrationKey(m.name));
    return !others.has(m.name) && !onRecord.has(m.name) && hash !== undefined && hash !== m.sha256;
  });
  if (!used) return;
  const { projectId, envName, orgId, target } = plan.envRecord;
  await db
    .prepare(
      `UPDATE project_environments SET deployed_state_json = json_set(deployed_state_json, '$.pendingCustomMigrations',
         (SELECT json_group_array(json(value)) FROM json_each(deployed_state_json, '$.pendingCustomMigrations') WHERE json_extract(value, '$.name') <> ?))
       WHERE project_id = ? AND env_name = ? AND org_id = ? AND account_id = ?`,
    )
    .bind(used.name, projectId, envName, orgId, target.accountId)
    .run();
  throw new StudioDeployRefusal(
    "CUSTOM_MIGRATION_NAME_USED",
    `The migration name ${used.name} already ran on the database of ${envName} with other SQL, so this one would be skipped. Nothing was deployed.`,
    409,
  );
}

export interface Confirmed {
  confirmDestructive?: boolean | undefined;
  confirmedMigrationNames?: readonly string[] | undefined;
}

/** SQL that takes rows away or puts others in their place. The plan's warnings are about tables and columns only. */
const DELETES_ROWS = /\b(DELETE\s+FROM|REPLACE\s+INTO|OR\s+REPLACE)\b/i;
const deletesRows = (sql: string) => DELETES_ROWS.test(sql) || DELETES_ROWS.test(sql.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, " "));

/** The custom migrations that wait from an earlier plan and would delete something: whoever moves the sandbox has not seen them. */
function waitingDeletes({ deployedState, plan }: PlannedOnRecord): string[] {
  const warned = new Set(plan.d1.destructiveWarnings.filter((w) => w.kind !== "add_column_not_null").map((w) => w.migrationName));
  return (deployedState.pendingCustomMigrations ?? []).filter((m) => warned.has(m.name) || deletesRows(m.sql)).map((m) => m.name);
}

/**
 * A move that would drop a field's or an entity's values, or run a waiting migration that deletes data, is refused unless
 * they were confirmed by name. The move window has
 * nothing to confirm with, so the answer names the page that has. Asked once the plan fits, so only about data that is there.
 */
function refuseUnconfirmedDrops(move: Confirmed, plan: PlannedOnRecord, live: CloudflareD1DatabaseState | null): void {
  const ran = new AppliedMigrationSet(live?.appliedMigrations.map((m) => m.name) ?? []);
  const fields = plan.entityChanges.map((m) => m.name).filter((name) => /^\d+_drop_/.test(name));
  const drops = [...fields, ...(live ? waitingDeletes(plan) : [])].filter((name) => !ran.has(name));
  const confirmed = new Set(move.confirmDestructive === true ? move.confirmedMigrationNames : []);
  if (drops.every((name) => confirmed.has(name))) return;
  const { envName } = plan.envRecord;
  throw new StudioDeployRefusal(
    "MOVE_DELETES_DATA",
    `This would delete data from the database of ${envName} (${drops.join(", ")}). Nothing was deployed to ${envName}. Deploy from the Deploys page instead: its plan shows each database change with its SQL.`,
    422,
    { requiredMigrationNames: drops },
  );
}

/**
 * Throws the reason to stop when the planned field changes are wrong for the account's database (`live`, null when it has
 * none). A database whose tables could not be read is not compared.
 */
export async function planMustFit(db: D1Like, plan: PlannedOnRecord, live: CloudflareD1DatabaseState | null, move?: Confirmed): Promise<void> {
  await compareWithDatabase(db, plan, live);
  if (move) refuseUnconfirmedDrops(move, plan, live);
}

async function compareWithDatabase(db: D1Like, plan: PlannedOnRecord, live: CloudflareD1DatabaseState | null): Promise<void> {
  if (live && !live.tableSql) return;
  const { envRecord, shipping } = plan;
  await refuseUsedNames(db, plan, live);
  const right = await entityMigrations({ ...shipping, record: asRead(plan.deployedState, live, plan.allMigrations) });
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
        JSON.stringify(asRead(JSON.parse(row.deployed_state_json ?? "{}") as PersistedDeployedState, live, plan.allMigrations)),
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
