// Story 14.15: the plan of an environment that was connected to another Cloudflare account. What Studio has on record ran in the
// account before, so the plan reads the database of this one, changes nothing in it, and lists what this deploy
// will run there. A custom migration that ran in the account before is not part of a deploy any more, so it is not among them.
import { sha256Hex } from "@tangebricks/assembler";
import { asFakeControlPlane, getStudioControlPlane } from "../deploy-client.ts";
import type { StudioDeployOptions } from "../deploy-client.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { migrationKey } from "../../../../packages/deploy/src/migration-key.ts";
import { deriveEnvironmentResourceNames } from "../../../../packages/deploy/src/target.ts";
import type { CloudflareD1DatabaseState, ProvisionerMigrationItem } from "../../../../packages/deploy/src/target.ts";
import { createStudioTokenResolver } from "../security/token-vault.ts";
import type { ProjectEnvironmentTargetRecord } from "../security/token-vault.ts";
import type { PersistedDeployedState } from "./deployed-state.ts";
import { isOfAnother } from "./environment-claim.ts";

interface OtherAccount {
  env: StudioApiEnv;
  deploy: StudioDeployOptions | undefined;
  /** The environment as saved; null when there is none yet. */
  saved: ProjectEnvironmentTargetRecord | null;
  /** The same, with the account the plan is for. */
  planned: ProjectEnvironmentTargetRecord;
  /** The token of that account, when it came with the request and is not stored yet. */
  token?: string | undefined;
  /** The migrations of the build that ships. */
  assembled: readonly ProvisionerMigrationItem[];
}

/** The database of the plan's account: null when there is none, undefined when it can't be read. The deploy reads it once more. */
async function readDatabase({ env, deploy, planned, token }: OtherAccount): Promise<CloudflareD1DatabaseState | null | undefined> {
  const { target, projectId, accountName } = planned;
  try {
    const controlPlane = getStudioControlPlane(target.accountId, env, deploy);
    if (!controlPlane.getDatabase) return undefined;
    const plain =
      token ?? (await createStudioTokenResolver(env.STUDIO_DB, env)(target.tokenRef, { actor: "studio", deployId: "plan_database", action: "plan" }));
    asFakeControlPlane(controlPlane)?.registerToken({ token: plain, accountId: target.accountId, accountName });
    return await controlPlane.getDatabase(target.accountId, plain, deriveEnvironmentResourceNames(projectId, target).databaseName);
  } catch (error) {
    console.error("a plan could not read the database of the account:", projectId, target.envName, error instanceof Error ? error.name : typeof error);
    return undefined;
  }
}

/**
 * The state to plan from: as it is on record, or of the account's own database when the record is of another one. A database that
 * can't be read counts as one where nothing ran, and `databaseNotRead` says so.
 */
export async function stateInAccount(p: OtherAccount): Promise<{ state: PersistedDeployedState; databaseExists?: boolean; databaseNotRead?: true }> {
  const { saved, planned, assembled } = p;
  const recorded = (planned.deployedState as PersistedDeployedState | null) ?? {};
  // An older Studio did not save of which account a state is: then it is the one the environment is connected to.
  const state = recorded.accountId === undefined && saved?.deployedRev != null ? { ...recorded, accountId: saved.target.accountId } : recorded;
  if (!isOfAnother(state, planned.target.accountId)) return { state: recorded };

  const live = await readDatabase(p);
  const { tablesRead: _tables, timedJobs: _jobs, ...rest } = state;
  const names: string[] = [];
  const texts: Record<string, string> = {};
  for (const { name, sha256 } of live?.appliedMigrations ?? []) {
    names.push(name);
    // The same name can stand for other SQL in the account before.
    const ofBuild = assembled.find((m) => migrationKey(m.name) === migrationKey(name))?.sql;
    for (const sql of [ofBuild, state.appliedMigrationSql?.[name], state.fieldChangesTried?.[name]])
      if (sql !== undefined && (await sha256Hex(sql)) === sha256) texts[name] = sql;
  }
  // Without the tables (the client can't read them) what ran says what is there.
  const tables = !live ? {} : live.tableSql;
  return {
    state: { ...rest, appliedMigrations: names, appliedMigrationSql: texts, ...(tables ? { tablesRead: { migrations: names, tables } } : {}) },
    databaseExists: !!live,
    ...(live === undefined ? { databaseNotRead: true as const } : {}),
  };
}
