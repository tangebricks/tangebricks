// Issue #218: deploying to an environment, promoting Preview to Production and the past deployments, moved from index.ts.
import { Hono } from "hono";
import { z } from "zod";
import { computePlanFingerprint, summarizePlanMigrations } from "../approvals.ts";
import { gateDestructiveAction } from "../approval-gate.ts";
import { getProjectAssembleCount } from "../studio-sandbox-platform.ts";
import { seesPrivateDetails } from "../audit-details.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { secretsFromPreview } from "../secret-scope.ts";
import type { DeployContext } from "../deploy/context.ts";
import { AcknowledgeUpgradesSchema, ConfirmTimedJobsSchema, readDeployBody } from "../deploy/request-schemas.ts";
import { generateApprovedDeploySecrets } from "../deploy/approved-secrets.ts";
import { executeEnvironmentDeployment } from "../deploy/execute.ts";
import { approvedTimedJobs, timedJobsRefusal } from "../deploy/timed-jobs.ts";
import { loadEnvironmentDeploymentHistory } from "../deploy/environment-status.ts";
import { planBlocked } from "../deploy/plan-blocked.ts";
import { buildEnvironmentPlanContext } from "../deploy/plan-context.ts";
import { fromPreviewOnly, previewBuild, sameAsPreview } from "../deploy/ships-preview.ts";
import { asShown, shownPlanOf } from "../deploy/shown-plan.ts";
import { acknowledgedMajors } from "../deploy/upgrades.ts";
import { recordStudioOnboardingEvent } from "../security/token-vault.ts";
import { DeployEnvNameSchema } from "../../../../packages/deploy/src/target.ts";

const EnvironmentDeployBodySchema = z
  .object({
    rev: z.number().int().min(0).optional(),
    revision: z.number().int().min(0).optional(),
    orgId: z.string().min(1).max(128).optional(),
    approvalId: z.string().min(1).max(128).optional(),
    confirmDestructive: z.boolean().optional(),
    confirmedMigrationNames: z.array(z.string()).optional(),
    confirmTimedJobs: ConfirmTimedJobsSchema,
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

/** Deploys, promotes and lists the deployments of an environment. */
export function createEnvironmentDeployRoutes(deployContext: DeployContext) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/projects/:project/environments/:envName/deploy", async (c) => {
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

    const { raw: rawBody, data: bodyData, orgId: namedOrg, refused } = await readDeployBody(c.req, EnvironmentDeployBodySchema);

    const customMigs = bodyData?.migrations ?? bodyData?.pendingMigrations;
    const authz = await authorizeProjectAccess(db, resolved.caller, project, "mutate", namedOrg ?? c.req.query("orgId") ?? c.req.header("x-org-id"), "deploy");
    if (!authz.ok) {
      await recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "environment.deploy",
        status: "forbidden",
        targetRef: `${project}:${envName}`,
        details: { envName, code: authz.error.code, role: authz.role },
        request: c.req.raw,
      });
      return c.json({ error: authz.error }, authz.status);
    }
    if (refused) return c.json(refused, 400);
    const planned = await buildEnvironmentPlanContext(
      {
        env: c.env,
        project,
        orgId: authz.orgId,
        envName,
        customMigrationsInput: customMigs,
        persistCustomMigrations: false,
        named: bodyData,
        ...(bodyData?.acknowledgeUpgrades ? { acknowledgeUpgrades: bodyData.acknowledgeUpgrades } : {}),
      },
      deployContext,
    );
    const ctx = await asShown(rawBody, envName === "production" ? sameAsPreview(await previewBuild(db, authz.orgId, project), planned) : planned);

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

    const blocked = planBlocked(ctx.plan, envName);
    if (blocked) {
      await recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "environment.deploy",
        status: "validation_failed",
        details: blocked.audit,
      });
      return c.json(blocked.answer, 422);
    }

    if (ctx.plan.d1.destructiveWarnings.length > 0) {
      const requiredMigrationNames = Array.from(new Set(ctx.plan.d1.destructiveWarnings.map((w) => w.migrationName)));
      const confirmedSet = new Set(bodyData?.confirmedMigrationNames ?? []);
      const allConfirmed = bodyData?.confirmDestructive === true && requiredMigrationNames.every((name) => confirmedSet.has(name));

      if (!allConfirmed) {
        await recordStudioAuditLog(db, {
          orgId: authz.orgId,
          projectId: project,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "environment.deploy",
          status: "validation_failed",
          details: {
            envName,
            code: "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED",
            requiredMigrationNames,
          },
        });
        return c.json(
          {
            ok: false,
            error: {
              code: "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED",
              message:
                "This deployment contains destructive SQL migrations that permanently drop data. Set confirmDestructive: true and include all destructive migration names in confirmedMigrationNames.",
              destructiveWarnings: ctx.plan.d1.destructiveWarnings,
              requiredMigrationNames,
            },
            plan: ctx.plan,
          },
          422,
        );
      }
    }

    const jobsRefused = timedJobsRefusal(ctx.plan, bodyData?.confirmTimedJobs);
    if (jobsRefused) return jobsRefused;
    // AD-V8: an MCP token's deploy needs a Studio approval bound to this environment, revision and plan (including each
    // migration's SQL, since custom migration SQL comes from the request body, and the destructive confirmations).
    const deployMigrations = await summarizePlanMigrations({
      pendingMigrations: ctx.plan.d1.pendingMigrations,
      pendingMigrationSql: ctx.plan.d1.pendingMigrationSql,
      ...(customMigs ? { customMigrations: customMigs } : {}),
      destructiveNames: ctx.plan.d1.destructiveWarnings.map((w) => w.migrationName),
    });
    // Story 1.19: platform-made secrets this preview deploy would generate (names only) are part of what is approved.
    const generateSecrets = ctx.plan.secrets
      .filter((s) => s.status === "will_generate")
      .map((s) => s.name)
      .sort();
    const deployGate = await gateDestructiveAction(
      c,
      resolved.caller,
      {
        orgId: authz.orgId,
        projectId: project,
        action: "deploy",
        env: envName,
        blueprintRev: ctx.current.revision,
        planFingerprint: await computePlanFingerprint({
          envName,
          action: ctx.plan.action,
          buildHash: ctx.buildHash,
          codeHash: ctx.codeHash,
          graphHash: ctx.graphHash,
          revision: ctx.current.revision,
          pendingMigrations: ctx.plan.d1.pendingMigrations,
          migrations: deployMigrations,
          ...(bodyData?.confirmDestructive !== undefined ? { confirmDestructive: bodyData.confirmDestructive } : {}),
          ...(bodyData?.confirmedMigrationNames ? { confirmedMigrationNames: bodyData.confirmedMigrationNames } : {}),
          extra: {
            accountId: ctx.envRecord.target.accountId,
            ...approvedTimedJobs(ctx.plan, bodyData?.confirmTimedJobs),
            ...(generateSecrets.length > 0 ? { generateSecrets } : {}),
            // Story 6.1: the major upgrades this deploy acknowledges are part of what is approved.
            ...(bodyData?.acknowledgeUpgrades?.length ? { acknowledgeUpgrades: [...bodyData.acknowledgeUpgrades].sort() } : {}),
          },
        }),
        summary: {
          accountId: ctx.envRecord.target.accountId,
          accountName: ctx.envRecord.accountName,
          planAction: ctx.plan.action,
          revision: ctx.current.revision,
          deployedRev: ctx.envRecord.deployedRev,
          buildHash: ctx.buildHash,
          pendingMigrations: ctx.plan.d1.pendingMigrations,
          migrations: deployMigrations,
          destructiveWarnings: ctx.plan.d1.destructiveWarnings.length,
          confirmDestructive: bodyData?.confirmDestructive === true,
          ...approvedTimedJobs(ctx.plan, bodyData?.confirmTimedJobs),
          ...(generateSecrets.length > 0 ? { generateSecrets, generate: generateSecrets.map((n) => `generate ${n}`) } : {}),
          ...(bodyData?.acknowledgeUpgrades?.length
            ? {
                acknowledgeUpgrades: bodyData.acknowledgeUpgrades,
                // Story 6.2: what each acknowledgement allows, shown to the owner in the approval.
                acknowledgedMajors: acknowledgedMajors(ctx.upgradeBaseline, ctx.nextLock, bodyData.acknowledgeUpgrades),
              }
            : {}),
        },
      },
      bodyData?.approvalId,
    );
    if (deployGate) return deployGate;
    // Story 1.19: approved (or a Studio session): generate, seal and bind the platform-made secrets, then plan again so the
    // deploy runs on the bound refs. Nothing below returns or logs a value.
    let deployCtx = ctx;
    if (generateSecrets.length > 0) {
      const generated = await generateApprovedDeploySecrets(
        {
          env: c.env,
          project,
          orgId: authz.orgId,
          envName,
          request: c.req.raw,
          role: authz.role,
          caller: resolved.caller,
          secrets: ctx.plan.secrets.filter((s) => s.status === "will_generate"),
          customMigs,
          ...(bodyData?.acknowledgeUpgrades ? { acknowledgeUpgrades: bodyData.acknowledgeUpgrades } : {}),
          approved: { state: ctx.current.state, ...(await shownPlanOf(ctx)) },
        },
        deployContext,
      );
      if (!generated.ok) return c.json({ ok: false, error: generated.error }, generated.status);
      deployCtx = generated.ctx;
    }
    // Recorded only once the deploy really starts (after the approval gate), so a refused agent deploy is not a start.
    if (envName === "preview") {
      await recordStudioOnboardingEvent(db, {
        orgId: authz.orgId,
        projectId: project,
        actorId: resolved.caller.author.id,
        step: "first_preview_deploy_started",
        metadata: {
          envName: "preview",
        },
        onlyOncePerProject: true,
      });
    }

    const result = await executeEnvironmentDeployment(
      {
        env: c.env,
        project,
        orgId: authz.orgId,
        envName,
        caller: resolved.caller,
        ctx: deployCtx,
        confirmTimedJobs: bodyData?.confirmTimedJobs,
        privateDetails: seesPrivateDetails(resolved.caller, authz.role),
        actionOverride: "apply",
      },
      deployContext,
    );

    return c.json(result, 200);
  });

  router.post("/api/projects/:project/environments/:envName/promote", async (c) => {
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

    const { raw: rawBody, data: bodyData, orgId: namedOrg, refused } = await readDeployBody(c.req, EnvironmentDeployBodySchema);

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "mutate", namedOrg ?? c.req.query("orgId") ?? c.req.header("x-org-id"), "deploy");
    if (!authz.ok) {
      await recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "environment.promote",
        status: "forbidden",
        targetRef: `${project}:${envName}`,
        details: { envName, code: authz.error.code, role: authz.role },
        request: c.req.raw,
      });
      return c.json({ error: authz.error }, authz.status);
    }
    if (refused) return c.json(refused, 400);

    const promoted = await previewBuild(db, authz.orgId, project);
    const assembleCountBefore = getProjectAssembleCount(project);
    const customMigs = bodyData?.migrations ?? bodyData?.pendingMigrations;

    const planned = await buildEnvironmentPlanContext(
      {
        env: c.env,
        project,
        orgId: authz.orgId,
        envName,
        promoted,
        allowPreviewScopedSecrets: true,
        customMigrationsInput: customMigs,
        persistCustomMigrations: false,
        ...(bodyData?.acknowledgeUpgrades ? { acknowledgeUpgrades: bodyData.acknowledgeUpgrades } : {}),
      },
      deployContext,
    );
    const ctx = await asShown(rawBody, fromPreviewOnly(promoted, planned, bodyData));

    if (!ctx.ok) {
      await recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "environment.promote",
        status: "validation_failed",
        details: {
          envName,
          code: ctx.error.code,
          ...(resolved.caller.author.client ? { client: resolved.caller.author.client } : {}),
        },
      });
      return c.json({ error: ctx.error }, ctx.status);
    }

    const assembleCountAfter = getProjectAssembleCount(project);
    const reusedCachedBuild = ctx.reusedCachedBuild || assembleCountAfter === assembleCountBefore;

    const blocked = planBlocked(ctx.plan, envName);
    if (blocked) {
      await recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "environment.promote",
        status: "validation_failed",
        details: blocked.audit,
      });
      return c.json(blocked.answer, 422);
    }

    if (ctx.plan.d1.destructiveWarnings.length > 0) {
      const requiredMigrationNames = Array.from(new Set(ctx.plan.d1.destructiveWarnings.map((w) => w.migrationName)));
      const confirmedSet = new Set(bodyData?.confirmedMigrationNames ?? []);
      const allConfirmed = bodyData?.confirmDestructive === true && requiredMigrationNames.every((name) => confirmedSet.has(name));

      if (!allConfirmed) {
        await recordStudioAuditLog(db, {
          orgId: authz.orgId,
          projectId: project,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "environment.promote",
          status: "validation_failed",
          details: { envName, code: "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED", requiredMigrationNames },
        });
        return c.json(
          {
            ok: false,
            error: {
              code: "DESTRUCTIVE_MIGRATION_CONFIRMATION_REQUIRED",
              message:
                "This promotion contains destructive SQL migrations that permanently drop data. Set confirmDestructive: true and include all destructive migration names in confirmedMigrationNames.",
              destructiveWarnings: ctx.plan.d1.destructiveWarnings,
              requiredMigrationNames,
            },
            plan: ctx.plan,
          },
          422,
        );
      }
    }

    const jobsRefused = timedJobsRefusal(ctx.plan, bodyData?.confirmTimedJobs);
    if (jobsRefused) return jobsRefused;
    // AD-V8: an MCP token's promotion needs a Studio approval bound to this environment, revision and plan (including
    // each migration's SQL and the destructive confirmations).
    const promoteMigrations = await summarizePlanMigrations({
      pendingMigrations: ctx.plan.d1.pendingMigrations,
      pendingMigrationSql: ctx.plan.d1.pendingMigrationSql,
      ...(customMigs ? { customMigrations: customMigs } : {}),
      destructiveNames: ctx.plan.d1.destructiveWarnings.map((w) => w.migrationName),
    });
    const promoteGate = await gateDestructiveAction(
      c,
      resolved.caller,
      {
        orgId: authz.orgId,
        projectId: project,
        action: "promote",
        env: envName,
        blueprintRev: ctx.current.revision,
        planFingerprint: await computePlanFingerprint({
          envName,
          action: ctx.plan.action,
          buildHash: ctx.buildHash,
          codeHash: ctx.codeHash,
          graphHash: ctx.graphHash,
          revision: ctx.current.revision,
          pendingMigrations: ctx.plan.d1.pendingMigrations,
          migrations: promoteMigrations,
          ...(bodyData?.confirmDestructive !== undefined ? { confirmDestructive: bodyData.confirmDestructive } : {}),
          ...(bodyData?.confirmedMigrationNames ? { confirmedMigrationNames: bodyData.confirmedMigrationNames } : {}),
          extra: {
            accountId: ctx.envRecord.target.accountId,
            ...approvedTimedJobs(ctx.plan, bodyData?.confirmTimedJobs),
            ...secretsFromPreview(ctx.plan),
            ...(bodyData?.acknowledgeUpgrades?.length ? { acknowledgeUpgrades: [...bodyData.acknowledgeUpgrades].sort() } : {}),
          },
        }),
        summary: {
          accountId: ctx.envRecord.target.accountId,
          accountName: ctx.envRecord.accountName,
          planAction: ctx.plan.action,
          promotedFromEnv: "preview",
          ...secretsFromPreview(ctx.plan),
          revision: ctx.current.revision,
          deployedRev: ctx.envRecord.deployedRev,
          buildHash: ctx.buildHash,
          pendingMigrations: ctx.plan.d1.pendingMigrations,
          migrations: promoteMigrations,
          destructiveWarnings: ctx.plan.d1.destructiveWarnings.length,
          confirmDestructive: bodyData?.confirmDestructive === true,
          ...approvedTimedJobs(ctx.plan, bodyData?.confirmTimedJobs),
          // Story 6.2: the majors this promotion acknowledges, shown to the owner in the approval.
          ...(bodyData?.acknowledgeUpgrades?.length
            ? {
                acknowledgeUpgrades: bodyData.acknowledgeUpgrades,
                acknowledgedMajors: acknowledgedMajors(ctx.upgradeBaseline, ctx.nextLock, bodyData.acknowledgeUpgrades),
              }
            : {}),
        },
      },
      bodyData?.approvalId,
    );
    if (promoteGate) return promoteGate;

    const result = await executeEnvironmentDeployment(
      {
        env: c.env,
        project,
        orgId: authz.orgId,
        envName,
        caller: resolved.caller,
        ctx,
        confirmTimedJobs: bodyData?.confirmTimedJobs,
        privateDetails: seesPrivateDetails(resolved.caller, authz.role),
        actionOverride: "promote",
        promotedFromEnv: "preview",
        reusedCachedBuild,
      },
      deployContext,
    );

    return c.json(result, 200);
  });

  router.get("/api/projects/:project/environments/:envName/deployments", async (c) => {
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

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const deployments = await loadEnvironmentDeploymentHistory(db, project, envName);

    return c.json(
      {
        project,
        envName,
        deployments,
      },
      200,
    );
  });

  return router;
}
