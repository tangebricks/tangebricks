// Issue #218: an environment as Studio shows it (blueprint hashes, deployment history, drift), moved from index.ts.
import { usableBuild } from "./outdated-build.ts";
import type { D1Like } from "@tangebricks/sdk";
import { DEFAULT_CATALOG_VERSION, assemble, computeArtifactHashes } from "@tangebricks/assembler";
import { catalogForState, computeBlueprintBuildHash, computeBlueprintCodeHash, computeBlueprintGraphHash, toAssemblerBlueprint } from "@tangebricks/blueprint";
import { DEPLOYMENT_OF_PROJECT_ORG } from "../project-org.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import { CloudflareSignInError } from "../security/cloudflare-sign-in.ts";
import { createStudioTokenResolver, getDeployTokenMetadata, isUsableDeployToken } from "../security/token-vault.ts";
import type { ProjectEnvironmentTargetRecord } from "../security/token-vault.ts";
import { checkEnvironmentDrift } from "../../../../packages/deploy/src/target.ts";
import type { CurrentBlueprintHashes, DeployEnvName } from "../../../../packages/deploy/src/target.ts";
import { createRedactor } from "../../../../packages/deploy/src/provisioner/redact.ts";
import { asFakeControlPlane, getStudioControlPlane } from "../deploy-client.ts";
import type { DeployContext } from "./context.ts";
import type { PersistedDeployedState } from "./deployed-state.ts";

export async function computeCurrentBlueprintArtifactHashes(
  db: D1Like,
  project: string,
  current: ProjectStatePayload,
  deployContext: DeployContext,
): Promise<CurrentBlueprintHashes> {
  const { catalog } = deployContext;
  if (current.revision === 0) {
    const codeHash = computeBlueprintCodeHash(current.state);
    const graphHash = computeBlueprintGraphHash(current.state);
    const buildHash = computeBlueprintBuildHash(current.state, current.state.metadata?.catalogVersion ?? DEFAULT_CATALOG_VERSION);
    return {
      currentRev: 0,
      buildHash,
      codeHash,
      graphHash,
    };
  }

  const cachedRow = usableBuild(
    await db
      .prepare(
        `SELECT build_hash, code_hash, graph_hash, bundle_code
       FROM builds
       WHERE project_id = ? AND revision = ? AND semantic_hash = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
      )
      .bind(project, current.revision, current.semanticHash)
      .first<{
        build_hash: string;
        code_hash: string;
        graph_hash: string;
        bundle_code: string;
      }>(),
  );

  if (cachedRow) {
    return {
      currentRev: current.revision,
      buildHash: cachedRow.build_hash,
      codeHash: cachedRow.code_hash,
      graphHash: cachedRow.graph_hash,
    };
  }

  const assembled = assemble(toAssemblerBlueprint(current.state), catalogForState(catalog, current.state));
  if (assembled.ok) {
    const catalogVersion = current.state.metadata?.catalogVersion ?? DEFAULT_CATALOG_VERSION;
    const hashes = await computeArtifactHashes(assembled.files, {
      catalogVersion,
    });
    return {
      currentRev: current.revision,
      buildHash: hashes.buildHash,
      codeHash: hashes.codeHash,
      graphHash: hashes.graphHash,
    };
  }

  const codeHash = computeBlueprintCodeHash(current.state);
  const graphHash = computeBlueprintGraphHash(current.state);
  const buildHash = computeBlueprintBuildHash(current.state, current.state.metadata?.catalogVersion ?? DEFAULT_CATALOG_VERSION);
  return {
    currentRev: current.revision,
    buildHash,
    codeHash,
    graphHash,
  };
}

export async function loadEnvironmentDeploymentHistory(db: D1Like, project: string, envName: DeployEnvName) {
  const depRows = await db
    .prepare(
      `SELECT deploy_id, project_id, org_id, env_name, revision, build_hash, code_hash, graph_hash,
              action, status, reused_cached_build, live_without_redeploy, no_changes, rollback_from_deploy_id,
              worker_url, version_id, database_id, actor_id, state_json, created_at
       FROM deployments
       WHERE project_id = ? AND env_name = ? AND ${DEPLOYMENT_OF_PROJECT_ORG}
       ORDER BY created_at DESC, rowid DESC`,
    )
    .bind(project, envName)
    .all<{
      deploy_id: string;
      project_id: string;
      org_id: string;
      env_name: string;
      revision: number;
      build_hash: string;
      code_hash: string;
      graph_hash: string;
      action: string;
      status: string;
      reused_cached_build: number;
      live_without_redeploy: number;
      no_changes: number;
      rollback_from_deploy_id: string | null;
      worker_url: string;
      version_id: string;
      database_id: string;
      actor_id: string;
      state_json: string;
      created_at: string;
    }>();

  const rows = depRows.results ?? [];
  const totalCount = rows.length;
  const deployments = [];

  for (let idx = 0; idx < rows.length; idx += 1) {
    const d = rows[idx]!;
    const versionNumber = totalCount - idx;
    const versionLabel = `v${versionNumber}`;
    const stepRows = await db
      .prepare(
        `SELECT step_id, step_order, step_name, resource_kind, resource_name, action, status, summary, created_at
         FROM deployment_steps
         WHERE deploy_id = ? AND project_id = ?
         ORDER BY step_order ASC`,
      )
      .bind(d.deploy_id, project)
      .all<{
        step_id: string;
        step_order: number;
        step_name: string;
        resource_kind: string;
        resource_name: string;
        action: string;
        status: string;
        summary: string;
        created_at: string;
      }>();

    let parsedState: PersistedDeployedState = {};
    try {
      parsedState = JSON.parse(d.state_json) as PersistedDeployedState;
    } catch {
      // Ignore invalid state_json
    }

    const rollbackFromDeploymentId = d.rollback_from_deploy_id ?? parsedState.rollbackFromDeploymentId ?? null;

    deployments.push({
      deployId: d.deploy_id,
      versionNumber,
      versionLabel,
      projectId: d.project_id,
      orgId: d.org_id,
      envName: d.env_name,
      revision: Number(d.revision),
      buildHash: d.build_hash,
      codeHash: d.code_hash,
      graphHash: d.graph_hash,
      action: d.action,
      status: d.status,
      reusedCachedBuild: Boolean(d.reused_cached_build),
      liveWithoutRedeploy: Boolean(d.live_without_redeploy),
      noChanges: Boolean(d.no_changes),
      rollbackFromDeploymentId,
      workerUrl: d.worker_url,
      versionId: d.version_id,
      databaseId: d.database_id,
      actorId: d.actor_id,
      steps: stepRows.results ?? [],
      createdAt: d.created_at,
    });
  }

  return deployments;
}

export async function enrichEnvironmentWithDriftAndHistory(
  db: D1Like,
  project: string,
  envRecord: ProjectEnvironmentTargetRecord,
  currentHashes: CurrentBlueprintHashes,
  env: StudioApiEnv,
  deployContext: DeployContext,
) {
  const { appOptions } = deployContext;
  const deployedState: PersistedDeployedState = (envRecord.deployedState as PersistedDeployedState | null) ?? {};
  const deployments = await loadEnvironmentDeploymentHistory(db, project, envRecord.envName);
  const latestDeployment = deployments[0] ?? null;
  const tokenMeta = await getDeployTokenMetadata(db, envRecord.target.tokenRef, envRecord.orgId);
  const controlPlane = isUsableDeployToken(tokenMeta) ? getStudioControlPlane(envRecord.target.accountId, env, appOptions.deploy) : undefined;
  // The real client needs the decrypted token to read the account; the fake finds its own registered one.
  const driftTokenResolver = controlPlane && !asFakeControlPlane(controlPlane) ? createStudioTokenResolver(db, env) : undefined;

  const expectedDeployment = {
    project,
    deployedRev: envRecord.deployedRev,
    buildHash: envRecord.buildHash,
    codeHash: envRecord.codeHash,
    graphHash: envRecord.graphHash,
    appliedMigrations: deployedState.appliedMigrations ?? [],
    queues: deployedState.queues ?? [],
    cronTriggers: deployedState.cronTriggers ?? [],
    ...(deployedState.liveCodeHash ? { liveCodeHash: deployedState.liveCodeHash } : {}),
    ...(deployedState.studioVersionIds ? { trustedVersionIds: deployedState.studioVersionIds } : {}),
  };
  // Reading the account can fail (Cloudflare unreachable, a refused read). That never fails the request it is part of (a
  // deploy that has completed, the environments list): the drift is then "unknown", with the reason, and the blueprint
  // half of the report (Studio's own data) is still given.
  let drift: { status: "checked" } | { status: "unknown"; error: string; code?: string } = { status: "checked" };
  let driftReport: Awaited<ReturnType<typeof checkEnvironmentDrift>>;
  try {
    driftReport = await checkEnvironmentDrift(
      envRecord.target,
      expectedDeployment,
      currentHashes,
      controlPlane,
      driftTokenResolver ? { resolveToken: driftTokenResolver } : undefined,
    );
  } catch (error) {
    drift = {
      status: "unknown",
      error: createRedactor([env.PX_TELEMETRY_SECRET ?? ""])(error instanceof Error ? error.message : String(error)),
      // Story 16.6: the page offers to connect Cloudflare again.
      ...(error instanceof CloudflareSignInError ? { code: error.code } : {}),
    };
    driftReport = await checkEnvironmentDrift(envRecord.target, expectedDeployment, currentHashes, undefined);
  }

  return {
    ...envRecord,
    currentRev: currentHashes.currentRev,
    deployedAt: deployedState.deployedAt ?? latestDeployment?.createdAt ?? null,
    deployedBy: deployedState.deployedBy ?? latestDeployment?.actorId ?? null,
    rollbackFromDeploymentId: deployedState.rollbackFromDeploymentId ?? latestDeployment?.rollbackFromDeploymentId ?? null,
    driftReport,
    drift,
    deployments,
  };
}
