// Issue #218: a project's sandbox and its data as Studio reads them, and the pruning of expired ones, moved from index.ts.
import { Hono } from "hono";
import type { Context } from "hono";
import { tableName as entityTableName } from "@tangebricks/sdk";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import { studioSandboxPlatformFor } from "../studio-sandbox-platform.ts";
import { loadProjectSandboxSummary } from "../sandbox-summary.ts";
import { authorizeProjectAccess, refuseNonPlatformOperator, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import { describeProjectEnvironmentData, projectDataStoreNotConfigured, projectStateUnavailable, projectTestStoreStatus } from "../project-data-store.ts";
import type { ProjectDataSchemas, ProjectEnvironmentDataDescription } from "../project-data-store.ts";
import { sandboxOrigin } from "../../../../packages/deploy/src/sandbox-host.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { SANDBOX_SAMPLE_ROW_LIMIT, sandboxSampleRows } from "../sandbox-sample.ts";
import { loadSandboxLastDeploy } from "../sandbox-deploy-steps.ts";
import { pruneExpiredSandboxes } from "../sandbox-prune.ts";

export interface SandboxRoutesOptions {
  /** The app's catalog and its cache of assembled schemas: one per app, never module state. */
  readonly dataSchemas: ProjectDataSchemas;
}

// Story 8.11: Try your app's sample request. The hosted sandbox runs inside this Worker (SandboxDispatchPlatform), and
// its own address (`https://<id>.sandbox.tangebricks.com`) does not resolve, so Studio reaches the sandbox app through
// these routes. Read access to the project, as for every other sandbox read.
//
//   GET .../sandbox/app/data          -> the app's data tables this route can read, in the blueprint's order
//   GET .../sandbox/app/data/:entity  -> one workspace's rows of that table, read through the sandbox app's data route
//
// Like the Data Browser, a read covers one workspace (`?workspaceId=`, else the first workspace with rows in the
// table, by id), drops every secret column (the Data Browser's rule: its name patterns plus the brick-declared secret
// fields, any case) and shows at most SANDBOX_SAMPLE_ROW_LIMIT rows, with `truncated` when there are more. The answer
// is only `{ ok, table, rows, truncated }`.
const SANDBOX_SAMPLE_WORKSPACE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** The declared entities whose tables Studio builds (and so the sandbox has, once deployed), in declaration order. */
function sandboxReadableEntities(description: ProjectEnvironmentDataDescription): Array<{ entity: string; table: string }> {
  const readable: Array<{ entity: string; table: string }> = [];
  for (const entity of description.declaredEntities) {
    const table = entityTableName({ name: entity });
    if (description.entityTables.has(table) && !readable.some((r) => r.table === table)) readable.push({ entity, table });
  }
  return readable;
}

async function authorizeSandboxAppRead(c: Context<{ Bindings: StudioApiEnv }>) {
  const resolved = await resolveStudioCaller(c.env, c.req.raw);
  if (!resolved.ok) return { ok: false as const, response: c.json({ error: resolved.error }, 401) };
  const project = c.req.param("project") ?? "";
  if (!PROJECT_SLUG_PATTERN.test(project)) {
    return { ok: false as const, response: c.json({ error: { code: "INVALID_PROJECT_SLUG", message: `Invalid project slug "${project}"` } }, 400) };
  }
  const db = c.env.STUDIO_DB;
  await ensureStudioD1Schema(db);
  const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
  if (!authz.ok) return { ok: false as const, response: c.json({ error: authz.error }, authz.status) };
  return { ok: true as const, project, db };
}

/** Prunes expired sandboxes, and reads a project's sandbox, its test store and its app's data. */
export function createSandboxRoutes({ dataSchemas }: SandboxRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/admin/sandboxes/prune", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    // Story 16: platform operators only (PX_PLATFORM_OPERATORS); MCP tokens never.
    const operatorRefusal = refuseNonPlatformOperator(c.env, resolved.caller);
    if (operatorRefusal) {
      return c.json({ error: operatorRefusal }, 403);
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const rawBody = ((await c.req.json().catch(() => null)) ?? {}) as {
      now?: string | number;
    };
    const nowInput = rawBody.now !== undefined ? rawBody.now : (c.req.query("now") ?? undefined);

    const result = await pruneExpiredSandboxes(db, {
      ...(nowInput !== undefined ? { now: nowInput } : {}),
      platform: (project: string) => studioSandboxPlatformFor(c.env, project),
    });

    return c.json(result, 200);
  });

  router.get("/api/projects/:project/sandbox", async (c) => {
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

    const nowQuery = c.req.query("now");
    const nowMs = nowQuery && Number.isFinite(Date.parse(nowQuery)) ? Date.parse(nowQuery) : Date.now();
    const sandbox = await loadProjectSandboxSummary(db, project, () => studioSandboxPlatformFor(c.env, project), nowMs);
    // Story 8.10: the latest sandbox deploy's steps with their times, and the deploy's own start, finish and duration.
    const lastDeploy = await loadSandboxLastDeploy(db, project);

    return c.json(
      {
        ok: true,
        project,
        orgId: authz.orgId,
        sandbox,
        lastDeploy,
      },
      200,
    );
  });

  // Story 11.25: whether the project's test store (where test runs write) is there, and until when it is kept. Read access
  // to the project; never its rows. The first test run shows "Preparing a test space" while `exists` is false.
  router.get("/api/projects/:project/test-data", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }
    const project = c.req.param("project");
    if (!PROJECT_SLUG_PATTERN.test(project)) {
      return c.json({ error: { code: "INVALID_PROJECT_SLUG", message: `Invalid project slug "${project}"` } }, 400);
    }
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);
    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }
    const testData = await projectTestStoreStatus(c.env, project);
    if (!testData) return projectDataStoreNotConfigured(project, "test");
    return c.json({ ok: true, project, testData }, 200);
  });

  router.get("/api/projects/:project/sandbox/app/data", async (c) => {
    const access = await authorizeSandboxAppRead(c);
    if (!access.ok) return access.response;
    const description = await describeProjectEnvironmentData(c.env, access.project, dataSchemas);
    if (!description.stateRead) throw projectStateUnavailable();
    return c.json({ ok: true, tables: sandboxReadableEntities(description) }, 200);
  });

  router.get("/api/projects/:project/sandbox/app/data/:entity", async (c) => {
    const access = await authorizeSandboxAppRead(c);
    if (!access.ok) return access.response;
    const { project, db } = access;

    const entity = c.req.param("entity");
    const description = await describeProjectEnvironmentData(c.env, project, dataSchemas);
    if (!description.stateRead) throw projectStateUnavailable();
    const readable = sandboxReadableEntities(description).find((r) => r.entity === entity);
    if (!readable) {
      return c.json({ error: { code: "TABLE_NOT_FOUND", message: `The app declares no data table named "${entity}".` } }, 404);
    }
    const table = readable.table;
    const requestedWorkspace = c.req.query("workspaceId");
    if (requestedWorkspace !== undefined && !SANDBOX_SAMPLE_WORKSPACE_PATTERN.test(requestedWorkspace)) {
      return c.json({ error: { code: "VALIDATION_FAILED", message: "workspaceId must be 1-128 letters, digits, dots, colons, dashes or underscores." } }, 422);
    }

    const active = await db
      .prepare("SELECT sandbox_id FROM studio_sandboxes WHERE project_id = ? AND status = 'active' ORDER BY created_at DESC, expires_at DESC LIMIT 1")
      .bind(project)
      .first<{ sandbox_id: string }>();
    const sandboxPlatform = studioSandboxPlatformFor(c.env, project);
    const sandboxDb = active ? ((await sandboxPlatform.getDatabaseBindings(active.sandbox_id))?.rawD1 ?? null) : null;
    if (!active || !sandboxDb) {
      return c.json({ error: { code: "SANDBOX_NOT_FOUND", message: "The project has no running sandbox." } }, 404);
    }

    // A table the blueprint declares now but the running sandbox was deployed without: the sandbox is out of date. The
    // names and workspaces are compared here, not in SQL, because the sandbox's in-memory database reads only plain
    // selects (it ignores a name filter, ORDER BY and LIMIT).
    const tables = await sandboxDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    if (!(tables.results ?? []).some((t) => t.name === table)) {
      return c.json(
        { error: { code: "SANDBOX_OUT_OF_DATE", message: `The running sandbox has no "${entity}" table yet; deploy again to try the new table.` } },
        409,
      );
    }
    let workspaceId = requestedWorkspace ?? null;
    if (workspaceId === null) {
      const seen = await sandboxDb
        .prepare(`SELECT DISTINCT "workspace_id" AS workspace_id FROM "${table}"`)
        .all<{ workspace_id: unknown }>()
        .catch(() => ({ results: [] as Array<{ workspace_id: unknown }> }));
      const ids = (seen.results ?? []).map((r) => r.workspace_id).filter((id): id is string => typeof id === "string" && id.trim().length > 0);
      workspaceId = ids.length > 0 ? ids.reduce((min, id) => (id < min ? id : min)) : null;
    }
    if (workspaceId === null) {
      // No workspace has a row yet, so there is nothing to read.
      return c.json({ ok: true, table, rows: [], truncated: false }, 200);
    }

    const query = new URLSearchParams({ workspaceId, limit: String(SANDBOX_SAMPLE_ROW_LIMIT + 1) });
    let answer: Response;
    try {
      answer = await sandboxPlatform.dispatchRequest(
        new Request(`${sandboxOrigin(active.sandbox_id)}/data/${encodeURIComponent(table)}?${query}`, {
          method: "GET",
          headers: { "x-px-sandbox-id": active.sandbox_id },
        }),
      );
    } catch {
      return c.json({ error: { code: "SANDBOX_APP_UNREADABLE", message: "The sandbox app failed while reading the table." } }, 502);
    }
    const body = (await answer.json().catch(() => null)) as { ok?: unknown; rows?: unknown; error?: { code?: unknown; message?: unknown } } | null;
    if (body === null || typeof body !== "object") {
      return c.json({ error: { code: "SANDBOX_APP_UNREADABLE", message: "The sandbox app answered without JSON." } }, 502);
    }
    if (!answer.ok) {
      const code = typeof body.error?.code === "string" ? body.error.code : "SANDBOX_APP_UNREADABLE";
      const message = typeof body.error?.message === "string" ? body.error.message : "The sandbox app refused the read.";
      return c.json({ error: { code, message } }, (answer.status >= 400 && answer.status < 600 ? answer.status : 502) as 502);
    }
    if (!Array.isArray(body.rows)) {
      return c.json({ error: { code: "SANDBOX_APP_UNREADABLE", message: "The sandbox app's answer has no rows." } }, 502);
    }
    const shaped = sandboxSampleRows(body.rows as Array<Record<string, unknown>>, description.secretColumns);
    return c.json({ ok: true, table, rows: shaped.rows, truncated: shaped.truncated }, 200);
  });

  return router;
}
