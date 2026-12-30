// Issue #218: a project's telemetry, moved from index.ts: the signed webhook, the events read, and the reconcile pull.
import { Hono } from "hono";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { reporterOf, reporterOfOrg, secretsToCallApp, signingSecretNotConfigured } from "../project-signing.ts";
import { idCollisionResponse, refuseReportOfGoneProject, refusedWriteAs409, studioTelemetryScope } from "../telemetry-scope.ts";
import { authorizeProjectAccess, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import {
  TELEMETRY_SIGNATURE_HEADER,
  TelemetryWebhookPayloadSchema,
  TelemetryWriteRefusedError,
  ensureTelemetryTables,
  findTelemetryIdCollision,
  insertStepEvent,
  insertStructuredLog,
  listRunRecords,
  listStepEventsAfterCursor,
  listStepEventsForRun,
  signControlPlaneRequest,
  upsertRunRecord,
  verifyTelemetryWebhook,
} from "@tangebricks/telemetry";
import type { RunRecord, StepEvent, StructuredLogEntry } from "@tangebricks/telemetry";
import { isTenantWorkspaceId } from "@tangebricks/runtime";

export function createTelemetryRoutes() {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/projects/:project/telemetry/webhook", async (c) => {
    const project = c.req.param("project");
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

    const signatureHeader = c.req.header(TELEMETRY_SIGNATURE_HEADER);
    // Story 1.4: each project's webhook is signed with its own derived secret, so a body signed for another project
    // (or with the shared root secret) does not verify on this project's URL.
    // Story 1.17: the webhook signature is domain-separated (px-telemetry-webhook/v1), so a control-plane signature never
    // verifies here, and the reverse.
    // Story 14.37: the secret is the project's, not the name's (project-signing.ts).
    const rawBody = await c.req.raw.text();
    const reporter = await reporterOf(c.env, project, (secret) => verifyTelemetryWebhook(rawBody, signatureHeader, secret));
    if (reporter === "not-configured") return signingSecretNotConfigured();
    if (!reporter) {
      return c.json(
        {
          error: {
            code: "UNAUTHORIZED_TELEMETRY_SIGNATURE",
            message: "Missing or invalid X-Px-Signature",
          },
        },
        401,
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return c.json(
        {
          error: {
            code: "INVALID_JSON",
            message: "Webhook body must be valid JSON",
          },
        },
        400,
      );
    }

    // The signed payload must name the project of this URL (story 1.4): a payload signed for another project, or for
    // none, is refused before anything is written, so it cannot land in this project's telemetry.
    const signedProject =
      parsedJson !== null && typeof parsedJson === "object" && !Array.isArray(parsedJson) ? (parsedJson as { project?: unknown }).project : undefined;
    if (signedProject !== project) {
      return c.json(
        {
          error: {
            code: signedProject === undefined ? "PROJECT_REQUIRED" : "PROJECT_MISMATCH",
            message: "The signed telemetry payload must name this URL's project; nothing was written.",
          },
        },
        400,
      );
    }

    const validated = TelemetryWebhookPayloadSchema.safeParse(parsedJson);
    if (!validated.success) {
      return c.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            message: validated.error.issues.map((i) => i.message).join("; "),
            issues: validated.error.issues,
          },
        },
        422,
      );
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    // Every row is stamped with this (signed, URL-matching) project. A run or event id held by another workspace or
    // project is a collision: 409, and nothing is broadcast.
    const stamp = { projectId: project };
    const payload = validated.data;
    const persistedEvents: StepEvent[] = [];
    const persistedLogs: StructuredLogEntry[] = [];
    // Refuse the whole payload, before writing any of it, when one of its ids is held by another workspace or project.
    const webhookCollision = await findTelemetryIdCollision(db, [
      ...(payload.run ? [{ table: "px_runs" as const, id: payload.run.runId, workspaceId: payload.run.workspaceId, projectId: project }] : []),
      ...payload.events.map((ev) => ({ table: "px_step_events" as const, id: ev.eventId, workspaceId: ev.workspaceId, projectId: project })),
      ...(payload.logs ?? []).map((log) => ({ table: "px_logs" as const, id: log.logId, workspaceId: log.workspaceId ?? null, projectId: project })),
    ]);
    if (webhookCollision) return idCollisionResponse(webhookCollision);
    try {
      if (payload.run) {
        await upsertRunRecord(db, payload.run, stamp);
      }
      for (const ev of payload.events) {
        const saved = await insertStepEvent(db, ev, stamp);
        persistedEvents.push(saved);
      }
      for (const logItem of payload.logs ?? []) {
        const savedLog = await insertStructuredLog(db, logItem, {}, stamp);
        persistedLogs.push(savedLog);
      }
    } catch (error) {
      if (error instanceof TelemetryWriteRefusedError) {
        return c.json(
          { error: { code: error.kind === "ID_COLLISION" ? "ID_COLLISION" : "TELEMETRY_WRITE_REFUSED", message: error.message } },
          error.kind === "ID_COLLISION" ? 409 : 400,
        );
      }
      throw error;
    }
    const gone = await refuseReportOfGoneProject(db, project, reporter, {
      runs: payload.run ? [payload.run.runId] : [],
      events: persistedEvents.map((ev) => ev.eventId),
      logs: persistedLogs.map((log) => log.logId),
    });
    if (gone) return gone;

    const stub = getBlueprintStub(c.env, project);
    const doRes = await stub.fetch(`http://blueprint-do/telemetry?project=${encodeURIComponent(project)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        project,
        orgId: reporter.orgId,
        run: payload.run,
        events: persistedEvents,
        logs: persistedLogs,
      }),
    });
    const doBody = (await doRes.json()) as {
      broadcastedCount?: number;
      frames?: unknown[];
    };

    return c.json(
      {
        ok: true,
        project,
        ingestedEvents: persistedEvents.length,
        ingestedLogs: persistedLogs.length,
        broadcastedCount: doBody.broadcastedCount ?? 0,
      },
      200,
    );
  });

  router.get("/api/projects/:project/telemetry/events", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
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

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const runId = c.req.query("runId");
    const afterRaw = c.req.query("after");
    const limitRaw = c.req.query("limit");
    const after = afterRaw !== undefined ? Number(afterRaw) : 0;
    const limit = limitRaw !== undefined ? Number(limitRaw) : 100;
    const scope = studioTelemetryScope(project, c.req.query("workspaceId"));

    await ensureTelemetryTables(db);
    const runs = await listRunRecords(db, scope, { limit: 50 });
    if (runId) {
      const events = await listStepEventsForRun(db, runId, scope);
      return c.json({ project, runs, events, nextCursor: events.length, hasMore: false }, 200);
    }

    const page = await listStepEventsAfterCursor(
      db,
      scope,
      Number.isInteger(after) && after >= 0 ? after : 0,
      Number.isInteger(limit) && limit >= 1 ? limit : 100,
    );
    return c.json(
      {
        project,
        runs,
        events: page.events,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      },
      200,
    );
  });

  router.post("/api/projects/:project/telemetry/reconcile", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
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

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeProjectAccess(
      db,
      resolved.caller,
      project,
      "mutate", // story 16: it writes runs and step events (viewer gets 403)
      c.req.query("orgId") ?? c.req.header("x-org-id"),
    );
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const body = ((await c.req.json().catch(() => null)) ?? {}) as {
      workerUrl?: unknown;
      env?: unknown;
      after?: number;
      limit?: number;
      workspaceId?: string;
    };
    const after = typeof body.after === "number" && body.after >= 0 ? Math.floor(body.after) : 0;
    const limit = typeof body.limit === "number" && body.limit >= 1 ? Math.floor(body.limit) : 100;
    // Story 1.4: Studio signs this pull, so it goes only to the project's own registered deploy target, never to an
    // address the caller supplies (a signed request sent elsewhere could be replayed within its 300 s window).
    if (body.workerUrl !== undefined) {
      return c.json(
        {
          error: {
            code: "WORKER_URL_NOT_ACCEPTED",
            message: "Reconcile pulls from the project's own deploy target; a workerUrl in the body is refused.",
          },
        },
        400,
      );
    }
    // The Worker's events pull reads one workspace, the one its signed query names; it must be one of this project's.
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
    if (!workspaceId) {
      return c.json(
        {
          error: {
            code: "WORKSPACE_ID_REQUIRED",
            message: "Reconcile pulls one workspace's events: the body must name workspaceId.",
          },
        },
        400,
      );
    }
    // Story 1.17: any valid tenant workspace of the project's own deploy target is accepted, including one Studio has
    // not seen yet. The pull goes only to the project's target, its rows are kept only for this workspace and stamped
    // with the project, and the id-collision check below still refuses ids held by another workspace or project.
    if (!isTenantWorkspaceId(workspaceId)) {
      return c.json(
        {
          error: {
            code: "BAD_WORKSPACE",
            message: "workspaceId must be a tenant workspace id (letters, digits, _ and -, no double underscore).",
          },
        },
        400,
      );
    }

    const targetEnv = body.env === "production" ? "production" : "preview";
    const target =
      (await db
        .prepare("SELECT worker_url FROM project_deployments WHERE project_id = ?1 AND org_id = ?2 AND env_name = ?3 ORDER BY created_at DESC LIMIT 1")
        .bind(project, authz.orgId, targetEnv)
        .first<{ worker_url: string }>()
        .catch(() => null)) ??
      (await db
        .prepare("SELECT worker_url FROM deployments WHERE project_id = ?1 AND org_id = ?2 AND env_name = ?3 ORDER BY created_at DESC LIMIT 1")
        .bind(project, authz.orgId, targetEnv)
        .first<{ worker_url: string }>()
        .catch(() => null));
    if (!target?.worker_url) {
      return c.json({ error: { code: "NO_TARGET", message: `Project "${project}" has no deployed ${targetEnv} target to reconcile from.` } }, 409);
    }
    const workerUrl = target.worker_url;

    const reporter = await reporterOfOrg(db, project, authz.orgId);
    const signWith = await secretsToCallApp(c.env, project, authz.orgId, targetEnv);
    if (signWith.length === 0) {
      return signingSecretNotConfigured();
    }
    const pullUrl = new URL("/__px/events", workerUrl);
    pullUrl.searchParams.set("workspaceId", workspaceId);
    pullUrl.searchParams.set("after", String(after));
    pullUrl.searchParams.set("limit", String(limit));

    const pull = async (secret: string) => fetch(pullUrl.toString(), { method: "GET", headers: await signControlPlaneRequest(secret, "GET", pullUrl) });
    let pullRes = await pull(signWith[0]!);
    // Story 14.37: an app that was not deployed since the upgrade still checks with the secret it was deployed with.
    if (pullRes.status === 401 && signWith[1]) pullRes = await pull(signWith[1]);

    if (!pullRes.ok) {
      return c.json(
        {
          error: {
            code: "WORKER_EVENTS_PULL_FAILED",
            message: `Worker /__px/events returned HTTP ${pullRes.status}`,
          },
        },
        502,
      );
    }

    const pulled = (await pullRes.json()) as {
      events?: StepEvent[];
      runs?: RunRecord[];
      nextCursor?: number;
      hasMore?: boolean;
    };

    // Only rows of the workspace that was pulled are kept, each stamped with this project.
    const stamp = { projectId: project };
    const pulledRuns = (pulled.runs ?? []).filter((run) => run?.workspaceId === workspaceId);
    const pulledEvents = (pulled.events ?? []).filter((ev) => ev?.workspaceId === workspaceId);
    const reconcileCollision = await findTelemetryIdCollision(db, [
      ...pulledRuns.map((run) => ({ table: "px_runs" as const, id: run.runId, workspaceId, projectId: project })),
      ...pulledEvents.map((ev) => ({ table: "px_step_events" as const, id: ev.eventId, workspaceId, projectId: project })),
    ]);
    if (reconcileCollision) return idCollisionResponse(reconcileCollision);
    const persistedEvents: StepEvent[] = [];
    const reconcileRefused = await refusedWriteAs409(async () => {
      for (const run of pulledRuns) {
        await upsertRunRecord(db, run, stamp);
      }
      for (const ev of pulledEvents) {
        persistedEvents.push(await insertStepEvent(db, ev, stamp));
      }
    });
    if (reconcileRefused) return reconcileRefused;
    const gone = await refuseReportOfGoneProject(db, project, reporter, {
      runs: pulledRuns.map((run) => run.runId),
      events: persistedEvents.map((ev) => ev.eventId),
    });
    if (gone) return gone;

    const stub = getBlueprintStub(c.env, project);
    await stub.fetch(`http://blueprint-do/telemetry?project=${encodeURIComponent(project)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        project,
        orgId: authz.orgId,
        ...(pulledRuns[0] ? { run: pulledRuns[0] } : {}),
        events: persistedEvents,
      }),
    });

    return c.json(
      {
        ok: true,
        project,
        reconciledEvents: persistedEvents.length,
        nextCursor: pulled.nextCursor ?? after,
        hasMore: pulled.hasMore ?? false,
      },
      200,
    );
  });

  return router;
}
