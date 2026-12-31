// Issue #218: the environments of an organization and of a project, a deploy's plan and its upgrades, moved from index.ts.
import { Hono } from "hono";
import { z } from "zod";
import { withHighWaterMarks } from "@tangebricks/assembler";
import { authorizeOrgTokenCustody } from "../org-token-custody.ts";
import { readEnvironmentsAndRepair } from "../misrecorded-environments.ts";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { studioSandboxPlatformFor } from "../studio-sandbox-platform.ts";
import { loadProjectSandboxSummary } from "../sandbox-summary.ts";
import { accountAsSeen, seesPrivateDetails } from "../audit-details.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import { lastDeployOf } from "../deploy/environment-claim.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import type { DeployContext } from "../deploy/context.ts";
import { accountPlanProbeCache } from "../deploy/account-plan-cache.ts";
import { AcknowledgeUpgradesSchema } from "../deploy/request-schemas.ts";
import { deployedLockHistory, deployedLockOf, deployedLockUnreadable } from "../deploy/deployed-locks.ts";
import type { PersistedDeployedState } from "../deploy/deployed-state.ts";
import { computeCurrentBlueprintArtifactHashes, enrichEnvironmentWithDriftAndHistory } from "../deploy/environment-status.ts";
import { isDeployFallbackToken } from "../deploy/fallback-token.ts";
import { buildEnvironmentPlanContext } from "../deploy/plan-context.ts";
import { previewBuild } from "../deploy/ships-preview.ts";
import { shownPlanOf } from "../deploy/shown-plan.ts";
import { upgradeReviewFor, upgradeSummary } from "../deploy/upgrades.ts";
import {
  createStudioTokenResolver,
  isUsableDeployToken,
  listOrgDeployTokens,
  listProjectDeployEnvironments,
  upsertProjectDeployEnvironments,
} from "../security/token-vault.ts";
import { DeployEnvNameSchema } from "../../../../packages/deploy/src/target.ts";
import { AccountPlanTokenUnavailable, checkAccountPlan, pendingPlanHints } from "../../../../packages/deploy/src/account-plan.ts";
import { getStudioControlPlane } from "../deploy-client.ts";

const EnvironmentPlanBodySchema = z
  .object({
    rev: z.number().int().min(0).optional(),
    revision: z.number().int().min(0).optional(),
    orgId: z.string().min(1).max(128).optional(),
    acknowledgeUpgrades: AcknowledgeUpgradesSchema.optional(),
    migrations: z
      .array(
        z.object({
          name: z.string().min(1).max(200).optional(),
          migrationName: z.string().min(1).max(200).optional(),
          sql: z.string().min(1),
          sha256: z.string().optional(),
        }),
      )
      .optional(),
    pendingMigrations: z
      .array(
        z.object({
          name: z.string().min(1).max(200).optional(),
          migrationName: z.string().min(1).max(200).optional(),
          sql: z.string().min(1),
          sha256: z.string().optional(),
        }),
      )
      .optional(),
  })
  .optional();

/** Lists the environments, plans a deploy and shows which bricks could be upgraded. Nothing here deploys. */
export function createEnvironmentRoutes(deployContext: DeployContext) {
  const { catalog, appOptions } = deployContext;
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/orgs/:orgId/environments", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "read");
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const projectId = c.req.query("projectId") ?? c.req.query("project") ?? undefined;
    const environments = await listProjectDeployEnvironments(db, {
      orgId,
      projectId,
    });
    const tokens = await listOrgDeployTokens(db, orgId);
    const activeToken = tokens.find((t) => isUsableDeployToken(t)) ?? null;
    const details = seesPrivateDetails(resolved.caller, authz.role);

    return c.json(
      {
        orgId,
        activeToken: accountAsSeen(activeToken, details),
        tokens: tokens.map((token) => accountAsSeen(token, details)),
        environments: environments.map((environment) => accountAsSeen(environment, details)),
      },
      200,
    );
  });

  router.get("/api/projects/:project/environments", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const saved = await readEnvironmentsAndRepair(db, project, authz.orgId);
    let { environments } = saved;
    const tokens = await listOrgDeployTokens(db, authz.orgId);
    const activeToken = tokens.find(isDeployFallbackToken) ?? null;

    if (environments.length === 0 && activeToken) {
      environments = await upsertProjectDeployEnvironments(db, {
        orgId: authz.orgId,
        projectIds: [project],
        accountId: activeToken.accountId,
        accountName: activeToken.accountName,
        tokenRef: activeToken.tokenRef,
      });
    }

    const stub = getBlueprintStub(c.env, project);
    const stateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
    const current = (await stateRes.json()) as ProjectStatePayload;
    const currentHashes = await computeCurrentBlueprintArtifactHashes(db, project, current, deployContext);

    const enrichedEnvironments = [];
    for (const envRec of environments) {
      enrichedEnvironments.push(await enrichEnvironmentWithDriftAndHistory(db, project, envRec, currentHashes, c.env, deployContext));
    }

    const sandbox = await loadProjectSandboxSummary(db, project, () => studioSandboxPlatformFor(c.env, project));
    const details = seesPrivateDetails(resolved.caller, authz.role);

    return c.json(
      {
        project,
        orgId: authz.orgId,
        currentRevision: current.revision,
        activeToken: accountAsSeen(activeToken, details),
        environments: enrichedEnvironments.map((environment) => accountAsSeen(environment, details)),
        ...saved.repair,
        sandbox,
      },
      200,
    );
  });

  router.post("/api/projects/:project/environments/:envName/plan", async (c) => {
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

    const rawBody = await c.req.json().catch(() => undefined);
    const parsedBody = EnvironmentPlanBodySchema.safeParse(rawBody);
    const bodyData = parsedBody.success ? parsedBody.data : undefined;

    const customMigs = bodyData?.migrations ?? bodyData?.pendingMigrations;
    const authz = await authorizeProjectAccess(
      db,
      resolved.caller,
      project,
      // Story 16 (C1): planning a deploy is a builder-or-higher action (a viewer gets 403). A plan with custom migrations
      // needs the edit scope; a plain plan accepts any valid token scope, as before.
      "mutate",
      bodyData?.orgId ?? c.req.query("orgId") ?? c.req.header("x-org-id"),
      customMigs && customMigs.length > 0 ? "edit" : "any",
    );
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }
    // Story 11.4: Production is reached by promoting what Preview runs, so its plan is the promote's plan: Preview's
    // deployed build (its diff, majors, destructive migrations and notes), as POST promote ships it. With nothing on
    // Preview yet, the plan is of the head revision, as before.
    const promoted = envName === "production" ? await previewBuild(db, authz.orgId, project) : null;
    const ctx = await buildEnvironmentPlanContext(
      {
        env: c.env,
        project,
        orgId: authz.orgId,
        envName,
        ...(promoted ? { promoted, allowPreviewScopedSecrets: true } : {}),
        customMigrationsInput: customMigs,
        persistCustomMigrations: Boolean(customMigs && customMigs.length > 0),
        ...(bodyData?.acknowledgeUpgrades ? { acknowledgeUpgrades: bodyData.acknowledgeUpgrades } : {}),
      },
      deployContext,
    );

    if (!ctx.ok) {
      await recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "environment.deploy",
        status: "validation_failed",
        details: {
          envName,
          code: ctx.error.code,
          ...(resolved.caller.author.client ? { client: resolved.caller.author.client } : {}),
        },
      });
      return c.json({ error: ctx.error }, ctx.status);
    }

    // Story 6.18: when a brick's planHints apply (its setting left unset by the blueprint), the account's plan is read with
    // the deploy token and the hint is shown if the account is on that plan. Shown only: never applied, never blocking; a
    // token without Billing Read gives "plan unknown".
    const planHints = ctx.nextLock
      ? pendingPlanHints({ catalog, lock: ctx.nextLock, previousLock: ctx.previousLock, blueprintBricks: ctx.current.state.bricks ?? [] })
      : [];
    const accountPlan = await checkAccountPlan(
      planHints,
      async () => {
        const controlPlane = getStudioControlPlane(ctx.envRecord.target.accountId, c.env, appOptions.deploy);
        if (!controlPlane.getAccountSubscriptions) throw new Error("this Cloudflare client cannot read subscriptions");
        let token: string;
        try {
          token = await createStudioTokenResolver(db, c.env)(ctx.envRecord.target.tokenRef, {
            actor: resolved.caller.author.id,
            deployId: "plan_check",
            action: "plan",
          });
        } catch {
          throw new AccountPlanTokenUnavailable();
        }
        return controlPlane.getAccountSubscriptions(ctx.envRecord.target.accountId, token);
      },
      // Keyed by account and token: another token for the account (with or without Billing Read) is probed again.
      { key: `${ctx.envRecord.target.accountId.toLowerCase()}:${ctx.envRecord.target.tokenRef}`, store: accountPlanProbeCache },
    );

    return c.json(
      {
        ...ctx.plan,
        ...(await lastDeployOf(db, ctx.envRecord)),
        ...(ctx.databaseNotRead ? { databaseNotRead: true } : {}),
        ...(accountPlan ? { accountPlan } : {}),
        project,
        orgId: authz.orgId,
        envName,
        // Story 11.4: a plan of Preview's build is of the revision that build was made from (what ships), not the head's.
        revision: ctx.current.revision,
        shown: await shownPlanOf(ctx),
        headRevision: ctx.headRevision,
        deployedRev: ctx.envRecord.deployedRev,
        codeHash: ctx.codeHash,
        graphHash: ctx.graphHash,
        reusedCachedBuild: ctx.reusedCachedBuild,
        // Story 11.4: this plan is of Preview's deployed build (what promoting ships), not a build of the head revision.
        ...(promoted ? { promotedFromEnv: "preview" as const } : {}),
        assembleCount: ctx.assembleCount,
        liveWithoutRedeploy: ctx.plan.action === "hot_apply_graphs",
        workflowCount: ctx.workflows.length,
        identity: ctx.current.state.identity,
        preflight: { ...ctx.preflight, tokenPermissions: accountAsSeen(ctx.preflight.tokenPermissions, seesPrivateDetails(resolved.caller, authz.role)) },
        environment: accountAsSeen(ctx.envRecord, seesPrivateDetails(resolved.caller, authz.role)),
        // Story 6.1: what the deployed lock could move to under this Studio's catalog ("upgrade available").
        upgrades: upgradeSummary(
          {
            lock: ctx.previousLock,
            buildHash: ctx.envRecord.buildHash ?? null,
            deployedRev: ctx.envRecord.deployedRev ?? null,
            blueprintCatalogVersion: ctx.current.state.metadata?.catalogVersion ?? null,
            // Story 6.3: the review of exactly this plan: the gate's baseline against the build it deploys
            review: upgradeReviewFor(
              {
                baseline: ctx.upgradeBaseline,
                next: new Map((ctx.nextLock?.bricks ?? []).map((b) => [b.id, b.version])),
                previousFiles: ctx.previousFiles,
                nextFiles: ctx.nextFiles,
                deployedState: ctx.deployedState,
                // the build being deployed (a cached or promoted one too): its settings, not the blueprint's
                nextLock: ctx.nextLock,
                blueprintBricks: ctx.current.state.bricks ?? [],
                acknowledgeUpgrades: bodyData?.acknowledgeUpgrades ?? [],
              },
              deployContext,
            ),
          },
          deployContext,
        ),
      },
      200,
    );
  });

  // Story 6.1: "upgrade available" for one environment: the lock of its live build (project.json of the last deploy, or
  // of the deployment a rollback returned to) against this Studio's catalog, per brick from, to and patch/minor/major.
  router.get("/api/projects/:project/environments/:envName/upgrades", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }
    const project = c.req.param("project");
    const parsedEnvName = DeployEnvNameSchema.safeParse(c.req.param("envName"));
    if (!parsedEnvName.success) {
      return c.json({ error: { code: "INVALID_ENVIRONMENT_NAME", message: `Environment "${c.req.param("envName")}" must be "preview" or "production"` } }, 400);
    }
    const envName = parsedEnvName.data;
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);
    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"), "read");
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }
    const environments = await listProjectDeployEnvironments(db, { orgId: authz.orgId, projectId: project });
    const envRecord = environments.find((e) => e.envName === envName) ?? null;
    const deployed = await deployedLockOf(db, project, envRecord?.buildHash ?? null);
    if (deployed.state === "unreadable") return c.json({ error: deployedLockUnreadable(envName, deployed.why) }, 422);
    const lock = deployed.lock;
    const stateRes = await getBlueprintStub(c.env, project).fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
    const state = stateRes.ok ? ((await stateRes.json()) as Partial<ProjectStatePayload>).state : undefined;
    // Story 6.3: the review of the next deploy of a new revision: the blueprint's bricks at this catalog's versions,
    // against the gate's baseline (the deployed lock, plus the highest version this environment ran of a re-added brick).
    const blueprintBricks = state?.bricks ?? [];
    const nextIds = blueprintBricks.length > 0 ? blueprintBricks.map((b) => (typeof b === "string" ? b : b.id)) : (lock?.bricks ?? []).map((b) => b.id);
    // the history only matters for a brick the live lock lacks (removed, then added back): not asked otherwise
    const live = new Set((lock?.bricks ?? []).map((b) => b.id));
    const baseline = lock
      ? nextIds.every((id) => live.has(id))
        ? lock
        : withHighWaterMarks(lock, await deployedLockHistory(db, project, envName, deployContext), nextIds)
      : null;
    // MCP passes the agent's acknowledgements, so the review says which majors it has acknowledged
    const acknowledgeUpgrades = (c.req.query("acknowledgeUpgrades") ?? "")
      .split(",")
      .map((a) => a.trim())
      .filter((a) => /^[a-z][a-z0-9-]*@\d+(\.\d+\.\d+)?$/.test(a))
      .slice(0, 64);
    const next = new Map(nextIds.flatMap((id) => (catalog.bricks[id] ? [[id, catalog.bricks[id]!.manifest.version] as const] : [])));
    return c.json(
      {
        project,
        orgId: authz.orgId,
        envName,
        ...upgradeSummary(
          {
            lock,
            buildHash: envRecord?.buildHash ?? null,
            deployedRev: envRecord?.deployedRev ?? null,
            blueprintCatalogVersion: state?.metadata?.catalogVersion ?? null,
            review: upgradeReviewFor(
              {
                baseline,
                next,
                previousFiles: deployed.state === "ok" ? deployed.files : null,
                nextFiles: null,
                deployedState: (envRecord?.deployedState as PersistedDeployedState | null | undefined) ?? null,
                blueprintBricks,
                acknowledgeUpgrades,
              },
              deployContext,
            ),
          },
          deployContext,
        ),
      },
      200,
    );
  });

  return router;
}
