// Issue #218: a project's build, moved from index.ts: assembling and storing it, and reading the latest one.
import { Hono } from "hono";
import { assemble, computeBuildHash } from "@tangebricks/assembler";
import type { Catalog } from "@tangebricks/assembler";
import { catalogForState, PROJECT_SLUG_PATTERN, toAssemblerBlueprint } from "@tangebricks/blueprint";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";

export interface BuildRoutesOptions {
  readonly catalog: Catalog;
}

export function createBuildRoutes({ catalog }: BuildRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/projects/:project/build", async (c) => {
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

    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "mutate", c.req.header("x-org-id"));
    if (!authz.ok) {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.build",
        status: "forbidden",
        details: { code: authz.error.code, role: authz.role },
      });
      return c.json({ error: authz.error }, authz.status);
    }

    const stub = getBlueprintStub(c.env, project);
    const stateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
    const current = (await stateRes.json()) as ProjectStatePayload;

    const buildBlockingNeeds = current.readiness.needs.filter((n) => n.code !== "UNBOUND_BRICK_SECRET" && n.code !== "UNBOUND_CONNECTION");

    if (current.revision === 0 || buildBlockingNeeds.length > 0) {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.build",
        status: "validation_failed",
        details: { code: "PROJECT_NOT_READY", revision: current.revision },
      });
      return c.json(
        {
          error: {
            code: "PROJECT_NOT_READY",
            message: "Project is not ready to build",
            issues: current.readiness.needs,
          },
        },
        422,
      );
    }

    const assembled = assemble(toAssemblerBlueprint(current.state), catalogForState(catalog, current.state));
    if (!assembled.ok) {
      await recordStudioAuditLog(c.env.STUDIO_DB, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.build",
        status: "validation_failed",
        details: { code: "ASSEMBLE_FAILED", errors: assembled.errors },
      });
      return c.json(
        {
          error: {
            code: "ASSEMBLE_FAILED",
            message: assembled.errors.join("; "),
            issues: assembled.errors.map((err) => ({
              code: "ASSEMBLE_ERROR",
              path: "project",
              message: err,
            })),
          },
        },
        422,
      );
    }

    const buildHash = await computeBuildHash(assembled.files);
    const fileCount = Object.keys(assembled.files).length;
    const byteCount = Object.values(assembled.files).reduce((sum, text) => sum + new TextEncoder().encode(text).length, 0);

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);
    await db
      .prepare(
        `INSERT INTO studio_builds (project_id, revision, build_hash, semantic_hash, file_count, byte_count, files_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(project_id, revision) DO UPDATE SET
           build_hash = excluded.build_hash,
           semantic_hash = excluded.semantic_hash,
           file_count = excluded.file_count,
           byte_count = excluded.byte_count,
           files_json = excluded.files_json,
           created_at = excluded.created_at`,
      )
      .bind(project, current.revision, buildHash, current.semanticHash, fileCount, byteCount, JSON.stringify(assembled.files))
      .run();

    await recordStudioAuditLog(db, {
      orgId: authz.orgId,
      projectId: project,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "project.build",
      status: "succeeded",
      details: { revision: current.revision, buildHash, files: fileCount, bytes: byteCount },
    });

    return c.json(
      {
        project,
        revision: current.revision,
        buildHash,
        semanticHash: current.semanticHash,
        files: fileCount,
        bytes: byteCount,
      },
      200,
    );
  });

  router.get("/api/projects/:project/build", async (c) => {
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

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const studioRow = await db
      .prepare(
        `SELECT revision, build_hash, semantic_hash, file_count, byte_count, files_json
         FROM studio_builds
         WHERE project_id = ?
         ORDER BY revision DESC
         LIMIT 1`,
      )
      .bind(project)
      .first<{
        revision: number;
        build_hash: string;
        semantic_hash: string;
        file_count: number;
        byte_count: number;
        files_json: string;
      }>();

    if (studioRow) {
      return c.json(
        {
          project,
          revision: Number(studioRow.revision),
          buildHash: studioRow.build_hash,
          semanticHash: studioRow.semantic_hash,
          files: Number(studioRow.file_count),
          bytes: Number(studioRow.byte_count),
          emittedFiles: JSON.parse(studioRow.files_json) as Record<string, string>,
        },
        200,
      );
    }

    const mcpBuildRow = await db
      .prepare(
        `SELECT project_hash, file_count, byte_count
         FROM mcp_builds
         WHERE project = ?
         LIMIT 1`,
      )
      .bind(project)
      .first<{
        project_hash: string;
        file_count: number;
        byte_count: number;
      }>();

    if (mcpBuildRow) {
      const mcpFilesRows = await db
        .prepare(`SELECT path, content FROM mcp_files WHERE project = ? ORDER BY path ASC`)
        .bind(project)
        .all<{ path: string; content: string }>();
      const emittedFiles: Record<string, string> = {};
      for (const r of mcpFilesRows.results ?? []) {
        emittedFiles[r.path] = r.content;
      }
      return c.json(
        {
          project,
          buildHash: mcpBuildRow.project_hash,
          files: Number(mcpBuildRow.file_count),
          bytes: Number(mcpBuildRow.byte_count),
          emittedFiles,
        },
        200,
      );
    }

    return c.json(
      {
        error: {
          code: "BUILD_NOT_FOUND",
          message: `No build found for project "${project}"`,
        },
      },
      404,
    );
  });

  return router;
}
