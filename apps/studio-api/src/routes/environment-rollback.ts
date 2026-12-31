// Issue #218: rolling an environment back to an earlier deployment, with or without its data, moved from index.ts.
import { Hono } from "hono";
import { z } from "zod";
import { sha256Hex, upgradeRefusals } from "@tangebricks/assembler";
import { DEPLOYMENT_OF_PROJECT_ORG } from "../project-org.ts";
import { findRestorePoint } from "../restore-points.ts";
import { environmentChangedMeanwhile, recordDeploymentStep, recordOnEnvironment, saveRevert } from "../unrecorded-deployment.ts";
import { CloudflareSignInError, signInRefusalAnswer } from "../security/cloudflare-sign-in.ts";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { gateDestructiveAction } from "../approval-gate.ts";
import { getProjectAssembleCount } from "../studio-sandbox-platform.ts";
import { accountAsSeen, seesPrivateDetails } from "../audit-details.ts";
import { recordedAfter } from "../recorded-after.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import { claimEnvironment, heldBy, isOfAnother, withLiveMigrations, withMigrations } from "../deploy/environment-claim.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import { secretsLeftNote, secretsOfRollback } from "../secret-scope.ts";
import { changedUploadSecrets } from "../deploy-secrets.ts";
import { composedBundleParts, kitRecordOf } from "../deploy-kits.ts";
import type { DeployContext } from "../deploy/context.ts";
import { AcknowledgeUpgradesSchema, ConfirmTimedJobsSchema, refusedBody } from "../deploy/request-schemas.ts";
import { deployedLockOf, deployedLockUnreadable } from "../deploy/deployed-locks.ts";
import { approvedTimedJobs, rollbackTimedJobs, timedJobsRefusal } from "../deploy/timed-jobs.ts";
import type { PersistedDeployedState } from "../deploy/deployed-state.ts";
import { saveReconciled } from "../deploy/deployed-state-writes.ts";
import { computeCurrentBlueprintArtifactHashes, enrichEnvironmentWithDriftAndHistory } from "../deploy/environment-status.ts";
import { completeRealDeploy, failRealDeploy } from "../deploy/real-deploy.ts";
import { prepareRealWorkerUpload, workersDevOriginFor } from "../deploy/real-upload.ts";
import { StudioDeployRefusal } from "../deploy/refusal.ts";
import { acknowledgedMajors, upgradeRefusalError } from "../deploy/upgrades.ts";
import {
  createStudioTokenResolver,
  isUsableDeployToken,
  generateUuidV7,
  getDeployTokenMetadata,
  listProjectDeployEnvironments,
} from "../security/token-vault.ts";
import { DeployEnvNameSchema, computeRollbackPlan, createByocProvisioner, deriveEnvironmentResourceNames } from "../../../../packages/deploy/src/target.ts";
import { AppliedMigrationSet } from "../../../../packages/deploy/src/migration-key.ts";
import { describeDataRestoreWindow } from "../../../../packages/deploy/src/rollback-review.ts";
import type { RollbackSchemaReview } from "../../../../packages/deploy/src/rollback-review.ts";
import { createRedactor } from "../../../../packages/deploy/src/provisioner/redact.ts";
import { asFakeControlPlane, getStudioControlPlane } from "../deploy-client.ts";
import { rollbackReusedCachedBuild } from "../rollback-build.ts";
import { SUCCEEDED_DEPLOYMENT_STATUS, liveDeploymentChanged, refuseRollbackTargetIfNotSucceeded } from "../rollback-target.ts";
import type { RollbackPlanSnapshot } from "../../../../packages/deploy/src/target.ts";

/** How long a restore without an answer gets before the database is looked at again. */
const RESTORE_SETTLES_MS = 10_000;

const RollbackEnvironmentBodySchema = z.object({
  targetDeploymentId: z.string().min(1),
  /**
   * Accepted from older clients and ignored (story 6.4): a rollback never runs generated "down" SQL, so it has no
   * destructive migration to confirm.
   */
  confirmDestructive: z.boolean().optional(),
  confirmedMigrationNames: z.array(z.string()).optional(),
  confirmTimedJobs: ConfirmTimedJobsSchema,
  dryRun: z.boolean().optional(),
  /** Opt-in: also restore the environment's D1 to the bookmark taken before the first migration after the target deployment. */
  restoreData: z.boolean().optional(),
  /**
   * Story 6.4: the owner's typed confirmation of a data restore: the environment's name. An MCP token's restore is
   * confirmed by the owner's approval instead (its summary states the loss window).
   */
  confirmDataLoss: z.string().max(64).optional(),
  orgId: z.string().min(1).max(128).optional(),
  approvalId: z.string().min(1).max(128).optional(),
  /** Story 6.1: a rollback that moves a brick forward across a major (a roll forward) needs it acknowledged. */
  acknowledgeUpgrades: AcknowledgeUpgradesSchema.optional(),
  /**
   * Story 11.5: the deployment the caller's dry run showed as live (its `rollbackFromDeploymentId`). When given and a
   * newer deploy is live now, the rollback is refused (409 ROLLBACK_LIVE_CHANGED) instead of silently undoing it.
   * Optional: an MCP token's rollback is bound by its approval's fingerprint instead, and older callers send none.
   */
  expectedCurrentDeploymentId: z.string().min(1).max(128).nullable().optional(),
});

/**
 * Story 6.4: whether the data can be restored for a rollback to the target, and what it would lose: the bookmark's time,
 * how long ago that was, and the plain sentence. Unavailable (with the reason) when no bookmark was taken after the
 * target, or it is past D1 Time Travel's retention.
 */
type DataRestoreOption =
  | {
      available: true;
      restorePointDeploymentId: string;
      takenAt: string;
      minutesAgo: number;
      ago: string;
      lossWindow: string;
      /** Set when the bookmark is past the Workers Free plan's 7 days: only a Workers Paid account still has it. */
      retentionWarning?: string;
    }
  | { available: false; code: "NO_RESTORE_POINT" | "RESTORE_POINT_EXPIRED"; reason: string };

function dataRestoreOptionOf(
  point: Awaited<ReturnType<typeof findRestorePoint>>,
  envName: string,
  targetDeploymentId: string,
  currentDatabaseId: string | null,
  nowMs: number,
): DataRestoreOption {
  if (!point)
    return {
      available: false,
      code: "NO_RESTORE_POINT",
      reason: `No D1 restore point exists after deployment ${targetDeploymentId}: no later deployment of ${envName} applied a migration to an existing database, so there is no snapshot to go back to.`,
    };
  if (point === "unproven")
    return {
      available: false,
      code: "NO_RESTORE_POINT",
      reason: `The first D1 restore point after deployment ${targetDeploymentId} can't be shown to belong to this organization, and a later one would hold other data, so there is no snapshot to go back to.`,
    };
  // Story 6.4 review: a bookmark of another database (the environment's database was recreated since) restores nothing
  // the environment uses.
  if (!currentDatabaseId || point.databaseId !== currentDatabaseId)
    return {
      available: false,
      code: "NO_RESTORE_POINT",
      reason: currentDatabaseId
        ? `The D1 restore point after deployment ${targetDeploymentId} belongs to database ${point.databaseId}, not to ${envName}'s current database ${currentDatabaseId} (it was recreated since), so there is no snapshot of this database to go back to.`
        : `${envName}'s current database is not on record, so the restore point after deployment ${targetDeploymentId} cannot be shown to belong to it.`,
    };
  const window = describeDataRestoreWindow(point.createdAt, nowMs);
  if (window.expired)
    return {
      available: false,
      code: "RESTORE_POINT_EXPIRED",
      reason: `The D1 restore point taken at ${window.takenAt} (${window.ago}) is past D1 Time Travel's retention (30 days on the Workers Paid plan, less a one-hour margin; 7 on the Free plan), so it can no longer be restored.`,
    };
  return {
    available: true,
    restorePointDeploymentId: point.deploymentId,
    takenAt: window.takenAt,
    minutesAgo: window.minutesAgo,
    ago: window.ago,
    lossWindow: window.sentence,
    ...(window.pastFreePlanRetention
      ? {
          retentionWarning:
            "This restore point is older than 7 days: D1 Time Travel keeps it only on the Workers Paid plan (30 days). It is unverified until Cloudflare confirms it, which Studio asks before changing any code; if Cloudflare no longer has it, nothing is changed.",
        }
      : {}),
  };
}

/** Story 6.4: what a rollback does, as the plan, the approval and the answer state it. */
function rollbackReviewOf(restoreData: boolean, schema: RollbackSchemaReview, dataRestore: DataRestoreOption) {
  return {
    kind: restoreData ? ("code_and_data" as const) : ("code" as const),
    dataKept: !restoreData,
    summary:
      restoreData && dataRestore.available
        ? `The code goes back and the data is restored to the snapshot taken at ${dataRestore.takenAt}. ${dataRestore.lossWindow}`
        : `Code only: the data is kept. ${schema.note}`,
    schema,
    dataRestore,
  };
}

/** Rolls an environment back to one of its earlier deployments. */
export function createEnvironmentRollbackRoutes(deployContext: DeployContext) {
  const { appOptions } = deployContext;
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/projects/:project/environments/:envName/rollback", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    const envNameParam = c.req.param("envName");
    const parsedEnvName = DeployEnvNameSchema.safeParse(envNameParam);
    if (!parsedEnvName.success) {
      return c.json(
        {
          error: {
            code: "INVALID_ENVIRONMENT_NAME",
            message: `Environment "${envNameParam}" must be "preview" or "production"`,
          },
        },
        400,
      );
    }
    const envName = parsedEnvName.data;

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const rawBody = await c.req.json().catch(() => null);
    const authz = await authorizeProjectAccess(
      db,
      resolved.caller,
      project,
      "mutate",
      (rawBody && typeof rawBody === "object" && typeof (rawBody as { orgId?: unknown }).orgId === "string"
        ? (rawBody as { orgId: string }).orgId
        : undefined) ??
        c.req.query("orgId") ??
        c.req.header("x-org-id"),
      // Story 6.4: a dry run changes nothing and calls no Cloudflare API, so like a deploy plan any token scope may review
      // it (still a builder or above); the rollback itself needs the deploy scope.
      rawBody && typeof rawBody === "object" && (rawBody as { dryRun?: unknown }).dryRun === true ? "any" : "deploy",
    );
    if (!authz.ok) {
      await recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "environment.rollback",
        status: "forbidden",
        targetRef: `${project}:${envName}`,
        details: { envName, code: authz.error.code, role: authz.role },
        request: c.req.raw,
      });
      return c.json({ error: authz.error }, authz.status);
    }

    const parsedBody = RollbackEnvironmentBodySchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return c.json(refusedBody("INVALID_ROLLBACK_BODY", parsedBody.error.issues, "Nothing was changed."), 400);
    }
    const bodyData = parsedBody.data;

    const environments = await listProjectDeployEnvironments(db, {
      orgId: authz.orgId,
      projectId: project,
    });
    const envRecord = environments.find((e) => e.envName === envName) ?? null;
    if (!envRecord) {
      return c.json(
        {
          error: {
            code: "DEPLOY_TARGET_NOT_CONNECTED",
            message: `No Cloudflare deploy target is connected for project "${project}" (${envName}).`,
          },
        },
        422,
      );
    }

    const tokenMeta = await getDeployTokenMetadata(db, envRecord.target.tokenRef, authz.orgId);
    if (!tokenMeta || !isUsableDeployToken(tokenMeta)) {
      return c.json(
        {
          error: {
            code: "TOKEN_REVOKED",
            message: `Cloudflare deploy token "${envRecord.target.tokenRef}" is ${tokenMeta?.status ?? "missing"} — Reconnect in Studio.`,
          },
        },
        422,
      );
    }

    const targetRow = await db
      .prepare(
        `SELECT deploy_id, project_id, org_id, env_name, revision, build_hash, code_hash, graph_hash,
                  action, status, worker_url, version_id, database_id, actor_id, state_json, created_at
           FROM deployments
           WHERE deploy_id = ? AND project_id = ? AND ${DEPLOYMENT_OF_PROJECT_ORG}
           LIMIT 1`,
      )
      .bind(bodyData.targetDeploymentId, project)
      .first<{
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
        worker_url: string;
        version_id: string;
        database_id: string;
        actor_id: string;
        state_json: string;
        created_at: string;
      }>();

    if (!targetRow) {
      return c.json(
        {
          error: {
            code: "DEPLOYMENT_NOT_FOUND",
            message: `Historical deployment "${bodyData.targetDeploymentId}" was not found for project "${project}"`,
          },
        },
        404,
      );
    }
    // Story 6.1: a rollback returns this environment to one of its own deployments, never to another environment's.
    if (targetRow.env_name !== envName) {
      return c.json(
        {
          error: {
            code: "ROLLBACK_TARGET_OTHER_ENVIRONMENT",
            message: `Deployment "${targetRow.deploy_id}" was a deployment of ${targetRow.env_name}, not of ${envName}; nothing was changed.`,
            remediation: `Roll ${envName} back to one of its own deployments (GET .../environments/${envName}/deployments), or promote instead.`,
          },
        },
        422,
      );
    }
    // Story 13.4: only a deploy that succeeded is a rollback target, and only the newest one that succeeded is live.
    const caller = { orgId: authz.orgId, projectId: project, actorType: resolved.caller.author.type, actorId: resolved.caller.author.id };
    const notSucceeded = await refuseRollbackTargetIfNotSucceeded(targetRow, caller, (entry) => recordStudioAuditLog(db, entry));
    if (notSucceeded) return c.json({ ok: false, error: notSucceeded }, 422);

    const currentDeployRow = await db
      .prepare(
        `SELECT deploy_id, revision, build_hash, code_hash, graph_hash, state_json, created_at
           FROM deployments
           WHERE project_id = ? AND env_name = ? AND status = ? AND ${DEPLOYMENT_OF_PROJECT_ORG}
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
      )
      .bind(project, envName, SUCCEEDED_DEPLOYMENT_STATUS)
      .first<{
        deploy_id: string;
        revision: number;
        build_hash: string;
        code_hash: string;
        graph_hash: string;
        state_json: string;
        created_at: string;
      }>();

    let currentDeployedState: PersistedDeployedState = (envRecord.deployedState as PersistedDeployedState | null) ?? {};
    let targetState: PersistedDeployedState = {};
    try {
      targetState = JSON.parse(targetRow.state_json) as PersistedDeployedState;
    } catch {
      targetState = {};
    }

    const sameAccount = !isOfAnother(currentDeployedState, envRecord.target.accountId);
    const deployId = `dep_${generateUuidV7()}`;
    let beforeWrite = async () => {}; // replaced once this rollback holds the environment: nothing is written before
    const controlPlane = getStudioControlPlane(envRecord.target.accountId, c.env, appOptions.deploy, () => beforeWrite());
    const fakeControlPlane = asFakeControlPlane(controlPlane);
    const tokenResolver = createStudioTokenResolver(db, c.env);
    const resourceNames = deriveEnvironmentResourceNames(project, envRecord.target);
    const rollbackToken = async (action: string) => {
      const plainToken = await tokenResolver(envRecord.target.tokenRef, { actor: resolved.caller.author.id, deployId, action });
      fakeControlPlane?.registerToken({ token: plainToken, accountId: envRecord.target.accountId, accountName: envRecord.accountName });
      return plainToken;
    };
    /** Story 6.4 review: the migrations the environment's database itself records (read-only), or null when unreadable. */
    const signIn: { refusal?: CloudflareSignInError } = {};
    const readDatabaseMigrations = async (action: string) => (await readDatabase(action))?.found?.appliedMigrations.map((m) => m.name) ?? null;
    const readDatabase = async (action: string) => {
      try {
        if (!controlPlane.getDatabase) return null;
        const found = await controlPlane.getDatabase(envRecord.target.accountId, await rollbackToken(action), resourceNames.databaseName);
        return { found };
      } catch (error) {
        if (error instanceof CloudflareSignInError) signIn.refusal = error;
        return null;
      }
    };
    // Story 6.4 review: a data restore whose outcome could not be verified left the environment's data state unknown. Any
    // rollback (its review included) first reads the database's own migrations back and records them; until it can,
    // nothing runs.
    if (currentDeployedState.dataStateUnknown) {
      const onDatabase = await readDatabaseMigrations("reconcile_d1_state");
      if (signIn.refusal) return c.json(signInRefusalAnswer(signIn.refusal), 403);
      if (!onDatabase)
        return c.json(
          {
            ok: false,
            error: {
              code: "ENVIRONMENT_STATE_UNKNOWN",
              message: `${envName}'s data state is unknown since ${currentDeployedState.dataStateUnknown.since} (${currentDeployedState.dataStateUnknown.reason}), and its database could not be read back to reconcile it. Nothing was changed; retry once Cloudflare answers.`,
            },
          },
          409,
        );
      const { dataStateUnknown: unknown, ...known } = currentDeployedState;
      currentDeployedState = withMigrations(known, onDatabase, targetState.appliedMigrationSql);
      if (!(await saveReconciled(db, envRecord, unknown.since, currentDeployedState))) return c.json(environmentChangedMeanwhile(envName), 409);
      await recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "environment.rollback.reconcile",
        status: "succeeded",
        targetRef: `${project}:${envName}`,
        details: { envName, appliedMigrations: onDatabase },
      });
    }

    // Story 14.45: a deploy that did not end well may have run migrations that are not on record.
    const read = async () => {
      const answer = await readDatabase("reconcile_d1_state");
      return answer && (answer.found?.appliedMigrations ?? []); // an account without the database has run none
    };
    const live = await withLiveMigrations(db, envRecord, currentDeployedState, targetState.appliedMigrationSql, read);
    if (!live) {
      if (signIn.refusal) return c.json(signInRefusalAnswer(signIn.refusal), 403);
      const message = `The database of ${envName} may differ from what Studio has on record, and it could not be read. Nothing was changed; retry once Cloudflare answers.`;
      return c.json({ ok: false, error: { code: "ENVIRONMENT_STATE_UNKNOWN", message } }, 409);
    }
    currentDeployedState = live;

    // Resolve cached build artifact by build_hash without ever running assemble()
    const cachedBuild = await db
      .prepare(
        `SELECT build_hash, code_hash, graph_hash, bundle_code, files_json, assemble_count
           FROM builds
           WHERE build_hash = ? AND project_id = ?
           LIMIT 1`,
      )
      .bind(targetRow.build_hash, project)
      .first<{
        build_hash: string;
        code_hash: string;
        graph_hash: string;
        bundle_code: string;
        files_json: string;
        assemble_count: number;
      }>();

    // Story 16: never deploy a placeholder bundle in place of the target build. If this project holds no cached build
    // for the target hash, the rollback is refused rather than reported as a success.
    if (!cachedBuild) {
      return c.json(
        {
          error: {
            code: "BUILD_NOT_FOUND",
            message: `The build ${targetRow.build_hash} of deployment ${targetRow.deploy_id} is not cached for project "${project}"; rebuild and deploy instead of rolling back.`,
          },
        },
        409,
      );
    }
    const bundleCode = cachedBuild.bundle_code;
    // Story 11.20: whether the cached build was reused is worked out from what the rollback found and did (rollback-build.ts).
    const assemblesBefore = getProjectAssembleCount(project);
    const rollbackBuildReused = () =>
      rollbackReusedCachedBuild({
        targetBuildHash: targetRow.build_hash,
        cachedBuildHash: cachedBuild.build_hash,
        assemblesBefore,
        assemblesNow: getProjectAssembleCount(project),
      });

    // Story 6.1: the brick moves of the rollback. Moving back is what a rollback is for, but moving a brick forward across a
    // major (a roll forward) needs the same acknowledgement as a deploy, and a target that is not older than the live
    // deployment gets every check a deploy gets.
    const liveLock = await deployedLockOf(db, project, envRecord.buildHash);
    if (liveLock.state === "unreadable") return c.json({ error: deployedLockUnreadable(envName, liveLock.why) }, 422);
    const targetLock = await deployedLockOf(db, project, targetRow.build_hash);
    if (targetLock.state === "unreadable") return c.json({ error: deployedLockUnreadable(`${envName} (rollback target)`, targetLock.why) }, 422);
    if (liveLock.lock && targetLock.lock) {
      const notOlder = currentDeployRow !== null && currentDeployRow !== undefined && targetRow.created_at >= currentDeployRow.created_at;
      const refusals = upgradeRefusals(liveLock.lock, targetLock.lock, bodyData.acknowledgeUpgrades ?? []).filter(
        (r) => notOlder || r.code === "UPGRADE_MAJOR_REQUIRES_ACK",
      );
      if (refusals.length > 0) return c.json({ ok: false, error: upgradeRefusalError(refusals) }, 422);
    }

    // A record without its Cron Triggers leaves the ones that run; undefined when those are not on record either.
    const cronTriggersAfter = targetState.cronTriggers ?? (sameAccount ? currentDeployedState.cronTriggers : undefined);
    const currentSnapshot: RollbackPlanSnapshot = {
      deployId: currentDeployRow?.deploy_id ?? "current",
      revision: envRecord.deployedRev ?? Number(currentDeployRow?.revision ?? 0),
      buildHash: envRecord.buildHash ?? currentDeployRow?.build_hash ?? "",
      codeHash: envRecord.codeHash ?? currentDeployRow?.code_hash ?? "",
      graphHash: envRecord.graphHash ?? currentDeployRow?.graph_hash ?? "",
      appliedMigrations: currentDeployedState.appliedMigrations ?? [],
      appliedMigrationSql: currentDeployedState.appliedMigrationSql ?? {},
      entities: currentDeployedState.entities ?? [],
      queues: currentDeployedState.queues ?? [],
      cronTriggers: currentDeployedState.cronTriggers ?? [],
      workflows: (currentDeployedState.workflows ?? []).map((w) => ({
        workflowName: w.name,
        className: w.className,
      })),
      graphs: currentDeployedState.graphs ?? {},
    };

    const targetSnapshot: RollbackPlanSnapshot = {
      deployId: targetRow.deploy_id,
      revision: Number(targetRow.revision),
      buildHash: targetRow.build_hash,
      codeHash: targetRow.code_hash,
      graphHash: targetRow.graph_hash,
      appliedMigrations: targetState.appliedMigrations ?? [],
      appliedMigrationSql: targetState.appliedMigrationSql ?? {},
      entities: targetState.entities ?? [],
      queues: targetState.queues ?? [],
      cronTriggers: cronTriggersAfter ?? [],
      workflows: (targetState.workflows ?? []).map((w) => ({
        workflowName: w.name,
        className: w.className,
      })),
      graphs: targetState.graphs ?? {},
    };

    const rollbackPlan = computeRollbackPlan(envRecord.target, currentSnapshot, targetSnapshot);
    const schema = rollbackPlan.rollbackSchema;

    const rollbackFromDeploymentId = currentDeployRow?.deploy_id ?? null;

    // Story 6.4: the code goes back by default and the data is kept. Restoring the data is opt-in: the bookmark taken
    // before the migrations of the deployment being undone, with its loss window stated before anything runs.
    const restoreData = bodyData.restoreData === true;
    const foundPoint = await findRestorePoint(db, { orgId: authz.orgId, project, envName, databaseId: currentDeployedState.databaseId ?? null }, targetRow);
    const dataRestore = dataRestoreOptionOf(foundPoint, envName, targetRow.deploy_id, currentDeployedState.databaseId ?? null, Date.now());
    const review = rollbackReviewOf(restoreData, schema, dataRestore);
    const jobs = rollbackTimedJobs(JSON.parse(cachedBuild.files_json || "{}") as Record<string, string>, currentDeployedState, sameAccount);
    const { left: secretsLeft } = await secretsOfRollback(db, project, envName, currentDeployedState.secretRefs);
    const refuseRollback = async (status: 403 | 409 | 422, code: string, message: string, extra: Record<string, unknown> = {}) => {
      await recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "environment.rollback",
        status: "validation_failed",
        targetRef: `${project}:${envName}`,
        details: { envName, targetDeploymentId: targetRow.deploy_id, ...(restoreData ? { restoreData: true } : {}), code },
      });
      return c.json({ ok: false, error: { code, message, ...extra }, rollback: review, plan: rollbackPlan }, status);
    };
    // Story 11.5: the rollback is bound to the deploy the caller's dry run showed. A deploy since then is never undone
    // by a confirm that didn't see it: the caller runs the dry run again.
    if (bodyData.dryRun !== true && bodyData.expectedCurrentDeploymentId !== undefined && bodyData.expectedCurrentDeploymentId !== rollbackFromDeploymentId) {
      return refuseRollback(
        409,
        "ROLLBACK_LIVE_CHANGED",
        `${envName} has a newer deploy (${rollbackFromDeploymentId ?? "none"}) than the one this rollback was reviewed against (${bodyData.expectedCurrentDeploymentId ?? "none"}). Nothing was changed; run the dry run again.`,
        { expectedCurrentDeploymentId: bodyData.expectedCurrentDeploymentId, currentDeploymentId: rollbackFromDeploymentId },
      );
    }
    // Story 6.4 review: the target ran migrations this database does not have (a roll forward after a data restore): its
    // code would run without them, and no restore adds them (the review still shows it). It is deployed forward instead (a bookmark, then the migrations).
    if (!schema.rollbackAllowed && bodyData.dryRun !== true) {
      return refuseRollback(422, "ROLLBACK_TARGET_NEEDS_MIGRATIONS", `${schema.note} Nothing was changed.`, {
        targetMigrationsMissing: schema.targetMigrationsMissing,
      });
    }

    if (restoreData && !dataRestore.available) {
      return refuseRollback(
        409,
        dataRestore.code,
        `${dataRestore.reason} Nothing was changed; ${schema.codeOnlyAllowed ? "roll back without restoreData to revert the code only (the data is kept)." : `the code-only rollback is refused as well: ${schema.note}`}`,
      );
    }
    const restorePoint = restoreData && dataRestore.available && foundPoint !== "unproven" ? foundPoint : null;

    if (bodyData.dryRun === true) {
      return c.json(
        {
          ok: true,
          dryRun: true,
          project,
          orgId: authz.orgId,
          envName,
          targetDeploymentId: targetRow.deploy_id,
          rollbackFromDeploymentId,
          currentRevision: currentSnapshot.revision,
          targetRevision: targetSnapshot.revision,
          reusedCachedBuild: rollbackBuildReused(),
          assembleCount: getProjectAssembleCount(project),
          plan: rollbackPlan,
          rollback: review,
          ...jobs,
          secretsLeft,
          ...(restorePoint && dataRestore.available
            ? { restoreData: { fromDeploymentId: restorePoint.deploymentId, takenAt: restorePoint.createdAt, lossWindow: dataRestore.lossWindow } }
            : {}),
        },
        200,
      );
    }

    // A migration since the target that is not purely additive: older code would run on a schema it does not know.
    if (!restoreData && !schema.codeOnlyAllowed) {
      return refuseRollback(
        422,
        "ROLLBACK_NEEDS_DATA_RESTORE",
        `${schema.note} ${dataRestore.available ? `Roll back with restoreData to restore the data as well. ${dataRestore.lossWindow}` : `The data cannot be restored either: ${dataRestore.reason} Neither rollback runs; deploy a fix forward instead.`} Nothing was changed.`,
      );
    }

    // The owner confirms a data restore by typing the environment's name; an MCP token's restore needs the owner's
    // approval instead (below), whose summary states the loss window.
    if (restorePoint && dataRestore.available && resolved.caller.kind === "session" && bodyData.confirmDataLoss !== envName) {
      return refuseRollback(
        422,
        "DATA_RESTORE_CONFIRMATION_REQUIRED",
        `${dataRestore.lossWindow} To restore the data, confirm by typing the environment's name ("${envName}") as confirmDataLoss. Nothing was changed.`,
        { lossWindow: dataRestore.lossWindow, takenAt: dataRestore.takenAt },
      );
    }

    const jobsRefused = timedJobsRefusal(jobs, bodyData.confirmTimedJobs);
    if (jobsRefused) return jobsRefused;
    // AD-V8: an MCP token's rollback needs a Studio approval bound to this environment, the target deployment and
    // the deployment live now (a newer deploy since approval makes it stale).
    const rollbackGate = await gateDestructiveAction(
      c,
      resolved.caller,
      {
        orgId: authz.orgId,
        projectId: project,
        action: "rollback",
        env: envName,
        target: targetRow.deploy_id,
        blueprintRev: Number(currentSnapshot.revision ?? 0),
        // The deployment live now and the data restore (its bookmark) are what is approved: a newer deploy, or a restore
        // where a code rollback was approved, makes the approval stale.
        planFingerprint: await sha256Hex(
          JSON.stringify({
            from: rollbackFromDeploymentId ?? "none",
            accountId: envRecord.target.accountId,
            ...approvedTimedJobs(jobs, bodyData.confirmTimedJobs),
            // A data restore is another plan: an approval for the code rollback alone does not cover it.
            ...(restorePoint ? { restoreData: true, restorePointDeploymentId: restorePoint.deploymentId, bookmark: restorePoint.bookmark } : {}),
            ...(bodyData.acknowledgeUpgrades?.length ? { acknowledgeUpgrades: [...bodyData.acknowledgeUpgrades].sort() } : {}),
          }),
        ),
        summary: {
          accountId: envRecord.target.accountId,
          accountName: envRecord.accountName,
          ...approvedTimedJobs(jobs, bodyData.confirmTimedJobs),
          // Story 6.4: what the owner approves, in plain words: code only (data kept), or the data restore and its loss window.
          rollback: { kind: review.kind, dataKept: review.dataKept, summary: review.summary },
          ...(restorePoint && dataRestore.available
            ? {
                restoreData: true,
                restorePointDeploymentId: restorePoint.deploymentId,
                dataRestore: {
                  takenAt: dataRestore.takenAt,
                  ago: dataRestore.ago,
                  lossWindow: dataRestore.lossWindow,
                  ...(dataRestore.retentionWarning ? { retentionWarning: dataRestore.retentionWarning } : {}),
                },
              }
            : {}),
          migrationsSinceTarget: schema.migrationsSinceTarget.map((m) => m.name),
          targetDeploymentId: targetRow.deploy_id,
          rollbackFromDeploymentId,
          currentRevision: currentSnapshot.revision,
          targetRevision: targetSnapshot.revision,
          from: currentDeployRow
            ? { deploymentId: currentDeployRow.deploy_id, codeHash: currentDeployRow.code_hash, buildHash: currentDeployRow.build_hash }
            : null,
          to: { deploymentId: targetRow.deploy_id, codeHash: targetRow.code_hash, buildHash: targetRow.build_hash },
          // Story 6.2: the majors a roll forward acknowledges, shown to the owner in the approval.
          ...(bodyData.acknowledgeUpgrades?.length
            ? {
                acknowledgeUpgrades: bodyData.acknowledgeUpgrades,
                acknowledgedMajors: acknowledgedMajors(liveLock.lock, targetLock.lock, bodyData.acknowledgeUpgrades),
              }
            : {}),
        },
      },
      bodyData.approvalId,
    );
    if (rollbackGate) return rollbackGate;

    const stub = getBlueprintStub(c.env, project);

    const provisioner = createByocProvisioner({
      apiClient: controlPlane,
      resolveToken: async (tokenRef, context) => {
        const plainToken = await tokenResolver(tokenRef, context);
        fakeControlPlane?.registerToken({
          token: plainToken,
          accountId: envRecord.target.accountId,
          accountName: envRecord.accountName,
        });
        return plainToken;
      },
    });
    const redact = createRedactor([c.env.PX_TELEMETRY_SECRET ?? ""].filter((v) => v.length > 0));

    // Story 6.4 review: before any code changes, Cloudflare must confirm the restore point is still within Time Travel's
    // retention (the bookmark for its time). A point it no longer has changes nothing. A point of the last day is within it on
    // every plan, and Cloudflare refuses the time when the database had just been made: then its history only has to answer.
    if (restorePoint) {
      const recent = dataRestore.available && dataRestore.minutesAgo < 24 * 60;
      try {
        await controlPlane.getD1Bookmark(
          envRecord.target.accountId,
          await rollbackToken("verify_restore_point"),
          restorePoint.databaseId,
          recent ? undefined : restorePoint.createdAt.replace(/\.\d+Z$/, "Z"),
        );
      } catch (error) {
        if (error instanceof CloudflareSignInError) return refuseRollback(403, error.code, error.message);
        const why = redact(error instanceof Error ? error.message : String(error));
        return refuseRollback(
          409,
          "RESTORE_POINT_UNVERIFIED",
          `Cloudflare did not confirm the D1 restore point taken at ${restorePoint.createdAt} (${why})${recent ? "" : "; it may be past D1 Time Travel's retention"}. Nothing was changed${schema.codeOnlyAllowed ? "; roll back without restoreData to revert the code only (the data is kept)." : ", and the code-only rollback is refused as well; deploy a fix forward instead."}`,
        );
      }
    }

    const claim = heldBy(c.req.raw, await claimEnvironment(db, envRecord, deployId, false));
    beforeWrite = claim.beforeWrite;

    // Real path: every failure (bundling, reading, uploading, the secret sync, the smoke check) is a structured answer
    // with the audit row, through failRealDeploy, as for a deploy.
    const rollbackSteps: Array<{ stepName: string; action: string; resourceName: string }> = [];
    let stepsLogged: { notRecorded?: true } = {};
    let lastUpload: Awaited<ReturnType<typeof prepareRealWorkerUpload>> | null = null;
    /**
     * Uploads one build as the environment's code (the rollback's target, or, story 6.4 review, the build it replaced when a
     * required data restore failed). `live` is what runs now; `previous` the bookkeeping carried forward. Throws on failure.
     */
    const uploadCode = async (
      b: {
        buildHash: string;
        codeHash: string;
        graphHash: string;
        state: PersistedDeployedState;
        bundleCode: string;
        previous: PersistedDeployedState;
        live: { buildHash: string | null; codeHash: string | null; graphHash: string | null };
      },
      uploadDeployId: string,
      steps: Array<{ stepName: string; action: string; resourceName: string }>,
    ) => {
      const liveWorker = fakeControlPlane
        ? await fakeControlPlane.getWorkerScript(envRecord.target.accountId, "", resourceNames.scriptName)
        : await controlPlane.getScript(
            envRecord.target.accountId,
            await tokenResolver(envRecord.target.tokenRef, {
              actor: resolved.caller.author.id,
              deployId: uploadDeployId,
              action: "rollback",
            }),
            resourceNames.scriptName,
          );
      // The real client re-uploads the build as a real Worker (bundled again from its stored files), under the hash of that
      // bundle; the account's annotated hash is what it is compared with.
      const upload = fakeControlPlane
        ? null
        : await prepareRealWorkerUpload(
            {
              env: c.env,
              project,
              orgId: authz.orgId,
              envName,
              buildHash: b.buildHash,
              target: envRecord.target,
              // Exactly the vault refs the last deploy resolved each brick secret from (recorded as secretRefs), never a guess by
              // name; a ref no longer in the vault leaves that secret on the Worker untouched (a rollback never deletes a secret).
              configuredSecretValues: (await secretsOfRollback(db, project, envName, b.previous.secretRefs)).given,
              promoted: true,
              ...(b.state.kitHash ? { kitHash: b.state.kitHash } : {}), // story 11.2: compose with exactly the recorded kit
              appOrigin: await workersDevOriginFor({
                controlPlane,
                target: envRecord.target,
                project,
                tokenResolver,
                actorId: resolved.caller.author.id,
                deployId: uploadDeployId,
              }),
            },
            deployContext,
          );
      lastUpload = upload;
      const nextCodeHash = upload?.bundleSha ?? b.codeHash;
      const effectiveCurrentCodeHash = liveWorker?.sha256 || (fakeControlPlane ? b.live.codeHash : null) || null;

      // Read last, so what is undone is what was reviewed (and, for an agent, approved).
      const newer = uploadDeployId === deployId && (await liveDeploymentChanged(db, { project, orgId: authz.orgId, envName }, rollbackFromDeploymentId));
      if (newer) throw new StudioDeployRefusal("ROLLBACK_LIVE_CHANGED", newer, 409);
      if (uploadDeployId === deployId) await claim.refuseNewerRecord();
      const previous = claim.known(b.previous);
      const uploadAgain = upload !== null && claim.uploadAgain(previous, upload.bundleSha);
      if (upload) await claim.willChange(c.env.PX_TELEMETRY_SECRET!, upload.secrets, previous, false);
      else await claim.beforeWrite(); // the fake does not say when it writes
      const applied = await provisioner.apply({
        target: envRecord.target,
        project,
        actor: resolved.caller.author.id,
        deployId: uploadDeployId,
        buildHash: b.buildHash,
        codeHash: nextCodeHash,
        graphHash: b.graphHash,
        bundle: {
          code: upload?.bundleCode ?? b.bundleCode,
          ...composedBundleParts(upload),
          sha256: nextCodeHash,
          // A rollback re-uploads the build's assets with its code, so the page goes back with it.
          ...(upload && upload.assets.length > 0 ? { assets: upload.assets } : {}),
          ...(upload?.identity ? { identity: upload.identity } : {}),
        },
        migrations: [],
        queues: b.state.queues ?? [],
        ...(b.state.cronTriggers ? { cronTriggers: b.state.cronTriggers } : {}), // a record without them leaves the schedules alone
        workflows: upload?.workflows ?? b.state.workflows ?? [],
        graphs: b.state.graphs ?? {},
        schedules: b.state.cronTriggers ?? [],
        // Real path: secrets are synced after the upload by completeRealDeploy, as for a deploy (the ones the Worker lacks ride on the upload).
        secrets: {},
        ...(upload
          ? { uploadSecrets: upload.secrets, workerBindings: upload.workerBindings, trustedVersionIds: previous.studioVersionIds ?? [], uploadAgain }
          : {}),
        ...(upload
          ? {
              changedUploadSecrets: await changedUploadSecrets(
                c.env.PX_TELEMETRY_SECRET!,
                project,
                envRecord.target.envName,
                upload.secrets,
                previous.secretHashes,
              ),
            }
          : {}),
        ...(upload && upload.compatibilityFlags.length > 0 ? { compatibilityFlags: upload.compatibilityFlags } : {}),
        ...(uploadDeployId === deployId ? { onDatabaseRead: (live) => claim.refuseOtherMigrations(currentDeployedState, live) } : {}),
        // Real path: what is deployed is read from the account, as for a deploy.
        envState: upload
          ? { deployedRev: envRecord.deployedRev }
          : {
              deployedRev: envRecord.deployedRev,
              currentBuildHash: effectiveCurrentCodeHash === nextCodeHash && b.live.graphHash === b.graphHash ? "force_restore_rollback" : b.live.buildHash,
              currentCodeHash: effectiveCurrentCodeHash,
              currentGraphHash: effectiveCurrentCodeHash === nextCodeHash ? "force_graph_restore" : b.live.graphHash,
              databaseExists: true,
              appliedMigrations: b.state.appliedMigrations ?? [],
              existingQueues: b.previous.queues ?? [],
              currentCrons: b.previous.cronTriggers ?? [],
              existingWorkflows: (b.previous.workflows ?? []).map((w) => ({
                workflowName: w.name,
                className: w.className,
              })),
            },
        onStep: async (step) => {
          steps.push({ stepName: step.stepName, action: step.action, resourceName: step.resourceName });
          const at = { stepId: `dstep_${generateUuidV7()}`, deployId: uploadDeployId, project, envName };
          stepsLogged = { ...stepsLogged, ...(await recordDeploymentStep(db, at, step)) };
        },
      });
      if (!upload) return { applyResult: applied, upload, secretHashes: undefined, studioVersionIds: undefined };
      // the same secret sync and keyed smoke check as a deploy, and the bookkeeping carried forward
      const completed = await completeRealDeploy(
        {
          env: c.env,
          project,
          target: envRecord.target,
          deployId: uploadDeployId,
          actorId: resolved.caller.author.id,
          controlPlane,
          tokenResolver,
          upload,
          applied,
          previous,
          mode: "rollback",
        },
        deployContext,
      );
      return { applyResult: completed.result, upload, secretHashes: completed.secretHashes, studioVersionIds: completed.studioVersionIds };
    };

    let applyResult!: Awaited<ReturnType<typeof provisioner.apply>>;
    let rollbackUpload: Awaited<ReturnType<typeof prepareRealWorkerUpload>> | null = null;
    let rollbackSecretHashes: Record<string, string> | undefined;
    let rollbackStudioVersionIds: string[] | undefined;
    // restoreData: the code is rolled back first; D1 is restored only after that succeeded.
    let restoredData: { bookmark: string; previousBookmark: string | null; databaseId: string; fromDeploymentId: string } | null = null;
    try {
      const done = await uploadCode(
        {
          buildHash: targetRow.build_hash,
          codeHash: targetRow.code_hash,
          graphHash: targetRow.graph_hash,
          state: targetState,
          bundleCode,
          previous: currentDeployedState,
          live: { buildHash: envRecord.buildHash, codeHash: envRecord.codeHash, graphHash: envRecord.graphHash },
        },
        deployId,
        rollbackSteps,
      );
      applyResult = done.applyResult;
      rollbackUpload = done.upload;
      rollbackSecretHashes = done.secretHashes;
      rollbackStudioVersionIds = done.studioVersionIds;
    } catch (error) {
      if (fakeControlPlane) throw error;
      const upload = lastUpload as Awaited<ReturnType<typeof prepareRealWorkerUpload>> | null;
      return failRealDeploy(claim.stopped ?? error, {
        db,
        orgId: authz.orgId,
        project,
        envName,
        deployId,
        caller: resolved.caller,
        controlPlane,
        steps: rollbackSteps,
        hideValues: [c.env.PX_TELEMETRY_SECRET ?? "", ...Object.values(upload?.secrets ?? {})],
        action: "environment.rollback",
      });
    }

    const reusedBuild = rollbackBuildReused();

    // The code is rolled back; now the data. A restore that fails is verified against the database itself (its answer may
    // be lost after Cloudflare restored), before anything is recorded. Story 14.55: Studio writes a row just before it, which
    // a restore takes back; its migrations tell only when they changed. A bookmark can't tell: it moves on without a write.
    let restoreFailure: string | null = null;
    let restoreOutcome: "restored" | "not_restored" | "unknown" | null = null;
    let revertFailure: string | null = null;
    let restoreAnswerLost = false;
    let unknownBecause = "";
    let undoBookmark: string | null = null; // the database just before the restore, for when its answer is lost
    if (restorePoint) {
      const { accountId } = envRecord.target;
      const markedAt = new Date().toISOString();
      const unread = (cause: unknown) => (
        console.error("before a data restore:", deployId, redact(cause instanceof Error ? cause.message : String(cause))),
        null
      );
      const mark = async () => {
        if (!controlPlane.recordDeployState) return null;
        const token = await rollbackToken("restore_d1");
        await controlPlane.recordDeployState(accountId, token, resourceNames.scriptName, resourceNames.databaseName, { buildHash: targetRow.build_hash });
        return markedAt;
      };
      const marked = await mark().catch(unread);
      undoBookmark = await rollbackToken("restore_d1")
        .then((token) => controlPlane.getD1Bookmark(accountId, token, restorePoint.databaseId))
        .catch(unread);
      try {
        const restored = await controlPlane.restoreD1(
          envRecord.target.accountId,
          await rollbackToken("restore_d1"),
          restorePoint.databaseId,
          restorePoint.bookmark,
        );
        restoredData = {
          bookmark: restorePoint.bookmark,
          previousBookmark: restored.previous_bookmark,
          databaseId: restorePoint.databaseId,
          fromDeploymentId: restorePoint.deploymentId,
        };
        restoreOutcome = "restored";
      } catch (error) {
        restoreFailure = redact(error instanceof Error ? error.message : String(error));
        const sameKeyed = (a: string[], b: string[]) => {
          const setA = new AppliedMigrationSet(a);
          const setB = new AppliedMigrationSet(b);
          return a.every((n) => setB.has(n)) && b.every((n) => setA.has(n));
        };
        let onDatabase: string[] | null = null;
        const readWhetherItWentBack = async (): Promise<boolean | null> => {
          const found = (await readDatabase("verify_restore_d1"))?.found;
          onDatabase = found?.appliedMigrations.map((m) => m.name) ?? null;
          if (marked && found?.recordedAt) return found.recordedAt < marked;
          if (onDatabase === null) return null;
          const asTarget = sameKeyed(onDatabase, targetState.appliedMigrations ?? []);
          return asTarget === sameKeyed(onDatabase, currentDeployedState.appliedMigrations ?? []) ? null : asTarget;
        };
        let wentBack = await readWhetherItWentBack();
        // Without a refusal from Cloudflare the restore may still be running (it takes a second or two): looked at once more.
        const { status } = error as { status?: unknown };
        const refusedByCloudflare = typeof status === "number" && status >= 400 && status < 500;
        if (!wentBack && !refusedByCloudflare && !fakeControlPlane) {
          await (appOptions.deploy?.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))))(RESTORE_SETTLES_MS);
          wentBack = await readWhetherItWentBack();
        }
        restoreOutcome = wentBack === null ? "unknown" : wentBack ? "restored" : "not_restored";
        if (wentBack) {
          // the restore happened; only its answer was lost
          restoredData = {
            bookmark: restorePoint.bookmark,
            previousBookmark: undoBookmark,
            databaseId: restorePoint.databaseId,
            fromDeploymentId: restorePoint.deploymentId,
          };
          restoreAnswerLost = true;
          restoreFailure = null;
        } else if (wentBack === null) {
          unknownBecause = onDatabase ? "what the database holds does not show whether it happened" : "the database could not be read back";
        }
      }
    }

    // Story 6.4 review: this rollback needed the data restore (its code is refused on the current schema) and D1 was not
    // restored: the code it replaced goes back, so the older code never stays on a schema it was refused on.
    if (restorePoint && restoreOutcome === "not_restored" && !schema.codeOnlyAllowed) {
      const revertId = `dep_${generateUuidV7()}`;
      try {
        const fromBuild = envRecord.buildHash
          ? await db
              .prepare("SELECT bundle_code FROM builds WHERE build_hash = ? AND project_id = ? LIMIT 1")
              .bind(envRecord.buildHash, project)
              .first<{ bundle_code: string }>()
          : null;
        if (!fromBuild || !envRecord.buildHash) throw new Error(`the build it replaced (${envRecord.buildHash ?? "none"}) is not cached`);
        const reverted = await uploadCode(
          {
            buildHash: envRecord.buildHash,
            codeHash: envRecord.codeHash ?? "",
            graphHash: envRecord.graphHash ?? "",
            state: currentDeployedState,
            bundleCode: fromBuild.bundle_code,
            previous: {
              ...currentDeployedState,
              ...(rollbackSecretHashes ? { secretHashes: rollbackSecretHashes } : {}),
              ...(rollbackStudioVersionIds ? { studioVersionIds: rollbackStudioVersionIds } : {}),
            },
            live: { buildHash: targetRow.build_hash, codeHash: rollbackUpload?.bundleSha ?? targetRow.code_hash, graphHash: targetRow.graph_hash },
          },
          revertId,
          [],
        );
        // the environment stays on the deployment it had; only the bookkeeping of the new upload is carried
        const revertedState: PersistedDeployedState = {
          ...currentDeployedState,
          ...claim.account(currentDeployedState),
          workerUrl: reverted.applyResult.url,
          versionId: reverted.applyResult.versionId,
          ...(reverted.secretHashes ? { secretHashes: reverted.secretHashes } : {}),
          ...(reverted.studioVersionIds ? { studioVersionIds: reverted.studioVersionIds } : {}),
          ...(reverted.upload ? { liveCodeHash: reverted.upload.bundleSha } : {}),
        };
        const unsaved = await saveRevert(db, envRecord, revertedState, reverted.applyResult, claim, seesPrivateDetails(resolved.caller, authz.role));
        await recordStudioAuditLog(db, {
          orgId: authz.orgId,
          projectId: project,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "environment.rollback.restore_data",
          status: "failed",
          targetRef: `${project}:${envName}`,
          details: {
            deployId,
            revertDeployId: revertId,
            targetDeploymentId: targetRow.deploy_id,
            restorePointDeploymentId: restorePoint.deploymentId,
            codeRolledBack: false,
            codeRevertedTo: rollbackFromDeploymentId,
            dataRestored: false,
            message: restoreFailure,
            ...unsaved.details,
          },
        }).catch((cause: unknown) => console.error("code put back was not logged:", revertId, cause));
        return c.json(
          {
            ok: false,
            error: {
              code: "DATA_RESTORE_FAILED",
              message: `The data restore failed (${restoreFailure}) and D1 was not restored (it was read back to confirm it). This rollback needed it, because the older code is refused on the current schema, so the code it replaced was put back${rollbackFromDeploymentId ? ` (deployment ${rollbackFromDeploymentId})` : ""}: nothing changed for the app. ${unsaved.sentence ?? "Retry the rollback with restoreData."}`,
              codeRolledBack: false,
              codeRevertedTo: rollbackFromDeploymentId,
              dataRestored: false,
              restorePointDeploymentId: restorePoint.deploymentId,
            },
            rollback: review,
          },
          502,
        );
      } catch (error) {
        // the rollback stays recorded below (its code is what runs), with this failure in the answer
        revertFailure = redact(error instanceof Error ? error.message : String(error));
      }
    }

    // Ensure the fake's metadata matches the restored target revision state (the real account was written by apply). Its
    // migrations are left as they are: a code rollback keeps them, and a data restore already put back the bookmark's.
    fakeControlPlane?.recordEnvironmentMetadata(envRecord.target.accountId, resourceNames.scriptName, resourceNames.databaseName, {
      buildHash: targetRow.build_hash,
      codeHash: targetRow.code_hash,
      graphHash: targetRow.graph_hash,
      graphs: targetState.graphs ?? {},
      ...(cronTriggersAfter ? { schedules: cronTriggersAfter } : {}),
    });
    if (cronTriggersAfter) fakeControlPlane?.mutateCronTriggersOutOfBand(envRecord.target.accountId, resourceNames.scriptName, cronTriggersAfter);

    const nowIso = new Date().toISOString();
    const targetRevision = Number(targetRow.revision);
    const statusMessage = `Rolled back to r${targetRevision}${secretsLeftNote(secretsLeft)}`;

    // Story 6.4: a code rollback leaves the database as it is, so its migrations stay on record (a later deploy must not
    // run them again); a data restore put the database back to before them, so the target's are on record.
    const migrationsOnRecord = restoredData ? targetState : currentDeployedState;
    const nextDeployedState: PersistedDeployedState = {
      ...claim.account(currentDeployedState),
      appliedMigrations: migrationsOnRecord.appliedMigrations ?? [],
      appliedMigrationSql: migrationsOnRecord.appliedMigrationSql ?? {},
      ...(migrationsOnRecord.tablesRead ? { tablesRead: migrationsOnRecord.tablesRead } : {}),
      queues: targetState.queues ?? [],
      ...(cronTriggersAfter ? { cronTriggers: cronTriggersAfter } : {}),
      ...(jobs.timedJobs ? { timedJobs: jobs.timedJobs.inBuild ?? jobs.timedJobs.jobs.map((j) => j.id) } : {}),
      workflows: targetState.workflows ?? [],
      graphs: targetState.graphs ?? {},
      entities: targetState.entities ?? [],
      pendingCustomMigrations: [],
      workerUrl: applyResult.url,
      versionId: applyResult.versionId,
      databaseId: applyResult.databaseId,
      deployedAt: nowIso,
      deployedBy: resolved.caller.author.id,
      rollbackFromDeploymentId,
      lastAction: "rollback",
      liveWithoutRedeploy: applyResult.liveWithoutRedeploy,
      // the real path's bookkeeping is carried through a rollback: the secrets it bound, and the bundle it uploaded
      ...(rollbackSecretHashes ? { secretHashes: rollbackSecretHashes } : {}),
      ...(rollbackStudioVersionIds ? { studioVersionIds: rollbackStudioVersionIds } : {}),
      // the bindings did not change: the refs the Worker's brick secrets come from are carried forward
      ...(currentDeployedState.secretRefs ? { secretRefs: currentDeployedState.secretRefs } : {}),
      ...(rollbackUpload ? { liveCodeHash: rollbackUpload.bundleSha } : {}),
      ...kitRecordOf(rollbackUpload), // the replayed kit, so a later rollback to this one replays it too
      noChanges: false,
      reusedCachedBuild: reusedBuild,
      // The way back from a data restore is kept with the record of it: the audit row comes after and may not be written.
      ...(restoredData ? { lastDataRestore: { deployId, at: nowIso, bookmark: restoredData.bookmark, previousBookmark: restoredData.previousBookmark } } : {}),
      // Story 6.4 review: whether D1 was restored is unknown: deploys are refused until a rollback review reconciles
      ...(restoreOutcome === "unknown"
        ? {
            dataStateUnknown: { since: nowIso, reason: `a data restore failed (${restoreFailure ?? "no answer"}) and ${unknownBecause}` },
            ...(restorePoint
              ? { lastDataRestore: { deployId, at: nowIso, bookmark: restorePoint.bookmark, previousBookmark: undoBookmark, outcome: "unknown" as const } }
              : {}),
          }
        : {}),
    };

    await recordOnEnvironment(db, {
      environment: envRecord,
      caller: resolved.caller,
      deployId,
      action: "environment.rollback",
      record: {
        revision: targetRevision,
        buildHash: targetRow.build_hash,
        codeHash: targetRow.code_hash,
        graphHash: targetRow.graph_hash,
        state: nextDeployedState,
        at: nowIso,
      },
      history: {
        action: "rollback",
        reusedCachedBuild: reusedBuild,
        liveWithoutRedeploy: applyResult.liveWithoutRedeploy,
        noChanges: false,
        rollbackFrom: rollbackFromDeploymentId,
      },
      made: applyResult,
      claim,
      privateDetails: seesPrivateDetails(resolved.caller, authz.role),
      ...(restorePoint && restoreOutcome
        ? {
            data: {
              outcome: restoreOutcome,
              point: restorePoint,
              previousBookmark: restoreOutcome === "unknown" ? undoBookmark : (restoredData?.previousBookmark ?? null),
              failure: restoreFailure,
              revertFailure,
            },
          }
        : {}),
    });

    await stub
      .fetch(`http://blueprint-do/deploy-broadcast?project=${encodeURIComponent(project)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          event: "completed",
          deployId,
          rollbackFromDeploymentId,
          targetDeploymentId: targetRow.deploy_id,
          envName,
          revision: targetRevision,
          buildHash: targetRow.build_hash,
          codeHash: targetRow.code_hash,
          graphHash: targetRow.graph_hash,
          action: "rollback",
          status: "succeeded",
          statusMessage,
          reusedCachedBuild: reusedBuild,
          liveWithoutRedeploy: applyResult.liveWithoutRedeploy,
          steps: applyResult.steps,
        }),
      })
      .catch(() => {});

    const logged = await recordedAfter(() =>
      recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "environment.rollback",
        status: "succeeded",
        targetRef: `${project}:${envName}`,
        details: {
          deployId,
          rollbackFromDeploymentId,
          targetDeploymentId: targetRow.deploy_id,
          envName,
          revision: targetRevision,
          buildHash: targetRow.build_hash,
          reusedCachedBuild: reusedBuild,
          dataKept: restoreOutcome === "unknown" ? "unknown" : restoredData === null,
          ...(secretsLeft.length > 0 ? { secretsLeft } : {}),
          ...(restoredData
            ? {
                restoreData: true,
                ...(dataRestore.available ? { lossWindow: dataRestore.lossWindow } : {}),
                restorePointDeploymentId: restoredData.fromDeploymentId,
                bookmark: restoredData.bookmark,
                previous_bookmark: restoredData.previousBookmark,
              }
            : {}),
          ...(restoreFailure && restorePoint
            ? { restoreData: true, dataRestored: restoreOutcome === "unknown" ? "unknown" : false, restorePointDeploymentId: restorePoint.deploymentId }
            : {}),
        },
      }),
    );

    if (restoreFailure && restorePoint && restoreOutcome === "unknown") {
      const alsoLogged = await recordedAfter(() =>
        recordStudioAuditLog(db, {
          orgId: authz.orgId,
          projectId: project,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "environment.rollback.restore_data",
          status: "unknown",
          targetRef: `${project}:${envName}`,
          details: {
            deployId,
            targetDeploymentId: targetRow.deploy_id,
            restorePointDeploymentId: restorePoint.deploymentId,
            bookmark: restorePoint.bookmark,
            previous_bookmark: undoBookmark,
            message: restoreFailure,
          },
        }),
      );
      return c.json(
        {
          ok: false,
          ...stepsLogged,
          ...logged,
          ...alsoLogged,
          error: {
            code: "DATA_RESTORE_STATE_UNKNOWN",
            message: `The code was rolled back to r${targetRevision} (deployment ${deployId}). The data restore failed (${restoreFailure}) and ${unknownBecause}, so whether D1 was restored is unknown. Check whether rows written after ${restorePoint.createdAt} are still in the database.${undoBookmark ? ` The bookmark from just before is ${undoBookmark}: restoring to it brings back the data as it was then.` : ""}${schema.codeOnlyAllowed ? "" : " If they are, the older code runs on a newer database than it knows: roll back again with restoreData, or deploy forward."} ${envName} is marked as unknown and deploys are refused until a rollback review reads the database again and reconciles.`,
            codeRolledBack: true,
            dataRestored: "unknown",
            ...(undoBookmark ? { previous_bookmark: undoBookmark } : {}),
            deployId,
            restorePointDeploymentId: restorePoint.deploymentId,
          },
        },
        502,
      );
    }

    if (restoreFailure && restorePoint) {
      const alsoLogged = await recordedAfter(() =>
        recordStudioAuditLog(db, {
          orgId: authz.orgId,
          projectId: project,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "environment.rollback.restore_data",
          status: "failed",
          targetRef: `${project}:${envName}`,
          details: {
            deployId,
            targetDeploymentId: targetRow.deploy_id,
            restorePointDeploymentId: restorePoint.deploymentId,
            bookmark: restorePoint.bookmark,
            codeRolledBack: true,
            dataRestored: false,
            message: restoreFailure,
          },
        }),
      );
      return c.json(
        {
          ok: false,
          ...stepsLogged,
          ...logged,
          ...alsoLogged,
          error: {
            code: "DATA_RESTORE_FAILED",
            message: `The code was rolled back to r${targetRevision} (deployment ${deployId}), but the data was not restored: ${restoreFailure}. D1 is as it was before the rollback (it was read back to confirm it)${schema.codeOnlyAllowed ? "; the older code runs on it as a code rollback would. Retry with restoreData to restore the data." : `. Putting the code back to the deployment it replaced failed too (${revertFailure ?? "unknown"}), so the older code may be running on a schema it was refused on: retry with restoreData, or deploy forward now.`}`,
            codeRolledBack: true,
            dataRestored: false,
            ...(schema.codeOnlyAllowed ? {} : { revertFailed: true }),
            deployId,
            restorePointDeploymentId: restorePoint.deploymentId,
          },
        },
        502,
      );
    }

    // The rollback is done and recorded: a failure to read it back is not one of the rollback.
    const readBack = async () => {
      const updatedEnvs = await listProjectDeployEnvironments(db, { orgId: authz.orgId, projectId: project });
      const stateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
      const currentHashes = await computeCurrentBlueprintArtifactHashes(db, project, (await stateRes.json()) as ProjectStatePayload, deployContext);
      const updatedEnvRecord = updatedEnvs.find((e) => e.envName === envName) ?? envRecord;
      return enrichEnvironmentWithDriftAndHistory(db, project, updatedEnvRecord, currentHashes, c.env, deployContext);
    };
    const enrichedEnv = await readBack().catch((cause: unknown) => {
      console.error("a rollback was recorded but not read back:", deployId, cause instanceof Error ? cause.message : cause);
      return null;
    });

    return c.json(
      {
        ok: true,
        ...stepsLogged,
        ...logged,
        deployId,
        rollbackFromDeploymentId,
        targetDeploymentId: targetRow.deploy_id,
        project,
        orgId: authz.orgId,
        envName,
        revision: targetRevision,
        buildHash: targetRow.build_hash,
        codeHash: targetRow.code_hash,
        graphHash: targetRow.graph_hash,
        action: "rollback",
        statusMessage,
        reusedCachedBuild: reusedBuild,
        assembleCount: getProjectAssembleCount(project),
        liveWithoutRedeploy: applyResult.liveWithoutRedeploy,
        steps: applyResult.steps,
        plan: rollbackPlan,
        secretsLeft,
        rollback: review,
        // restoreData: D1 is back at the bookmark; previous_bookmark restores the data as it was just before (the undo token).
        ...(restoredData
          ? {
              restoreData: {
                restored: true,
                fromDeploymentId: restoredData.fromDeploymentId,
                bookmark: restoredData.bookmark,
                // the restore's answer was lost; the database shows it happened
                ...(restoreAnswerLost ? { answerLost: true } : {}),
              },
              ...(restoredData.previousBookmark !== null ? { previous_bookmark: restoredData.previousBookmark } : {}),
            }
          : {}),
        deployment: enrichedEnv?.deployments.find((d) => d.deployId === deployId) ?? {
          deployId,
          rollbackFromDeploymentId,
          revision: targetRevision,
          buildHash: targetRow.build_hash,
          codeHash: targetRow.code_hash,
          graphHash: targetRow.graph_hash,
          action: "rollback",
          status: "succeeded",
          reusedCachedBuild: reusedBuild,
        },
        ...(enrichedEnv ? { environment: accountAsSeen(enrichedEnv, seesPrivateDetails(resolved.caller, authz.role)) } : {}),
      },
      200,
    );
  });

  return router;
}
