// Issue #218: a project's data browser, ledger, data audit log and preview seed, moved from index.ts.
import { Hono } from "hono";
import type { D1Like } from "@tangebricks/sdk";
import { signedDataBrowserRequest } from "../telemetry-reads.ts";
import { projectSecrets, signingSecretNotConfigured } from "../project-signing.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import { addSeedRows, seedRowsOf, seedTablesOf } from "../data-seed.ts";
import {
  applyPreviewDataSchema,
  describeProjectEnvironmentData,
  projectDataStoreNotConfigured,
  projectStateUnavailable,
  resolveProjectDataStore,
} from "../project-data-store.ts";
import { recordedAfter } from "../recorded-after.ts";
import type { ProjectDataSchemas } from "../project-data-store.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { generateUuidV7 } from "../security/token-vault.ts";
import { DeployEnvNameSchema } from "../../../../packages/deploy/src/target.ts";
import { handleDataBrowserRequest, isImmutableLedgerTable } from "../../../../packages/deploy/src/worker/data-browser.ts";
import type { DeployEnvName } from "../../../../packages/deploy/src/target.ts";

export interface DataBrowserRoutesOptions {
  /** The app's catalog and its cache of assembled schemas: one per app, never module state. */
  readonly dataSchemas: ProjectDataSchemas;
}

/**
 * A project's data in one environment: the data browser (workspaces, tables, rows and preview writes), the wallet and usage
 * ledger, the log of data browser writes, and the preview seed.
 */
export function createDataBrowserRoutes({ dataSchemas }: DataBrowserRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  // ============================================================================
  // CP6 Story 6.1 — Workspace-Scoped Data Browser & Preview Audited Writes
  // ============================================================================

  async function forwardToWorkerDataBrowser(params: {
    env: StudioApiEnv;
    db: D1Like;
    project: string;
    orgId: string;
    envName: DeployEnvName;
    actor: string;
    method: string;
    workerPathAndQuery: string;
    rawBody?: string;
  }): Promise<Response> {
    // Story 1.4: the data routes take only the control-plane signature made with PX_TELEMETRY_SECRET; without it
    // Studio cannot sign, and answers 503 rather than signing with another secret.
    const signingSecret = (await projectSecrets(params.env, params.project, params.orgId))?.controlPlane;
    if (!signingSecret) {
      return signingSecretNotConfigured();
    }
    // Story 17: the data browser reads the project's own data store and never falls back to STUDIO_DB.
    const dataStore = await resolveProjectDataStore(params.env, params.db, params.project, params.orgId, params.envName, dataSchemas);
    if (!dataStore) {
      return projectDataStoreNotConfigured(params.project, params.envName);
    }
    const description = await describeProjectEnvironmentData(params.env, params.project, dataSchemas);
    // Which columns are secret is part of the blueprint: without it nothing is shown.
    if (!description.stateRead) throw projectStateUnavailable();
    if (dataStore.kind === "preview") await applyPreviewDataSchema(params.env, params.project, dataStore.sandboxId, description);
    const targetDataDb: D1Like = dataStore.d1;
    const { declaredEntities, secretColumns } = description;

    const workerReq = await signedDataBrowserRequest({
      method: params.method,
      workerPathAndQuery: params.workerPathAndQuery,
      ...(params.rawBody !== undefined ? { rawBody: params.rawBody } : {}),
      signingSecret,
    });

    const workerRes = await handleDataBrowserRequest(workerReq, {
      db: targetDataDb,
      pxEnv: params.envName,
      telemetrySecret: signingSecret,
      declaredEntities,
      secretColumns,
    });

    if (!workerRes) {
      return Response.json(
        {
          error: {
            code: "DATA_BROWSER_ROUTE_NOT_FOUND",
            message: `No Data Browser handler matched ${params.workerPathAndQuery}`,
          },
        },
        { status: 404 },
      );
    }

    const isMutation = params.method === "POST" || params.method === "PATCH" || params.method === "DELETE";

    if (isMutation && (workerRes.status === 200 || workerRes.status === 201)) {
      const payload = (await workerRes.json()) as {
        ok: boolean;
        operation: "insert" | "update" | "delete";
        workspaceId: string;
        tableName: string;
        rowId: string;
        beforeSnapshot: Record<string, unknown> | null;
        afterSnapshot: Record<string, unknown> | null;
        [key: string]: unknown;
      };

      const auditId = `dba_${generateUuidV7()}`;
      const createdAt = new Date().toISOString();

      // The row is changed: a log write that fails does not make the answer an error (recorded-after.ts).
      const listed = await recordedAfter(() =>
        params.db
          .prepare(
            `INSERT INTO data_browser_audit_log (
             audit_id, org_id, project_id, env_name, workspace_id,
             table_name, row_id, operation, actor,
             before_snapshot, after_snapshot, created_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
          )
          .bind(
            auditId,
            params.orgId,
            params.project,
            params.envName,
            payload.workspaceId,
            payload.tableName,
            payload.rowId,
            payload.operation,
            params.actor,
            payload.beforeSnapshot ? JSON.stringify(payload.beforeSnapshot) : null,
            payload.afterSnapshot ? JSON.stringify(payload.afterSnapshot) : null,
            createdAt,
          )
          .run(),
      );

      const logged = await recordedAfter(() =>
        recordStudioAuditLog(params.db, {
          orgId: params.orgId,
          projectId: params.project,
          actorType: params.actor.startsWith("agent:") || params.actor.startsWith("mcp_") ? "agent" : "human",
          actorId: params.actor,
          action: `data_browser.${payload.operation}`,
          status: "succeeded",
          targetRef: `${payload.tableName}:${payload.rowId}`,
          details: {
            auditId,
            envName: params.envName,
            workspaceId: payload.workspaceId,
            tableName: payload.tableName,
            rowId: payload.rowId,
            operation: payload.operation,
          },
        }),
      );

      return Response.json(
        {
          ...payload,
          ...(listed.notRecorded ? {} : { auditId, auditedAt: createdAt }),
          ...listed,
          ...logged,
        },
        { status: workerRes.status },
      );
    }

    return workerRes;
  }

  router.get("/api/projects/:project/environments/:envName/data/workspaces", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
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

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    return forwardToWorkerDataBrowser({
      env: c.env,
      db,
      project,
      orgId: authz.orgId,
      envName,
      actor: resolved.caller.author.id,
      method: "GET",
      workerPathAndQuery: "/__px/data/workspaces",
    });
  });

  router.get("/api/projects/:project/environments/:envName/data/tables", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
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

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const reqUrl = new URL(c.req.url);
    return forwardToWorkerDataBrowser({
      env: c.env,
      db,
      project,
      orgId: authz.orgId,
      envName,
      actor: resolved.caller.author.id,
      method: "GET",
      workerPathAndQuery: `/__px/data/tables${reqUrl.search}`,
    });
  });

  router.get("/api/projects/:project/environments/:envName/data/tables/:tableName/rows", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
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
    const tableName = c.req.param("tableName");

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const reqUrl = new URL(c.req.url);
    return forwardToWorkerDataBrowser({
      env: c.env,
      db,
      project,
      orgId: authz.orgId,
      envName,
      actor: resolved.caller.author.id,
      method: "GET",
      workerPathAndQuery: `/__px/data/tables/${encodeURIComponent(tableName)}/rows${reqUrl.search}`,
    });
  });

  const handleStudioDataBrowserWrite = async (c: {
    env: StudioApiEnv;
    req: {
      raw: Request;
      url: string;
      method: string;
      param: (name: string) => string;
      query: (name: string) => string | undefined;
      header: (name: string) => string | undefined;
      text: () => Promise<string>;
    };
    json: (body: unknown, status?: number) => Response;
  }) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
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
    const tableName = c.req.param("tableName");
    const rowIdParam = c.req.param("rowId");

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const rawBody = await c.req.text();
    let parsedOrgId: string | undefined;
    try {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      if (typeof parsed?.orgId === "string") {
        parsedOrgId = parsed.orgId;
      }
    } catch {
      // Ignore JSON parse errors here; Worker handler validates JSON body
    }

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "mutate", parsedOrgId ?? c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    // Wallet & usage ledger tables are immutable in BOTH preview and production
    if (isImmutableLedgerTable(tableName)) {
      return c.json(
        {
          error: {
            code: "LEDGER_IMMUTABLE_READ_ONLY",
            message: "Wallet and usage ledger tables are immutable and cannot be modified from the Data Browser in any environment.",
          },
        },
        403,
      );
    }

    // Enforce production read-only guardrail at studio-api layer as well as Worker shell
    if (envName === "production") {
      return c.json(
        {
          error: {
            code: "PRODUCTION_DATA_WRITE_FORBIDDEN",
            message: "Data Browser writes are strictly forbidden in the production environment.",
          },
        },
        403,
      );
    }

    const reqUrl = new URL(c.req.url);
    const rowPathSuffix = rowIdParam ? `/${encodeURIComponent(rowIdParam)}` : "";
    return forwardToWorkerDataBrowser({
      env: c.env,
      db,
      project,
      orgId: authz.orgId,
      envName,
      actor: resolved.caller.author.id,
      method: c.req.method,
      workerPathAndQuery: `/__px/data/tables/${encodeURIComponent(tableName)}/rows${rowPathSuffix}${reqUrl.search}`,
      rawBody,
    });
  };

  router.post("/api/projects/:project/environments/:envName/data/tables/:tableName/rows", handleStudioDataBrowserWrite);
  router.patch("/api/projects/:project/environments/:envName/data/tables/:tableName/rows", handleStudioDataBrowserWrite);
  router.patch("/api/projects/:project/environments/:envName/data/tables/:tableName/rows/:rowId", handleStudioDataBrowserWrite);
  router.put("/api/projects/:project/environments/:envName/data/tables/:tableName/rows", handleStudioDataBrowserWrite);
  router.put("/api/projects/:project/environments/:envName/data/tables/:tableName/rows/:rowId", handleStudioDataBrowserWrite);
  router.delete("/api/projects/:project/environments/:envName/data/tables/:tableName/rows", handleStudioDataBrowserWrite);
  router.delete("/api/projects/:project/environments/:envName/data/tables/:tableName/rows/:rowId", handleStudioDataBrowserWrite);

  const handleStudioLedgerRead = async (c: import("hono").Context<{ Bindings: StudioApiEnv }>) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project") ?? "";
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

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const reqUrl = new URL(c.req.url);
    return forwardToWorkerDataBrowser({
      env: c.env,
      db,
      project,
      orgId: authz.orgId,
      envName,
      actor: resolved.caller.author.id,
      method: "GET",
      workerPathAndQuery: `/__px/data/ledger${reqUrl.search}`,
    });
  };

  const handleStudioLedgerWriteRefusal = async (c: import("hono").Context<{ Bindings: StudioApiEnv }>) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }
    return c.json(
      {
        error: {
          code: "LEDGER_IMMUTABLE_READ_ONLY",
          message: "Wallet and usage ledger tables are immutable and cannot be modified from the Data Browser in any environment.",
        },
      },
      403,
    );
  };

  for (const ledgerRoutePath of ["/api/projects/:project/environments/:envName/ledger", "/api/projects/:project/environments/:envName/data/ledger"] as const) {
    router.get(ledgerRoutePath, handleStudioLedgerRead);
    router.post(ledgerRoutePath, handleStudioLedgerWriteRefusal);
    router.patch(ledgerRoutePath, handleStudioLedgerWriteRefusal);
    router.put(ledgerRoutePath, handleStudioLedgerWriteRefusal);
    router.delete(ledgerRoutePath, handleStudioLedgerWriteRefusal);
  }

  router.get("/api/projects/:project/environments/:envName/data/audit-log", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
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

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const workspaceId = c.req.query("workspaceId")?.trim();
    const tableName = c.req.query("tableName")?.trim();
    const limitRaw = Number(c.req.query("limit") ?? "100");
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.trunc(limitRaw))) : 100;

    const whereClauses = ["project_id = ?1", "env_name = ?2"];
    const bindVals: unknown[] = [project, envName];

    if (workspaceId) {
      bindVals.push(workspaceId);
      whereClauses.push(`workspace_id = ?${bindVals.length}`);
    }
    if (tableName) {
      bindVals.push(tableName);
      whereClauses.push(`table_name = ?${bindVals.length}`);
    }
    bindVals.push(limit);

    const rowsRes = await db
      .prepare(
        `SELECT audit_id, org_id, project_id, env_name, workspace_id, table_name, row_id,
                  operation, actor, before_snapshot, after_snapshot, created_at
           FROM data_browser_audit_log
           WHERE ${whereClauses.join(" AND ")}
           ORDER BY created_at DESC, audit_id DESC
           LIMIT ?${bindVals.length}`,
      )
      .bind(...bindVals)
      .all<{
        audit_id: string;
        org_id: string;
        project_id: string;
        env_name: string;
        workspace_id: string;
        table_name: string;
        row_id: string;
        operation: "insert" | "update" | "delete";
        actor: string;
        before_snapshot: string | null;
        after_snapshot: string | null;
        created_at: string;
      }>();

    const entries = (rowsRes.results ?? []).map((r) => ({
      auditId: r.audit_id,
      orgId: r.org_id,
      projectId: r.project_id,
      envName: r.env_name,
      workspaceId: r.workspace_id,
      tableName: r.table_name,
      rowId: r.row_id,
      operation: r.operation,
      actor: r.actor,
      beforeSnapshot: r.before_snapshot ? (JSON.parse(r.before_snapshot) as Record<string, unknown>) : null,
      afterSnapshot: r.after_snapshot ? (JSON.parse(r.after_snapshot) as Record<string, unknown>) : null,
      createdAt: r.created_at,
    }));

    return c.json(
      {
        ok: true,
        project,
        orgId: authz.orgId,
        envName,
        entries,
      },
      200,
    );
  });

  router.post("/api/projects/:project/environments/:envName/data/seed", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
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

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const body = ((await c.req.json().catch(() => null)) ?? {}) as {
      orgId?: string;
      ddl?: string[];
      tables?: unknown;
      rows?: unknown;
    };

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "mutate", body.orgId ?? c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    // Story 16 guards stay: raw DDL is refused and rows may only go into this project's own blueprint entity tables.
    // Story 17: the rows are written to the project's own data store (the active sandbox D1 for preview), never
    // to STUDIO_DB; with no data store the seed answers 503 (PREVIEW_NOT_DEPLOYED, or NOT_CONFIGURED for production) and
    // writes nothing.
    if (Array.isArray(body.ddl) && body.ddl.length > 0) {
      return c.json(
        {
          error: {
            code: "SEED_DDL_REFUSED",
            message: "Raw DDL is not accepted; declare entities in the blueprint and seed their tables",
          },
        },
        400,
      );
    }

    const invalidRows = (message: string) => ({ error: { code: "SEED_ROWS_INVALID", message: `Nothing was written: ${message}` } });
    const tables = seedTablesOf(body);

    const description = await describeProjectEnvironmentData(c.env, project, dataSchemas);
    if (!description.stateRead) throw projectStateUnavailable();
    const entityTables = description.entityTables;

    const refusedTables = tables.filter((t) => !entityTables.has(t));
    if (refusedTables.length > 0) {
      return c.json(
        {
          error: {
            code: "SEED_TABLE_FORBIDDEN",
            message: `Only this project's blueprint entity tables can be seeded; refused: ${refusedTables.join(", ")}`,
            refusedTables,
          },
        },
        403,
      );
    }

    const ledgerTable = tables.find(isImmutableLedgerTable);
    if (ledgerTable) {
      return c.json(
        { error: { code: "LEDGER_IMMUTABLE_READ_ONLY", message: `Table "${ledgerTable}" is a wallet or usage ledger, which can't be seeded.` } },
        403,
      );
    }

    const read = seedRowsOf(body);
    if (!read.ok) return c.json(invalidRows(read.message), 422);

    const dataStore = await resolveProjectDataStore(c.env, db, project, authz.orgId, parsedEnvName.data, dataSchemas);
    if (!dataStore) {
      return projectDataStoreNotConfigured(project, parsedEnvName.data);
    }
    if (dataStore.kind === "preview") await applyPreviewDataSchema(c.env, project, dataStore.sandboxId, description);

    const result = await addSeedRows(dataStore.d1, read.tables);
    if ("invalid" in result) return c.json(invalidRows(result.invalid), 422);
    const insertedCount = Object.values(result.added).reduce((sum, count) => sum + count, 0);
    const keptCount = [...read.tables.values()].reduce((sum, rows) => sum + rows.length, 0) - insertedCount;
    const recorded =
      insertedCount === 0
        ? {}
        : await recordedAfter(() =>
            recordStudioAuditLog(db, {
              orgId: authz.orgId,
              projectId: project,
              actorType: resolved.caller.author.type,
              actorId: resolved.caller.author.id,
              action: "data_browser.seed",
              status: "succeeded",
              targetRef: dataStore.sandboxId,
              details: { envName: parsedEnvName.data, added: result.added, keptCount },
            }),
          );

    return c.json({ ok: true, project, insertedCount, keptCount, dataStore: { kind: "sandbox", sandboxId: dataStore.sandboxId }, ...recorded }, 200);
  });

  return router;
}
