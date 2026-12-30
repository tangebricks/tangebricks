// Issue #218: an environment's health and metrics, read and seeded, moved from index.ts.
import { Hono } from "hono";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import { projectSecrets, signingSecretNotConfigured } from "../project-signing.ts";
import { idCollisionResponse, projectOwnsWorkspace, refusedWriteAs409 } from "../telemetry-scope.ts";
import { authorizeProjectAccess, refuseNonPlatformOperator, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { DeployEnvNameSchema } from "../../../../packages/deploy/src/target.ts";
import {
  HealthWindowSchema,
  ensureTelemetryTables,
  findTelemetryIdCollision,
  handleTelemetryMetricsRequest,
  queryEnvironmentMetrics,
  reconcileCloudflareAnalyticsWithD1Metrics,
  recordHttpRequestSamples,
  signControlPlaneRequest,
  upsertHttpRollup,
  upsertQueueMetrics,
  upsertRunRecord,
} from "@tangebricks/telemetry";
import type {
  CloudflareAnalyticsSnapshot,
  EnvironmentHealthSummary,
  HealthWindow,
  HttpRequestSampleInput,
  HttpRollupInput,
  QueueMetricInput,
  RunRecord,
} from "@tangebricks/telemetry";

export interface HealthRoutesOptions {
  /** Cloudflare analytics seeded per project, environment and window. One map per app: createStudioApiApp makes it. */
  readonly cloudflareAnalyticsSnapshotsByEnv: Map<string, CloudflareAnalyticsSnapshot>;
}

export function createHealthRoutes({ cloudflareAnalyticsSnapshotsByEnv }: HealthRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  const handleStudioHealthRead = async (c: import("hono").Context<{ Bindings: StudioApiEnv }>) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project") ?? "";
    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json(
        {
          error: {
            code: "INVALID_PROJECT_SLUG",
            message: `Invalid project slug "${project}"`,
          },
        },
        400,
      );
    }

    const parsedEnvName = DeployEnvNameSchema.safeParse(c.req.param("envName"));
    if (!parsedEnvName.success) {
      return c.json(
        {
          error: {
            code: "INVALID_ENVIRONMENT_NAME",
            message: "Environment must be 'preview' or 'production'.",
          },
        },
        400,
      );
    }
    const envName = parsedEnvName.data;

    const windowParam = c.req.query("window") ?? "1h";
    const parsedWindow = HealthWindowSchema.safeParse(windowParam);
    if (!parsedWindow.success) {
      return c.json(
        {
          error: {
            code: "INVALID_WINDOW",
            message: "window must be one of 1h, 24h, 7d",
          },
        },
        400,
      );
    }
    const window: HealthWindow = parsedWindow.data;

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const telemetrySecret = (await projectSecrets(c.env, project, authz.orgId))?.controlPlane;
    if (!telemetrySecret) {
      return signingSecretNotConfigured();
    }

    const nowQuery = c.req.query("now") ?? undefined;
    const workerUrl = new URL(`http://env.worker.internal/__px/metrics?window=${encodeURIComponent(window)}&env=${encodeURIComponent(envName)}`);
    const healthWorkspace = c.req.query("workspaceId")?.trim();
    if (healthWorkspace && healthWorkspace !== "all") {
      workerUrl.searchParams.set("workspaceId", healthWorkspace);
    }

    const workerReq = new Request(workerUrl.toString(), {
      method: "GET",
      headers: await signControlPlaneRequest(telemetrySecret, "GET", workerUrl),
    });

    // Confined to the authorised project (story 1.4).
    const workerRes = await handleTelemetryMetricsRequest(workerReq, {
      db,
      telemetrySecret,
      projectId: project,
      pxEnv: envName,
      ...(nowQuery ? { now: nowQuery } : {}),
    });

    if (!workerRes) {
      return c.json(
        {
          error: {
            code: "METRICS_ROUTE_NOT_FOUND",
            message: "Worker /__px/metrics handler did not match",
          },
        },
        404,
      );
    }

    const d1Summary = (await workerRes.json()) as EnvironmentHealthSummary;
    if (workerRes.status !== 200) {
      return c.json(d1Summary, workerRes.status as 400 | 401 | 403 | 500);
    }

    const cfSnapshot =
      cloudflareAnalyticsSnapshotsByEnv.get(`${project}::${envName}::${window}`) ??
      cloudflareAnalyticsSnapshotsByEnv.get(`${project}::${envName}::all`) ??
      null;
    const reconciled = reconcileCloudflareAnalyticsWithD1Metrics(d1Summary, cfSnapshot);

    return c.json(
      {
        ...reconciled,
        project,
        envName,
      },
      200,
    );
  };

  const handleStudioHealthSeed = async (c: import("hono").Context<{ Bindings: StudioApiEnv }>) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project") ?? "";
    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json(
        {
          error: {
            code: "INVALID_PROJECT_SLUG",
            message: `Invalid project slug "${project}"`,
          },
        },
        400,
      );
    }

    const parsedEnvName = DeployEnvNameSchema.safeParse(c.req.param("envName"));
    if (!parsedEnvName.success) {
      return c.json(
        {
          error: {
            code: "INVALID_ENVIRONMENT_NAME",
            message: "Environment must be 'preview' or 'production'.",
          },
        },
        400,
      );
    }
    const envName = parsedEnvName.data;

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const rawBody = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;

    const authz = await authorizeProjectAccess(
      db,
      resolved.caller,
      project,
      "mutate",
      (typeof rawBody.orgId === "string" ? rawBody.orgId : undefined) ?? c.req.query("orgId") ?? c.req.header("x-org-id"),
    );
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    // Story 1.4: seeded health data belongs to this project and to one of its own workspaces, which the caller must
    // name (body.workspaceId); every seeded row is written under it and stamped with the project.
    const seedWorkspace = typeof rawBody.workspaceId === "string" && rawBody.workspaceId.trim() ? rawBody.workspaceId.trim() : "";
    const stamp = { projectId: project };

    if (rawBody.reset === true) {
      // Story 16 kept this to platform operators while the tables had no project column. Since story 1.4 the reset
      // deletes only this project's rows, but stays operator-only.
      const resetRefusal = refuseNonPlatformOperator(c.env, resolved.caller);
      if (resetRefusal) {
        return c.json({ error: resetRefusal }, 403);
      }
      await ensureTelemetryTables(db);
      await db.batch([
        db.prepare("DELETE FROM px_http_rollups WHERE env_name = ?1 AND project_id = ?2").bind(envName, project),
        db.prepare("DELETE FROM px_queue_metrics WHERE env_name = ?1 AND project_id = ?2").bind(envName, project),
      ]);
      cloudflareAnalyticsSnapshotsByEnv.delete(`${project}::${envName}::1h`);
      cloudflareAnalyticsSnapshotsByEnv.delete(`${project}::${envName}::24h`);
      cloudflareAnalyticsSnapshotsByEnv.delete(`${project}::${envName}::7d`);
      cloudflareAnalyticsSnapshotsByEnv.delete(`${project}::${envName}::all`);
    }

    const seedsRows = ["samples", "rollups", "queues", "runs"].some((key) => Array.isArray(rawBody[key]));
    if (seedsRows && !(seedWorkspace && (await projectOwnsWorkspace(db, project, seedWorkspace)))) {
      return c.json(
        {
          error: {
            code: seedWorkspace ? "WORKSPACE_NOT_IN_PROJECT" : "WORKSPACE_ID_REQUIRED",
            message: "Health seed needs workspaceId: the project's preview workspace or one of its own workspaces.",
          },
        },
        400,
      );
    }

    if (Array.isArray(rawBody.runs)) {
      const seedCollision = await findTelemetryIdCollision(
        db,
        (rawBody.runs as Array<RunRecord>)
          .filter((run) => typeof run?.runId === "string")
          .map((run) => ({ table: "px_runs" as const, id: run.runId, workspaceId: seedWorkspace, projectId: project })),
      );
      if (seedCollision) return idCollisionResponse(seedCollision);
    }

    const seedRefused = await refusedWriteAs409(async () => {
      if (Array.isArray(rawBody.samples)) {
        const samples: HttpRequestSampleInput[] = (rawBody.samples as Array<Record<string, unknown>>).map((s) => ({
          ts: typeof s.ts === "string" || typeof s.ts === "number" ? s.ts : new Date().toISOString(),
          routePrefix: typeof s.routePrefix === "string" ? s.routePrefix : "/",
          brickId: typeof s.brickId === "string" ? s.brickId : "runtime",
          status: typeof s.status === "number" ? s.status : 200,
          latencyMs: typeof s.latencyMs === "number" ? s.latencyMs : 10,
          d1Queries: typeof s.d1Queries === "number" ? s.d1Queries : 0,
          d1LatencyMs: typeof s.d1LatencyMs === "number" ? s.d1LatencyMs : undefined,
          d1Errors: typeof s.d1Errors === "number" ? s.d1Errors : 0,
          envName,
          workspaceId: seedWorkspace,
        }));
        await recordHttpRequestSamples(db, samples, stamp);
      }

      if (Array.isArray(rawBody.rollups)) {
        for (const r of rawBody.rollups as Array<HttpRollupInput>) {
          await upsertHttpRollup(
            db,
            {
              ...r,
              workspaceId: seedWorkspace,
              envName,
            },
            stamp,
          );
        }
      }

      if (Array.isArray(rawBody.queues)) {
        for (const q of rawBody.queues as Array<QueueMetricInput>) {
          await upsertQueueMetrics(
            db,
            {
              ...q,
              workspaceId: seedWorkspace,
              envName,
            },
            stamp,
          );
        }
      }

      if (Array.isArray(rawBody.runs)) {
        for (const run of rawBody.runs as Array<RunRecord>) {
          await upsertRunRecord(
            db,
            {
              ...run,
              workspaceId: seedWorkspace,
            },
            stamp,
          );
        }
      }
    });
    if (seedRefused) return seedRefused;

    if (typeof rawBody.cloudflareAnalytics === "object" && rawBody.cloudflareAnalytics !== null) {
      const targetWindow = typeof rawBody.window === "string" && HealthWindowSchema.safeParse(rawBody.window).success ? rawBody.window : "all";
      cloudflareAnalyticsSnapshotsByEnv.set(`${project}::${envName}::${targetWindow}`, rawBody.cloudflareAnalytics as CloudflareAnalyticsSnapshot);
    }

    const summary = await queryEnvironmentMetrics(
      db,
      { projectId: project },
      {
        env: envName,
        window: typeof rawBody.window === "string" && HealthWindowSchema.safeParse(rawBody.window).success ? (rawBody.window as HealthWindow) : "1h",
        ...(typeof rawBody.now === "string" || typeof rawBody.now === "number" ? { now: rawBody.now } : {}),
      },
    );

    const cfSnapshot =
      cloudflareAnalyticsSnapshotsByEnv.get(`${project}::${envName}::${summary.window}`) ??
      cloudflareAnalyticsSnapshotsByEnv.get(`${project}::${envName}::all`) ??
      null;
    const reconciled = reconcileCloudflareAnalyticsWithD1Metrics(summary, cfSnapshot);

    return c.json(
      {
        ...reconciled,
        project,
        envName,
      },
      200,
    );
  };

  for (const healthRoutePath of [
    "/api/projects/:project/environments/:envName/health",
    "/api/projects/:project/environments/:envName/health/seed",
    "/api/projects/:project/environments/:envName/metrics",
  ] as const) {
    router.get(healthRoutePath, handleStudioHealthRead);
    router.post(healthRoutePath, handleStudioHealthSeed);
  }

  return router;
}
