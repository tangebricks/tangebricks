// Issue #218: the catalog, the starter templates, and the projects a caller may see, moved from index.ts: list, create, read.
import { Hono } from "hono";
import type { Catalog } from "@tangebricks/assembler";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import { authorizeProjectAccess, chooseSessionCreateOrg, resolveStudioCaller } from "../auth.ts";
import type { StudioOrgRole } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { listStarterTemplates } from "../templates.ts";

export interface ProjectListRoutesOptions {
  readonly catalog: Catalog;
  /** The whole Studio app: creating a project forwards to its organization route, which this router does not hold. */
  readonly app: { fetch(request: Request, env: StudioApiEnv): Response | Promise<Response> };
}

export function createProjectListRoutes({ catalog, app }: ProjectListRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/catalog", (c) => {
    const bricks: Record<string, (typeof catalog.bricks)[string]["manifest"]> = {};
    for (const [id, entry] of Object.entries(catalog.bricks)) {
      bricks[id] = entry.manifest;
    }
    return c.json(
      {
        catalogVersion: catalog.catalogVersion,
        bricks,
        nodePacks: catalog.nodePacks ?? {},
      },
      200,
    );
  });

  router.get("/api/templates", (c) => {
    const templates = listStarterTemplates();
    return c.json(
      {
        templates,
      },
      200,
    );
  });

  router.get("/api/projects", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    type ProjectListRow = {
      project_id: string;
      org_id: string;
      current_revision: number;
      semantic_hash: string;
      updated_at: string;
      display_name: string | null;
    };
    const toPayload = (rows: ProjectListRow[]) =>
      rows.map((row) => ({
        project: row.project_id,
        orgId: row.org_id,
        revision: Number(row.current_revision),
        semanticHash: row.semantic_hash,
        updatedAt: row.updated_at,
        // Story 11.17: the name people read (null: none, the slug is shown).
        displayName: row.display_name ?? null,
      }));

    // Story 16: an MCP token sees only the one project it is bound to; a client-sent org is ignored.
    if (resolved.caller.kind === "mcp_token") {
      const row = await db
        .prepare(
          "SELECT project_id, org_id, current_revision, semantic_hash, updated_at, display_name FROM projects WHERE project_id = ? AND org_id = ? LIMIT 1",
        )
        .bind(resolved.caller.projectId, resolved.caller.orgId)
        .first<ProjectListRow>();
      return c.json({ projects: toPayload(row ? [row] : []) }, 200);
    }

    // A session caller may select one of its own orgs; an org it is not a member of is refused.
    const requestedOrgId = c.req.query("orgId") ?? c.req.header("x-org-id");
    if (requestedOrgId) {
      const memberRow = await db
        .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
        .bind(requestedOrgId, resolved.caller.userId)
        .first<{ role: StudioOrgRole }>();

      if (!memberRow) {
        return c.json({ error: { code: "FORBIDDEN_ORG", message: "Caller is not a member of this organization" } }, 403);
      }

      const result = await db
        .prepare("SELECT project_id, org_id, current_revision, semantic_hash, updated_at, display_name FROM projects WHERE org_id = ? ORDER BY project_id ASC")
        .bind(requestedOrgId)
        .all<ProjectListRow>();
      return c.json({ projects: toPayload(result.results ?? []) }, 200);
    }

    const result = await db
      .prepare(
        `SELECT p.project_id, p.org_id, p.current_revision, p.semantic_hash, p.updated_at, p.display_name
         FROM projects p
         JOIN studio_org_members m ON m.org_id = p.org_id
         WHERE m.user_id = ?
         ORDER BY p.project_id ASC`,
      )
      .bind(resolved.caller.userId)
      .all<ProjectListRow>();

    return c.json({ projects: toPayload(result.results ?? []) }, 200);
  });

  router.post("/api/projects", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const rawBody = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    let targetOrgId: string;
    if (resolved.caller.kind === "mcp_token") {
      // Forwarded to the org route, which refuses MCP tokens; a client-sent org is never used for a token.
      targetOrgId = resolved.caller.orgId;
    } else {
      // Story 16: a client-sent org only selects among the caller's own orgs (else 403); with none, the caller's only
      // or personal org.
      const selected =
        typeof rawBody.orgId === "string" && rawBody.orgId.trim() ? rawBody.orgId.trim() : (c.req.query("orgId") ?? c.req.header("x-org-id") ?? undefined);
      const chosen = await chooseSessionCreateOrg(db, resolved.caller.userId, selected);
      if (!chosen.ok) {
        return c.json({ error: chosen.error }, chosen.status);
      }
      targetOrgId = chosen.orgId;
    }

    const forwardHeaders = new Headers(c.req.raw.headers);
    forwardHeaders.set("content-type", "application/json");
    forwardHeaders.delete("x-org-id");
    forwardHeaders.delete("content-length");
    const forwardReq = new Request(new URL(`/api/orgs/${encodeURIComponent(targetOrgId)}/projects`, c.req.url).toString(), {
      method: "POST",
      headers: forwardHeaders,
      body: JSON.stringify(rawBody),
    });
    return app.fetch(forwardReq, c.env);
  });

  router.get("/api/projects/:project", async (c) => {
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

    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const revisionQuery = c.req.query("revision");
    const stub = getBlueprintStub(c.env, project);
    const targetUrl = new URL("http://blueprint-do/state");
    targetUrl.searchParams.set("project", project);
    if (revisionQuery !== undefined) {
      targetUrl.searchParams.set("revision", revisionQuery);
    }

    const response = await stub.fetch(targetUrl.toString(), { method: "GET" });
    const body = (await response.json()) as Record<string, unknown>;

    if (
      response.status === 200 &&
      revisionQuery === undefined &&
      typeof body.readiness === "object" &&
      body.readiness !== null &&
      Array.isArray((body.readiness as { needs?: unknown[] }).needs)
    ) {
      const readinessObj = body.readiness as {
        ready: boolean;
        needs: Array<{ code: string; id: string; message: string; suggestedFix?: string }>;
        checks?: Record<string, boolean>;
      };
      if (readinessObj.needs.some((n) => n.code === "UNBOUND_CONNECTION" || n.code === "UNBOUND_BRICK_SECRET")) {
        const db = c.env.STUDIO_DB;
        await ensureStudioD1Schema(db);
        const boundRefs = new Set<string>();
        const refRows = await db.batch([
          db.prepare("SELECT ref FROM studio_secret_vault WHERE project_id = ? AND status = 'valid'").bind(project),
          db.prepare("SELECT ref FROM studio_connections_metadata WHERE project_id = ? AND status = 'connected'").bind(project),
        ]);
        for (const row of refRows.flatMap((r) => (r.results ?? []) as Array<{ ref: string }>)) boundRefs.add(row.ref);

        if (boundRefs.size > 0) {
          const stateObj = body.state as ProjectStatePayload["state"] | undefined;
          const nodeConnRefByNodeId = new Map<string, string>();
          for (const wf of stateObj?.workflows ?? []) {
            for (const node of wf.nodes ?? []) {
              const dataRec = (node.data ?? {}) as Record<string, unknown>;
              const connRef =
                typeof dataRec.connectionRef === "string"
                  ? dataRec.connectionRef.trim()
                  : typeof dataRec.connection === "string"
                    ? dataRec.connection.trim()
                    : "";
              if (connRef) {
                nodeConnRefByNodeId.set(node.id, connRef);
              }
            }
          }

          const filteredNeeds = readinessObj.needs.filter((need) => {
            if (need.code === "UNBOUND_CONNECTION") {
              const nodeConnRef = nodeConnRefByNodeId.get(need.id);
              if (boundRefs.has(need.id) || (nodeConnRef && boundRefs.has(nodeConnRef))) {
                return false;
              }
            }
            return true;
          });
          body.readiness = {
            ...readinessObj,
            ready: filteredNeeds.length === 0,
            needs: filteredNeeds,
          };
        }
      }
    }

    return c.json(body, response.status as 200 | 400 | 404);
  });

  return router;
}
