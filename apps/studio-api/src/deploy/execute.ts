// Issue #218: one deploy or promotion to one environment, from its plan to its record, moved from index.ts.
import { recordRestorePoint } from "../restore-points.ts";
import { recordDeploymentStep, recordOnEnvironment } from "../unrecorded-deployment.ts";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { withRules } from "./field-rule-changes.ts";
import { recordedAfter } from "../recorded-after.ts";
import { accountAsSeen } from "../audit-details.ts";
import { recordStudioAuditLog } from "../auth.ts";
import type { StudioCaller } from "../auth.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { changedUploadSecrets } from "../deploy-secrets.ts";
import { composedBundleParts, kitRecordOf, promotedKitHash } from "../deploy-kits.ts";
import type { DeployContext } from "./context.ts";
import type { PersistedDeployedState } from "./deployed-state.ts";
import { noteMigrations } from "./deployed-state-writes.ts";
import { enrichEnvironmentWithDriftAndHistory } from "./environment-status.ts";
import { planMustFit } from "./account-tables.ts";
import type { Confirmed } from "./account-tables.ts";
import { buildEnvironmentPlanContext } from "./plan-context.ts";
import { StudioDeployRefusal } from "./refusal.ts";
import { refuseWokenDatabase, requireTimedJobsConfirmed } from "./timed-jobs.ts";
import { claimEnvironment } from "./environment-claim.ts";
import type { EnvironmentClaim } from "./environment-claim.ts";
import { createStudioTokenResolver, generateUuidV7, listProjectDeployEnvironments, recordStudioOnboardingEvent } from "../security/token-vault.ts";
import { createByocProvisioner, deriveEnvironmentResourceNames } from "../../../../packages/deploy/src/target.ts";
import { AppliedMigrationSet } from "../../../../packages/deploy/src/migration-key.ts";
import { asFakeControlPlane, getStudioControlPlane } from "../deploy-client.ts";
import type { DeployEnvName, DeployPlanEnvironmentState } from "../../../../packages/deploy/src/target.ts";
import { prepareRealWorkerUpload, workersDevOriginFor } from "./real-upload.ts";
import { completeRealDeploy, failRealDeploy } from "./real-deploy.ts";

interface Execution {
  env: StudioApiEnv;
  project: string;
  orgId: string;
  envName: DeployEnvName;
  caller: StudioCaller;
  ctx: Extract<Awaited<ReturnType<typeof buildEnvironmentPlanContext>>, { ok: true }>;
  actionOverride?: "apply" | "promote";
  promotedFromEnv?: DeployEnvName;
  reusedCachedBuild?: boolean;
  /** Whether the caller sees the name of the account (seesPrivateDetails). */
  privateDetails: boolean;
  /** The timed jobs whoever deploys said yes to, by id (timed-jobs.ts). Checked here for every deploy, promotion and move. */
  confirmTimedJobs: readonly string[] | undefined;
  move?: Confirmed; // a sandbox moved here: what its body confirms
}

/** Story 14.45: holds the environment while the deploy runs. */
export async function executeEnvironmentDeployment(params: Execution, deployContext: DeployContext) {
  const { env, ctx, envName } = params;
  refuseUnknownState(ctx.deployedState as PersistedDeployedState, envName);
  requireTimedJobsConfirmed(ctx.plan, params.confirmTimedJobs);
  const claim = await claimEnvironment(env.STUDIO_DB, ctx.envRecord, `dep_${generateUuidV7()}`, true);
  try {
    return await deployHeldEnvironment(params, claim, deployContext);
  } finally {
    await claim.release();
  }
}

/** Story 6.4 review: after a data restore whose outcome could not be verified, nothing deploys until it is reconciled. */
function refuseUnknownState(state: PersistedDeployedState, envName: DeployEnvName): void {
  const unknownState = state.dataStateUnknown;
  if (unknownState)
    throw new StudioDeployRefusal(
      "ENVIRONMENT_STATE_UNKNOWN",
      `${envName}'s data state is unknown since ${unknownState.since} (${unknownState.reason}). Nothing was deployed. Open the rollback review for ${envName} (POST .../environments/${envName}/rollback with dryRun: true): it reads the database's migrations back and reconciles, then deploy again.`,
      409,
    );
}

async function deployHeldEnvironment(params: Execution, claim: EnvironmentClaim, deployContext: DeployContext) {
  const { appOptions } = deployContext;
  const { env, project, orgId, envName, caller, ctx } = params;
  const shippedRevision = ctx.current.revision; // a promotion: the revision its build was made from, not the draft's
  const db = env.STUDIO_DB;
  const { deployId } = claim;
  const recorded = claim.known(ctx.deployedState as PersistedDeployedState);
  const controlPlane = getStudioControlPlane(ctx.envRecord.target.accountId, env, appOptions.deploy, claim.beforeWrite);
  const fakeControlPlane = asFakeControlPlane(controlPlane);
  const tokenResolver = createStudioTokenResolver(db, env);
  const stub = getBlueprintStub(env, project);
  // The real client uploads a real Worker; the fake keeps the test-only placeholder bundle.
  let realUpload: Awaited<ReturnType<typeof prepareRealWorkerUpload>> | null = null;
  if (!fakeControlPlane) {
    try {
      const appOrigin = await workersDevOriginFor({
        controlPlane,
        target: ctx.envRecord.target,
        project,
        tokenResolver,
        actorId: caller.author.id,
        deployId,
      });
      realUpload = await prepareRealWorkerUpload(
        {
          env,
          project,
          orgId,
          envName,
          buildHash: ctx.buildHash,
          target: ctx.envRecord.target,
          configuredSecretValues: ctx.configuredSecretValues,
          promoted: params.promotedFromEnv !== undefined,
          ...(appOrigin ? { appOrigin } : {}),
          kitHash: await promotedKitHash(db, project, params.promotedFromEnv, ctx.buildHash), // story 11.2: the kit Preview ran
        },
        deployContext,
      );
    } catch (error) {
      return failRealDeploy(error, { db, orgId, project, envName, deployId, caller, controlPlane, steps: [], hideValues: [env.PX_TELEMETRY_SECRET ?? ""] });
    }
  }
  const deployWorkflows = realUpload?.workflows ?? ctx.workflows;

  const provisioner = createByocProvisioner({
    apiClient: controlPlane,
    resolveToken: async (tokenRef, context) => {
      // Always the vault's decrypted token (never a made-up one); the fake is only told which token is "real".
      const plainToken = await tokenResolver(tokenRef, context);
      fakeControlPlane?.registerToken({
        token: plainToken,
        accountId: ctx.envRecord.target.accountId,
        accountName: ctx.envRecord.accountName,
      });
      return plainToken;
    },
  });

  const existingDeployedRev = ctx.envRecord.deployedRev;
  // Real client: what is deployed is read from the account (the Worker's annotated code hash, the database's own state and
  // migrations, the queues and Workflows Cloudflare lists), so "no changes" holds in the account, not just in Studio's memory.
  const envState: DeployPlanEnvironmentState = realUpload
    ? { deployedRev: existingDeployedRev }
    : {
        deployedRev: existingDeployedRev,
        currentBuildHash: ctx.envRecord.buildHash,
        currentCodeHash: ctx.envRecord.codeHash,
        currentGraphHash: ctx.envRecord.graphHash,
        databaseExists: existingDeployedRev !== null && existingDeployedRev !== undefined,
        appliedMigrations: ctx.deployedState.appliedMigrations ?? [],
        existingQueues: ctx.deployedState.queues ?? [],
        currentCrons: ctx.deployedState.cronTriggers ?? [],
        existingWorkflows: (ctx.deployedState.workflows ?? []).map((w) => ({
          workflowName: w.name,
          className: w.className,
        })),
      };

  if (envName === "preview") {
    await recordStudioOnboardingEvent(db, {
      orgId,
      projectId: project,
      actorId: caller.author.id,
      step: "first_preview_deploy_started",
      metadata: {
        deployId,
        revision: shippedRevision,
        buildHash: ctx.buildHash,
      },
      onlyOncePerProject: true,
    });
  }

  const doneSteps: Array<{ stepName: string; action: string; resourceName: string }> = [];
  let stepsLogged: { notRecorded?: true } = {};
  let realSecretHashes: Record<string, string> | undefined;
  let realStudioVersionIds: string[] | undefined;
  const changedSecrets =
    realUpload && (await changedUploadSecrets(env.PX_TELEMETRY_SECRET!, project, ctx.envRecord.target.envName, realUpload.secrets, recorded.secretHashes));
  const uploadAgain = realUpload !== null && claim.uploadAgain(recorded, realUpload.bundleSha);
  if (realUpload) await claim.willChange(env.PX_TELEMETRY_SECRET!, realUpload.secrets, recorded, true);
  else await claim.beforeWrite(); // the fake does not say when it writes
  const runApply = () =>
    provisioner.apply({
      target: ctx.envRecord.target,
      project,
      actor: caller.author.id,
      deployId,
      buildHash: ctx.buildHash,
      // Real client: the hash of the Worker actually uploaded, so a change in the gate or runtime layer redeploys.
      codeHash: realUpload?.bundleSha ?? ctx.codeHash,
      graphHash: ctx.graphHash,
      bundle: {
        code: realUpload?.bundleCode ?? ctx.bundleCode,
        ...composedBundleParts(realUpload),
        sha256: realUpload?.bundleSha ?? ctx.codeHash,
        ...(realUpload && realUpload.assets.length > 0 ? { assets: realUpload.assets } : {}),
        ...(realUpload?.identity ? { identity: realUpload.identity } : {}),
      },
      migrations: ctx.allMigrations,
      queues: ctx.queues,
      cronTriggers: ctx.cronTriggers,
      workflows: deployWorkflows,
      graphs: ctx.graphs,
      schedules: ctx.cronTriggers,
      // Real client: secrets are synced after the upload by completeRealDeploy (changed values put, removed ones deleted),
      // except the ones the Worker does not hold yet, which ride on the upload (story 4.8: no version without the key).
      secrets: realUpload ? {} : ctx.configuredSecretValues,
      ...(realUpload
        ? {
            uploadSecrets: realUpload.secrets,
            changedUploadSecrets: changedSecrets ?? [], // story 11.26: a held secret whose value changed rides on the upload too
            workerBindings: realUpload.workerBindings,
            trustedVersionIds: recorded.studioVersionIds ?? [],
            uploadAgain,
          }
        : {}),
      ...(realUpload && realUpload.compatibilityFlags.length > 0 ? { compatibilityFlags: realUpload.compatibilityFlags } : {}),
      envState,
      _actionOverride: params.actionOverride ?? "apply",
      // The bookmark is kept before any migration runs, so a deploy that fails after migrating still leaves a restore point.
      onPreMigrationBookmark: async ({ databaseId, bookmark }) => recordRestorePoint(db, { orgId, project, envName, deployId, databaseId, bookmark }),
      onDatabaseRead: async (live) => {
        await planMustFit(db, ctx, live, params.move);
        refuseWokenDatabase(ctx.plan, ctx.deployedState as PersistedDeployedState, live, params.confirmTimedJobs);
        const ofBuild = new Set(ctx.shipping.assembled.map((m) => m.name)); // their SQL is kept with the build
        const others = ctx.allMigrations.filter((m) => !ofBuild.has(m.name));
        await noteMigrations(db, ctx.envRecord, others, claim);
      },
      onStep: async (step) => {
        doneSteps.push({ stepName: step.stepName, action: step.action, resourceName: step.resourceName });
        const at = { stepId: `dstep_${generateUuidV7()}`, deployId, project, envName };
        stepsLogged = { ...stepsLogged, ...(await recordDeploymentStep(db, at, step)) };

        await stub
          .fetch(`http://blueprint-do/deploy-broadcast?project=${encodeURIComponent(project)}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              event: "step",
              deployId,
              envName,
              revision: shippedRevision,
              buildHash: ctx.buildHash,
              codeHash: ctx.codeHash,
              graphHash: ctx.graphHash,
              action: ctx.plan.action,
              step,
            }),
          })
          .catch(() => {});
      },
    } as Parameters<typeof provisioner.apply>[0]);

  let applyResult: Awaited<ReturnType<typeof runApply>>;
  if (!realUpload) {
    applyResult = await runApply();
  } else {
    try {
      const completed = await completeRealDeploy(
        {
          env,
          project,
          target: ctx.envRecord.target,
          deployId,
          actorId: caller.author.id,
          controlPlane,
          tokenResolver,
          upload: realUpload,
          applied: await runApply(),
          previous: recorded,
        },
        deployContext,
      );
      applyResult = completed.result;
      realSecretHashes = completed.secretHashes;
      realStudioVersionIds = completed.studioVersionIds;
    } catch (error) {
      return failRealDeploy(claim.stopped ?? error, {
        db,
        orgId,
        project,
        envName,
        deployId,
        caller,
        controlPlane,
        steps: doneSteps,
        hideValues: [env.PX_TELEMETRY_SECRET ?? "", ...Object.values(realUpload.secrets)],
      });
    }
  }

  // Keyed by migrationKey, as the deploy itself decides what runs: a migration that only moved to a new counter (a brick
  // added one before it) has run under its old name, which stays the recorded one, as in the account's own ledger.
  const appliedSoFar = new AppliedMigrationSet(ctx.deployedState.appliedMigrations ?? []);
  const mergedAppliedMigrations = [...appliedSoFar];
  const mergedAppliedMigrationSql: Record<string, string> = {
    ...ctx.deployedState.appliedMigrationSql,
  };
  for (const m of ctx.allMigrations) {
    if (appliedSoFar.has(m.name)) continue;
    appliedSoFar.add(m.name);
    mergedAppliedMigrations.push(m.name);
    mergedAppliedMigrationSql[m.name] = m.sql;
  }

  const reusedCachedBuild = params.reusedCachedBuild ?? ctx.reusedCachedBuild;
  const statusMessage =
    applyResult.action === "noop" || applyResult.noChanges
      ? "No changes"
      : applyResult.liveWithoutRedeploy || applyResult.action === "hot_apply_graphs"
        ? "Live without redeploy"
        : params.promotedFromEnv
          ? `Promoted from ${params.promotedFromEnv}`
          : "Deployed";

  const nextDeployedState: PersistedDeployedState = {
    ...claim.account(recorded),
    appliedMigrations: mergedAppliedMigrations,
    appliedMigrationSql: mergedAppliedMigrationSql,
    ...(ctx.deployedState.tablesRead ? { tablesRead: ctx.deployedState.tablesRead } : {}),
    queues: ctx.queues,
    cronTriggers: ctx.cronTriggers,
    ...ctx.recordedTimedJobs,
    workflows: deployWorkflows,
    graphs: ctx.graphs,
    entities: (ctx.current.state.entities ?? []).map((e) => ({
      name: e.name,
      fields: e.fields.map(withRules),
    })),
    pendingCustomMigrations: [],
    workerUrl: applyResult.url,
    versionId: applyResult.versionId,
    databaseId: applyResult.databaseId,
    deployedAt: applyResult.deployedAt,
    deployedBy: caller.author.id,
    ...(applyResult.preMigrationBookmark ? { preMigrationBookmark: applyResult.preMigrationBookmark } : {}),
    rollbackFromDeploymentId: null,
    lastAction: applyResult.action,
    liveWithoutRedeploy: applyResult.liveWithoutRedeploy,
    noChanges: applyResult.noChanges,
    reusedCachedBuild,
    ...(realSecretHashes ? { secretHashes: realSecretHashes } : {}),
    ...(realUpload ? { liveCodeHash: realUpload.bundleSha } : {}),
    ...kitRecordOf(realUpload),
    ...(realStudioVersionIds ? { studioVersionIds: realStudioVersionIds } : {}),
    ...(realUpload
      ? {
          secretRefs: Object.fromEntries(
            Object.entries(ctx.configuredSecretValues)
              .filter(([, v]) => v.startsWith("sealed:"))
              .map(([name, v]) => [name, v.slice("sealed:".length)]),
          ),
        }
      : {}),
  };

  const resourceNames = deriveEnvironmentResourceNames(project, ctx.envRecord.target);
  // The fake also remembers the applied migration names; the real account keeps them in the database's own table.
  fakeControlPlane?.recordEnvironmentMetadata(ctx.envRecord.target.accountId, resourceNames.scriptName, resourceNames.databaseName, {
    buildHash: ctx.buildHash,
    codeHash: ctx.codeHash,
    graphHash: ctx.graphHash,
    appliedMigrations: mergedAppliedMigrations,
  });

  const nowIso = new Date().toISOString();
  await recordOnEnvironment(db, {
    environment: ctx.envRecord,
    caller,
    deployId,
    action: params.actionOverride === "promote" ? "environment.promote" : "environment.deploy",
    record: { revision: shippedRevision, buildHash: ctx.buildHash, codeHash: ctx.codeHash, graphHash: ctx.graphHash, state: nextDeployedState, at: nowIso },
    history: { action: applyResult.action, reusedCachedBuild, liveWithoutRedeploy: applyResult.liveWithoutRedeploy, noChanges: applyResult.noChanges },
    made: applyResult,
    claim,
    privateDetails: params.privateDetails,
  });

  await stub
    .fetch(`http://blueprint-do/deploy-broadcast?project=${encodeURIComponent(project)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        event: "completed",
        deployId,
        envName,
        revision: shippedRevision,
        buildHash: ctx.buildHash,
        codeHash: ctx.codeHash,
        graphHash: ctx.graphHash,
        action: applyResult.action,
        status: "succeeded",
        statusMessage,
        reusedCachedBuild,
        liveWithoutRedeploy: applyResult.liveWithoutRedeploy,
        noChanges: applyResult.noChanges,
        steps: applyResult.steps,
      }),
    })
    .catch(() => {});

  const logged = await recordedAfter(
    async () => {
      if (envName === "preview") {
        await recordStudioOnboardingEvent(db, {
          orgId,
          projectId: project,
          actorId: caller.author.id,
          step: "first_preview_deploy_succeeded",
          metadata: {
            deployId,
            revision: shippedRevision,
            buildHash: ctx.buildHash,
            workerUrl: applyResult.url,
          },
          onlyOncePerProject: true,
        });
      } else if (envName === "production") {
        await recordStudioOnboardingEvent(db, {
          orgId,
          projectId: project,
          actorId: caller.author.id,
          step: "first_production_deploy_succeeded",
          metadata: {
            deployId,
            revision: shippedRevision,
            buildHash: ctx.buildHash,
            workerUrl: applyResult.url,
            action: params.actionOverride ?? "apply",
          },
          onlyOncePerProject: true,
        });
      }
    },
    () =>
      recordStudioAuditLog(db, {
        orgId,
        projectId: project,
        actorType: caller.author.type,
        actorId: caller.author.id,
        action: "cloudflare_token.use",
        status: "succeeded",
        targetRef: ctx.envRecord.target.tokenRef,
        details: {
          deployId,
          envName,
          tokenRef: ctx.envRecord.target.tokenRef,
          accountId: ctx.envRecord.target.accountId,
        },
      }),

    () =>
      recordStudioAuditLog(db, {
        orgId,
        projectId: project,
        actorType: caller.author.type,
        actorId: caller.author.id,
        action: params.actionOverride === "promote" ? "environment.promote" : "environment.deploy",
        status: "succeeded",
        targetRef: `${project}:${envName}`,
        details: {
          deployId,
          envName,
          revision: shippedRevision,
          buildHash: ctx.buildHash,
          codeHash: ctx.codeHash,
          graphHash: ctx.graphHash,
          planAction: applyResult.action,
          reusedCachedBuild,
          liveWithoutRedeploy: applyResult.liveWithoutRedeploy,
          noChanges: applyResult.noChanges,
        },
      }),
  );

  // Story 14.56: the deploy is done and recorded: a failure to read it back is not one of the deploy.
  const readBack = async () => {
    const updatedEnvs = await listProjectDeployEnvironments(db, { orgId, projectId: project });
    const updatedEnvRecord = updatedEnvs.find((e) => e.envName === envName) ?? ctx.envRecord;
    const hashes = { currentRev: ctx.headRevision, buildHash: ctx.buildHash, codeHash: ctx.codeHash, graphHash: ctx.graphHash };
    return enrichEnvironmentWithDriftAndHistory(db, project, updatedEnvRecord, hashes, env, deployContext);
  };
  const enrichedEnvRecord = await readBack().catch((cause: unknown) => {
    console.error("a deploy was recorded but not read back:", deployId, cause instanceof Error ? cause.message : cause);
    return null;
  });

  return {
    ok: true as const,
    ...stepsLogged,
    ...logged,
    deployId,
    project,
    orgId,
    envName,
    revision: shippedRevision,
    buildHash: ctx.buildHash,
    codeHash: ctx.codeHash,
    graphHash: ctx.graphHash,
    action: applyResult.action,
    statusMessage,
    reusedCachedBuild,
    assembleCount: ctx.assembleCount,
    liveWithoutRedeploy: applyResult.liveWithoutRedeploy,
    noChanges: applyResult.noChanges,
    mutatingCallCount: applyResult.mutatingCallCount,
    scriptUploadCount: controlPlane.scriptUploadCount ?? 0,
    appliedActions: applyResult.appliedActions,
    steps: applyResult.steps,
    ...(params.promotedFromEnv ? { promotedFromEnv: params.promotedFromEnv } : {}),
    deployment: {
      ...applyResult,
      statusMessage,
      reusedCachedBuild,
      assembleCount: ctx.assembleCount,
    },
    plan: ctx.plan,
    // Without the environment the answer says itself what was recorded: an agent reads the status there.
    ...(enrichedEnvRecord ? { environment: accountAsSeen(enrichedEnvRecord, params.privateDetails) } : { environment: undefined, status: "deployed" as const }),
  };
}
