// Issue #218: comparing an environment with what runs in Cloudflare, moved from index.ts.
import { Hono } from "hono";
import { z } from "zod";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { accountAsSeen, seesPrivateDetails } from "../audit-details.ts";
import { authorizeProjectAccess, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import type { DeployContext } from "../deploy/context.ts";
import { computeCurrentBlueprintArtifactHashes, enrichEnvironmentWithDriftAndHistory } from "../deploy/environment-status.ts";
import { isUsableDeployToken, getDeployTokenMetadata, listProjectDeployEnvironments } from "../security/token-vault.ts";
import { DeployEnvNameSchema, deriveEnvironmentResourceNames } from "../../../../packages/deploy/src/target.ts";
import { asFakeControlPlane, getStudioControlPlane } from "../deploy-client.ts";
import { simulationHookRefusal } from "../security/simulation-hooks.ts";

const CheckDriftBodySchema = z
  .object({
    orgId: z.string().min(1).max(128).optional(),
    simulateOutOfBand: z
      .object({
        workerHash: z.string().min(1).optional(),
        deleteWorker: z.boolean().optional(),
        appliedMigrations: z.array(z.string()).optional(),
        deleteQueue: z.string().min(1).optional(),
        cronTriggers: z.array(z.string()).optional(),
      })
      .optional(),
  })
  .optional();

/** Checks an environment for changes made outside Studio. */
export function createEnvironmentDriftRoutes(deployContext: DeployContext) {
  const { appOptions } = deployContext;
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/projects/:project/environments/:envName/check-drift", async (c) => {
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
    const parsedBody = CheckDriftBodySchema.safeParse(rawBody);
    const bodyData = parsedBody.success ? parsedBody.data : undefined;

    // Story 16: a drift check reads, but one that simulates an out-of-band change writes to the target, so it needs
    // a builder-or-higher role (a viewer gets 403).
    const authz = await authorizeProjectAccess(
      db,
      resolved.caller,
      project,
      bodyData?.simulateOutOfBand ? "mutate" : "read",
      bodyData?.orgId ?? c.req.query("orgId") ?? c.req.header("x-org-id"),
    );
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }
    // Story 11.20: an out-of-band change is made only on the fake's account; a Studio on the real client refuses it.
    const hookRefused = simulationHookRefusal(c.env, rawBody);
    if (hookRefused) return c.json(hookRefused, 400);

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

    const controlPlane = asFakeControlPlane(getStudioControlPlane(envRecord.target.accountId, c.env, appOptions.deploy));
    const resourceNames = deriveEnvironmentResourceNames(project, envRecord.target);

    // simulateOutOfBand is a test hook of the fake (refused above on the real client): drift is read, never made.
    if (bodyData?.simulateOutOfBand && controlPlane) {
      const sim = bodyData.simulateOutOfBand;
      if (sim.workerHash || sim.deleteWorker) {
        controlPlane.mutateWorkerOutOfBand(envRecord.target.accountId, resourceNames.scriptName, {
          sha256: sim.workerHash,
          deleteScript: sim.deleteWorker,
        });
      }
      if (sim.appliedMigrations !== undefined) {
        controlPlane.mutateDatabaseOutOfBand(envRecord.target.accountId, resourceNames.databaseName, {
          appliedMigrations: sim.appliedMigrations,
        });
      }
      if (sim.deleteQueue) {
        controlPlane.deleteQueueOutOfBand(envRecord.target.accountId, sim.deleteQueue);
      }
      if (sim.cronTriggers !== undefined) {
        controlPlane.mutateCronTriggersOutOfBand(envRecord.target.accountId, resourceNames.scriptName, sim.cronTriggers);
      }
    }

    const stub = getBlueprintStub(c.env, project);
    const stateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
    const current = (await stateRes.json()) as ProjectStatePayload;
    const currentHashes = await computeCurrentBlueprintArtifactHashes(db, project, current, deployContext);

    const enriched = await enrichEnvironmentWithDriftAndHistory(db, project, envRecord, currentHashes, c.env, deployContext);

    return c.json(
      {
        ok: true,
        project,
        orgId: authz.orgId,
        envName,
        driftReport: enriched.driftReport,
        environment: accountAsSeen(enriched, seesPrivateDetails(resolved.caller, authz.role)),
      },
      200,
    );
  });

  return router;
}
