// Issue #218: what a plan, deploy or promotion to one environment would change, moved from index.ts.
import { entityAddColumnStatements, neverInTable } from "../entity-evolution.ts";
import {
  DEFAULT_CATALOG_VERSION,
  assemble,
  computeArtifactHashes,
  enabledSchedules,
  lockOfFiles,
  secretDeclarations,
  sha256Hex,
  upgradeRefusals,
  withHighWaterMarks,
} from "@tangebricks/assembler";
import type { ProjectLock, UpgradeRefusal } from "@tangebricks/assembler";
import { catalogForState, computeBlueprintCodeHash, computeBlueprintGraphHash, toAssemblerBlueprint } from "@tangebricks/blueprint";
import { environmentChangedMeanwhile, saveDeployedState } from "../unrecorded-deployment.ts";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { getProjectAssembleCount, studioProjectAssembleCounts } from "../studio-sandbox-platform.ts";
import { plannedEnvironment } from "../move-approval.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import { matchSecretsFor, planWithSecretScopes } from "../secret-scope.ts";
import { saveBuild } from "../studio-builds.ts";
import {
  getDeployTokenMetadata,
  isUsableDeployToken,
  listOrgDeployTokens,
  listProjectDeployEnvironments,
  upsertProjectDeployEnvironments,
} from "../security/token-vault.ts";
import type { DeployTokenMetadata, ProjectEnvironmentTargetRecord } from "../security/token-vault.ts";
import { computeDeployPlan } from "../../../../packages/deploy/src/target.ts";
import type {
  DeployEnvName,
  DeployPlanEnvironmentState,
  DeployPlanSecretCheck,
  DeployPlanSecretRequirement,
  ProvisionerMigrationItem,
  ProvisionerPlanResult,
} from "../../../../packages/deploy/src/target.ts";
import type { DeployContext } from "./context.ts";
import { deployedLockHistory, deployedLockOf, deployedLockUnreadable } from "./deployed-locks.ts";
import type { PersistedDeployedState } from "./deployed-state.ts";
import { isDeployFallbackToken } from "./fallback-token.ts";
import { promotedRevision } from "./promoted-revision.ts";
import type { PromotedBuild } from "./promoted-revision.ts";
import { upgradeRefusalError } from "./upgrades.ts";

export async function buildEnvironmentPlanContext(
  params: {
    env: StudioApiEnv;
    project: string;
    orgId: string;
    envName: DeployEnvName;
    /** Story 14.43: ship this build, which already runs on Preview or in the sandbox, planned from the revision it was made from. */
    promoted?: PromotedBuild | null | undefined;
    /** Story 1.19: a promotion from preview may use secrets Studio generated for preview; a direct production plan may not. */
    allowPreviewScopedSecrets?: boolean;
    customMigrationsInput?: Array<{
      name?: string;
      migrationName?: string;
      sql: string;
      sha256?: string;
    }>;
    persistCustomMigrations?: boolean;
    /** Story 6.1: the major brick upgrades this plan or deploy acknowledges (`<brick>@<major>`). */
    acknowledgeUpgrades?: readonly string[];
    /** Plan for this account and token, which are not the saved ones yet; no environment is bound to them. */
    destination?: DeployTokenMetadata | null;
  },
  deployContext: DeployContext,
): Promise<
  | {
      ok: true;
      plan: ProvisionerPlanResult;
      envRecord: ProjectEnvironmentTargetRecord;
      tokenMeta: DeployTokenMetadata;
      /** The revision that ships: the draft's, or for a promotion the one the promoted build was made from. */
      current: ProjectStatePayload;
      /** The draft's revision, which can be newer than the one that ships. */
      headRevision: number;
      buildHash: string;
      codeHash: string;
      graphHash: string;
      bundleCode: string;
      reusedCachedBuild: boolean;
      assembleCount: number;
      allMigrations: ProvisionerMigrationItem[];
      queues: string[];
      cronTriggers: string[];
      workflows: Array<{ name: string; className: string }>;
      graphs: Record<string, string>;
      configuredSecretValues: Record<string, string>;
      deployedState: PersistedDeployedState;
      /** Story 6.1: the lock of the build live in this environment (null when nothing is deployed there yet). */
      previousLock: ProjectLock | null;
      /** Story 6.1: the lock of the build this plan deploys. */
      nextLock: ProjectLock | null;
      /**
       * Story 6.2: what the upgrade gate compared nextLock with: the deployed lock, plus the highest version this
       * environment ever ran of a brick it lacks (removed, then added back). Null when nothing is deployed.
       */
      upgradeBaseline: ProjectLock | null;
      /** Story 6.3: the files of the build live in this environment, and of the build this plan deploys (null if unknown). */
      previousFiles: Record<string, string> | null;
      nextFiles: Record<string, string> | null;
      preflight: {
        tokenPermissions: {
          ok: boolean;
          accountId: string;
          accountName: string;
          tokenRef: string;
          scopes: string[];
        };
        readiness: {
          ok: boolean;
          ready: boolean;
          issues: Array<{ code: string; message: string; path?: string }>;
        };
        secrets: {
          ok: boolean;
          items: DeployPlanSecretCheck[];
        };
      };
    }
  | {
      ok: false;
      status: 404 | 409 | 422;
      error: {
        code: string;
        message: string;
        remediation?: string;
        refusals?: UpgradeRefusal[];
        requiresAcknowledgement?: string[];
      };
    }
> {
  const { catalog } = deployContext;
  const { env, project, orgId, envName } = params;
  const db = env.STUDIO_DB;

  let environments = await listProjectDeployEnvironments(db, {
    orgId,
    projectId: project,
  });
  const tokens = await listOrgDeployTokens(db, orgId);
  const activeToken = tokens.find(isDeployFallbackToken) ?? null;

  if (environments.length === 0 && activeToken && !params.destination) {
    environments = await upsertProjectDeployEnvironments(db, {
      orgId,
      projectIds: [project],
      accountId: activeToken.accountId,
      accountName: activeToken.accountName,
      tokenRef: activeToken.tokenRef,
    });
  }

  const envRecord = plannedEnvironment(environments.find((e) => e.envName === envName) ?? null, params.destination, project, envName);
  if (!envRecord) {
    return {
      ok: false,
      status: 422,
      error: {
        code: "DEPLOY_TARGET_NOT_CONNECTED",
        message: `No Cloudflare deploy target is connected for project "${project}" (${envName}). Connect Cloudflare first.`,
      },
    };
  }

  const tokenMeta = params.destination ?? (await getDeployTokenMetadata(db, envRecord.target.tokenRef, orgId));
  if (!tokenMeta || !isUsableDeployToken(tokenMeta)) {
    return {
      ok: false,
      status: 422,
      error: {
        code: "TOKEN_REVOKED",
        message: `Cloudflare deploy token "${envRecord.target.tokenRef}" is ${tokenMeta?.status ?? "missing"} — Reconnect in Studio.`,
      },
    };
  }

  const stub = getBlueprintStub(env, project);
  const stateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
  const head = (await stateRes.json()) as ProjectStatePayload;
  const shipped = params.promoted ? await promotedRevision(db, stub, project, params.promoted, head) : { ok: true as const, current: head };
  if (!shipped.ok) return shipped;
  const { current } = shipped;

  const deployedState: PersistedDeployedState = (envRecord.deployedState as PersistedDeployedState | null) ?? {};
  // Story 6.1: the lock of the build live here now; the new build is assembled and checked against it. A fresh
  // environment has none, so nothing below changes for a first deploy.
  const deployedLock = await deployedLockOf(db, project, envRecord.buildHash);
  if (deployedLock.state === "unreadable") return { ok: false, status: 422, error: deployedLockUnreadable(envName, deployedLock.why) };
  const previousLock = deployedLock.lock;
  const previousFiles = deployedLock.state === "ok" ? deployedLock.files : null;
  let nextFiles: Record<string, string> | null = null;
  // Removed and added back: a brick the live lock lacks is checked against the highest version this environment ever ran.
  const deployHistory = previousLock ? await deployedLockHistory(db, project, envName, deployContext) : [];
  const checkedAgainst = (ids: Iterable<string>) => (previousLock ? withHighWaterMarks(previousLock, deployHistory, ids) : null);
  const blueprintBrickIds = (current.state.bricks ?? []).map((b) => (typeof b === "string" ? b : b.id));
  const acknowledgeUpgrades = params.acknowledgeUpgrades ?? [];
  let nextLock: ProjectLock | null = null;

  // Check content-addressed builds cache first so promoting or re-planning never re-runs assemble()
  const cachedRow = params.promoted
    ? await db
        .prepare(
          `SELECT build_hash, code_hash, graph_hash, bundle_code, files_json, assemble_count
           FROM builds
           WHERE build_hash = ? AND project_id = ?
           LIMIT 1`,
        )
        .bind(params.promoted.buildHash, project)
        .first<{
          build_hash: string;
          code_hash: string;
          graph_hash: string;
          bundle_code: string;
          files_json: string;
          assemble_count: number;
        }>()
    : await db
        .prepare(
          `SELECT build_hash, code_hash, graph_hash, bundle_code, files_json, assemble_count
           FROM builds
           WHERE project_id = ? AND revision = ? AND semantic_hash = ?
           LIMIT 1`,
        )
        .bind(project, current.revision, current.semanticHash)
        .first<{
          build_hash: string;
          code_hash: string;
          graph_hash: string;
          bundle_code: string;
          files_json: string;
          assemble_count: number;
        }>();

  let buildHash: string;
  let codeHash: string;
  let graphHash: string;
  let bundleCode: string;
  let reusedCachedBuild = false;
  let assembleCount = getProjectAssembleCount(project, current.revision);
  const assembledMigrations: ProvisionerMigrationItem[] = [];

  if (cachedRow) {
    reusedCachedBuild = true;
    buildHash = cachedRow.build_hash;
    codeHash = cachedRow.code_hash;
    graphHash = cachedRow.graph_hash;
    bundleCode = cachedRow.bundle_code;
    assembleCount = Math.max(assembleCount, Number(cachedRow.assemble_count || 1));
    const cachedFiles = JSON.parse(cachedRow.files_json) as Record<string, string>;
    nextLock = lockOfFiles(cachedFiles);
    nextFiles = cachedFiles;
    for (const [filePath, sqlText] of Object.entries(cachedFiles)) {
      if (filePath.startsWith("migrations/") && filePath.endsWith(".sql")) {
        const shortName = filePath.replace(/^migrations\//, "");
        assembledMigrations.push({
          name: shortName,
          sql: sqlText,
          sha256: await sha256Hex(sqlText),
        });
      }
    }
  } else {
    // Story 6.1: assembled against the deployed lock, so a major brick upgrade nobody acknowledged (or a downgrade) is
    // refused here, before anything is built or written.
    const assembled = assemble(
      toAssemblerBlueprint(current.state),
      catalogForState(catalog, current.state),
      previousLock ? { previousLock: checkedAgainst(blueprintBrickIds)!, acknowledgeUpgrades: [...acknowledgeUpgrades] } : undefined,
    );
    if (!assembled.ok && previousLock) {
      // Only the upgrade checks failed when the same blueprint assembles without the deployed lock.
      const plain = assemble(toAssemblerBlueprint(current.state), catalogForState(catalog, current.state));
      if (plain.ok) {
        return {
          ok: false,
          status: 422,
          error: upgradeRefusalError(upgradeRefusals(checkedAgainst(blueprintBrickIds), lockOfFiles(plain.files), acknowledgeUpgrades), assembled.errors),
        };
      }
    }
    if (assembled.ok) {
      nextLock = lockOfFiles(assembled.files);
      nextFiles = assembled.files;
      const revKey = `${project}:r${current.revision}`;
      const nextRevCount = (studioProjectAssembleCounts.get(revKey) ?? 0) + 1;
      studioProjectAssembleCounts.set(revKey, nextRevCount);
      studioProjectAssembleCounts.set(project, (studioProjectAssembleCounts.get(project) ?? 0) + 1);
      assembleCount = nextRevCount;

      const catalogVersion = current.state.metadata?.catalogVersion ?? DEFAULT_CATALOG_VERSION;
      const hashes = await computeArtifactHashes(assembled.files, {
        catalogVersion,
      });
      buildHash = hashes.buildHash;
      codeHash = hashes.codeHash;
      graphHash = hashes.graphHash;
      bundleCode = assembled.files["src/index.ts"] ?? "export default { fetch() { return new Response('ok'); } };";

      const deployable = { codeHash, graphHash, catalogVersion, bundleCode, assembleCount };
      await saveBuild(db, {
        project,
        orgId: params.orgId,
        revision: current.revision,
        semanticHash: current.semanticHash,
        buildHash,
        files: assembled.files,
        deployable,
      });

      for (const [filePath, sqlText] of Object.entries(assembled.files)) {
        if (filePath.startsWith("migrations/") && filePath.endsWith(".sql")) {
          const shortName = filePath.replace(/^migrations\//, "");
          assembledMigrations.push({
            name: shortName,
            sql: sqlText,
            sha256: await sha256Hex(sqlText),
          });
        }
      }
    } else {
      buildHash = current.semanticHash || `sha256_rev_${current.revision}`;
      codeHash = computeBlueprintCodeHash(current.state);
      graphHash = computeBlueprintGraphHash(current.state);
      bundleCode = "export default { fetch() { return new Response('ok'); } };";
    }
  }

  // Story 6.1: a reused build (a promotion of preview's build, an unchanged revision) is checked against the deployed lock
  // too: a major nobody acknowledged and a downgrade are refused, whatever path produced the build.
  if (previousLock && nextLock) {
    const refusals = upgradeRefusals(checkedAgainst((nextLock.bricks ?? []).map((b) => b.id)), nextLock, acknowledgeUpgrades);
    if (refusals.length > 0) return { ok: false, status: 422, error: upgradeRefusalError(refusals) };
  }

  // Check for entity schema evolution against previously deployed entities
  const evolutionMigrations: ProvisionerMigrationItem[] = [];
  if (deployedState.entities && Array.isArray(deployedState.entities)) {
    const prevEntities = deployedState.entities;
    const currEntities = current.state.entities ?? [];
    const currMap = new Map(currEntities.map((e) => [e.name, e]));

    for (const prevEnt of prevEntities) {
      const currEnt = currMap.get(prevEnt.name);
      if (!currEnt) {
        const dropSql = `DROP TABLE ${prevEnt.name};`;
        const migName = `9001_drop_table__${prevEnt.name}.sql`;
        evolutionMigrations.push({
          name: migName,
          sql: dropSql,
          sha256: await sha256Hex(dropSql),
        });
        continue;
      }
      const currFieldMap = new Map(currEnt.fields.map((f) => [f.name, f]));
      const prevFieldMap = new Map(prevEnt.fields.map((f) => [f.name, f]));

      for (const prevField of prevEnt.fields) {
        const currField = currFieldMap.get(prevField.name);
        if (!currField) {
          if (neverInTable({ names: deployedState.appliedMigrations ?? [], sql: deployedState.appliedMigrationSql ?? {} }, currEnt.name, prevField.name))
            continue;
          const dropColSql = `ALTER TABLE ${currEnt.name} DROP COLUMN ${prevField.name};`;
          const migName = `9002_drop_column__${currEnt.name}_${prevField.name}.sql`;
          evolutionMigrations.push({
            name: migName,
            sql: dropColSql,
            sha256: await sha256Hex(dropColSql),
          });
        } else if (prevField.type === "text" && (currField.type === "number" || currField.type === "boolean")) {
          const targetSqlType = currField.type === "boolean" ? "BOOLEAN" : "INTEGER";
          const narrowSql = `ALTER TABLE ${currEnt.name} ALTER COLUMN ${currField.name} TYPE ${targetSqlType};`;
          const migName = `9003_narrow_column__${currEnt.name}_${currField.name}.sql`;
          evolutionMigrations.push({
            name: migName,
            sql: narrowSql,
            sha256: await sha256Hex(narrowSql),
          });
        }
      }

      for (const currField of currEnt.fields) {
        for (const { column, sql } of entityAddColumnStatements(currEnt.name, prevFieldMap.get(currField.name), currField)) {
          evolutionMigrations.push({
            name: `9004_add_column__${currEnt.name}_${column}.sql`,
            sql,
            sha256: await sha256Hex(sql),
          });
        }
      }
    }
  }

  // Custom migrations passed in request or previously persisted as pending
  let pendingCustomMigrations: Array<{
    name: string;
    sql: string;
    sha256: string;
  }> = [...(deployedState.pendingCustomMigrations ?? [])];
  if (params.customMigrationsInput && params.customMigrationsInput.length > 0) {
    const normalizedCustom: Array<{
      name: string;
      sql: string;
      sha256: string;
    }> = [];
    for (const cm of params.customMigrationsInput) {
      const name = cm.name ?? cm.migrationName ?? "9900_custom_migration.sql";
      normalizedCustom.push({
        name,
        sql: cm.sql,
        sha256: cm.sha256 ?? (await sha256Hex(cm.sql)),
      });
    }
    pendingCustomMigrations = normalizedCustom;
    if (params.persistCustomMigrations) {
      const nextDeployedState: PersistedDeployedState = {
        ...deployedState,
        pendingCustomMigrations,
      };
      if (!(await saveDeployedState(db, envRecord, nextDeployedState))) return { ...environmentChangedMeanwhile(params.envName), status: 409 };
    }
  }

  // Deduplicate all migrations by name while preserving order
  const migrationMap = new Map<string, ProvisionerMigrationItem>();
  for (const m of [...assembledMigrations, ...evolutionMigrations, ...pendingCustomMigrations]) {
    migrationMap.set(m.name, m);
  }
  const allMigrations = [...migrationMap.values()];

  // Collect queues, cronTriggers, workflows from the blueprint that ships
  const queues: string[] = [];
  const cronTriggers: string[] = [];
  const secretRequirements: DeployPlanSecretRequirement[] = [];
  const seenSecrets = new Set<string>();

  for (const brickEntry of current.state.bricks ?? []) {
    const catEntry = catalog.bricks[brickEntry.id];
    if (!catEntry) continue;
    for (const q of catEntry.manifest.triggers?.queues ?? []) {
      queues.push(`px-${project}-${envName}-${q.id}`);
    }
    // Story 1.20: only the schedules the assembler wires under this brick's config need a cron.
    for (const sched of enabledSchedules(catEntry.manifest, (brickEntry as { config?: Record<string, unknown> }).config ?? {})) {
      if (!cronTriggers.includes(sched.cron)) {
        cronTriggers.push(sched.cron);
      }
    }
    for (const declared of secretDeclarations(catEntry.manifest)) {
      const secName = declared.name;
      if (!seenSecrets.has(secName)) {
        seenSecrets.add(secName);
        const boundRef = (current.state.secretRefs ?? []).find((sr) => sr.targetKind === "brick" && sr.targetId === brickEntry.id && sr.secretName === secName);
        secretRequirements.push({
          name: secName,
          ...(boundRef ? { ref: boundRef.ref } : {}),
          requiredByBrick: brickEntry.id,
          // story 1.19: optional never blocks; generate is made by Studio on an approved preview deploy
          ...(declared.optional ? { optional: true } : {}),
          ...(declared.generate ? { generate: declared.generate } : {}),
        });
      }
    }
  }

  for (const sr of current.state.secretRefs ?? []) {
    if (!seenSecrets.has(sr.secretName)) {
      seenSecrets.add(sr.secretName);
      secretRequirements.push({
        name: sr.secretName,
        ref: sr.ref,
        requiredByBrick: sr.targetId,
      });
    }
  }

  const workflows: Array<{ name: string; className: string }> = [];
  const graphs: Record<string, string> = {};
  for (const wf of current.state.workflows ?? []) {
    workflows.push({
      name: wf.id,
      className: "GraphRunner",
    });
    graphs[wf.id] = JSON.stringify(wf);
    for (const node of wf.nodes ?? []) {
      const cronVal = node.data?.cron;
      if (typeof cronVal === "string" && cronVal.trim().length > 0) {
        const cronStr = cronVal.trim();
        if (!cronTriggers.includes(cronStr)) {
          cronTriggers.push(cronStr);
        }
      }
    }
  }

  // Inspect studio_secret_vault to determine which required secrets are present
  const vaultRows = await db
    .prepare(
      `SELECT ref, label, app_or_brick, status, env_scope, ciphertext_b64, iv_b64
       FROM studio_secret_vault
       WHERE project_id = ? AND status = 'valid'`,
    )
    .bind(project)
    .all<{
      ref: string;
      label: string;
      app_or_brick: string;
      status: string;
      env_scope: string;
      ciphertext_b64: string;
      iv_b64: string;
    }>();

  // Story 1.19: a secret Studio generated for preview (env_scope 'preview') never satisfies a direct production plan; only
  // a promotion from preview carries it over. Story 14.27: every scope is honoured (secret-scope.ts).
  const { matched, elsewhere } = matchSecretsFor(secretRequirements, vaultRows.results ?? [], envName, {
    promoted: params.allowPreviewScopedSecrets === true,
  });
  const configuredSecretNames = new Set(matched.keys());
  const configuredSecretValues = Object.fromEntries([...matched].map(([name, row]) => [name, `sealed:${row.ref}`]));

  const readinessIssues = (current.readiness?.needs ?? []).filter((n) => n.code !== "UNBOUND_BRICK_SECRET" && n.code !== "UNBOUND_CONNECTION");

  const previouslyAppliedSql = Object.values(deployedState.appliedMigrationSql ?? {});

  const envState: DeployPlanEnvironmentState = {
    deployedRev: envRecord.deployedRev,
    currentBuildHash: envRecord.buildHash,
    currentCodeHash: envRecord.codeHash,
    currentGraphHash: envRecord.graphHash,
    databaseExists: envRecord.deployedRev !== null && envRecord.deployedRev !== undefined,
    appliedMigrations: deployedState.appliedMigrations ?? [],
    existingQueues: deployedState.queues ?? [],
    currentCrons: deployedState.cronTriggers ?? [],
    existingWorkflows: (deployedState.workflows ?? []).map((w) => ({
      workflowName: w.name,
      className: w.className,
    })),
    configuredSecrets: [...configuredSecretNames],
    previousSchemaSql: previouslyAppliedSql,
    ...(previousLock ? { previousLock } : {}),
  };

  const computedPlan = computeDeployPlan(
    envRecord.target,
    {
      project,
      buildHash,
      codeHash,
      graphHash,
      bundle: {
        code: bundleCode,
        sha256: codeHash,
      },
      migrations: allMigrations,
      queues,
      cronTriggers,
      workflows: workflows.map((w) => ({
        workflowName: w.name,
        className: w.className,
      })),
      requiredSecrets: secretRequirements,
      configuredSecrets: [...configuredSecretNames],
      identity: current.state.identity,
      readinessIssues,
      // Story 6.1: the shared planner lists each brick's move (lockPlan) and blocks a major nobody acknowledged
      // (BRICK_MAJOR_UNACKNOWLEDGED); every major left here was acknowledged, or refused above.
      ...(nextLock ? { lock: nextLock, catalog, acknowledgeUpgrades } : {}),
    },
    envState,
  );
  const plan = planWithSecretScopes(computedPlan, envName, elsewhere);

  const preflight = {
    tokenPermissions: {
      ok: true,
      accountId: tokenMeta.accountId,
      accountName: tokenMeta.accountName,
      tokenRef: tokenMeta.tokenRef,
      scopes: tokenMeta.scopes,
    },
    readiness: {
      ok: readinessIssues.length === 0,
      ready: readinessIssues.length === 0,
      issues: readinessIssues,
    },
    secrets: {
      ok: plan.missingSecrets.length === 0,
      items: plan.secrets,
    },
  };

  return {
    ok: true,
    plan,
    envRecord,
    tokenMeta,
    current,
    headRevision: head.revision,
    buildHash,
    codeHash,
    graphHash,
    bundleCode,
    reusedCachedBuild,
    assembleCount,
    allMigrations,
    queues,
    cronTriggers,
    workflows,
    graphs,
    configuredSecretValues,
    deployedState,
    previousLock,
    nextLock,
    upgradeBaseline: nextLock ? checkedAgainst((nextLock.bricks ?? []).map((b) => b.id)) : null,
    previousFiles,
    nextFiles,
    preflight,
  };
}
