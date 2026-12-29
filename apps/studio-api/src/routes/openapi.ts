// Issue #218: a project's OpenAPI document, now or at a revision, moved from index.ts.
import { Hono } from "hono";
import { assemble, generateOpenApiSpec } from "@tangebricks/assembler";
import type { Catalog } from "@tangebricks/assembler";
import { catalogForState, PROJECT_SLUG_PATTERN, toAssemblerBlueprint } from "@tangebricks/blueprint";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { authorizeProjectAccess, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";

export interface OpenApiRoutesOptions {
  readonly catalog: Catalog;
}

export function createOpenApiRoutes({ catalog }: OpenApiRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/projects/:project/openapi.json", async (c) => {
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

    await ensureStudioD1Schema(c.env.STUDIO_DB);
    const authz = await authorizeProjectAccess(c.env.STUDIO_DB, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const revParam = c.req.query("rev");
    const stub = getBlueprintStub(c.env, project);
    let targetState: ProjectStatePayload["state"] | undefined;

    if (revParam !== undefined && revParam.trim() !== "") {
      const parsedRev = Number(revParam);
      if (!Number.isSafeInteger(parsedRev) || parsedRev < 0) {
        return c.json(
          {
            error: {
              code: "INVALID_REVISION",
              message: `Invalid revision "${revParam}"`,
            },
          },
          400,
        );
      }
      const revRes = await stub.fetch(`http://blueprint-do/revisions/${parsedRev}?project=${encodeURIComponent(project)}`, { method: "GET" });
      if (revRes.status !== 200) {
        const errBody = await revRes.json().catch(() => ({
          error: { code: "REVISION_NOT_FOUND", message: `Revision ${parsedRev} not found` },
        }));
        return c.json(errBody, revRes.status as 404);
      }
      const revData = (await revRes.json()) as { state?: ProjectStatePayload["state"] };
      targetState = revData.state;
    } else {
      const stateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
      const current = (await stateRes.json()) as ProjectStatePayload;
      targetState = current.state;
    }

    const blueprintInput = targetState ? toAssemblerBlueprint(targetState) : { project, identity: "stub", bricks: [], entities: [], workflows: [] };

    const assembled = assemble(blueprintInput, targetState ? catalogForState(catalog, targetState) : catalog);
    const specJson =
      assembled.ok && assembled.files["openapi.json"]
        ? assembled.files["openapi.json"]
        : JSON.stringify(
            generateOpenApiSpec(
              {
                project,
                identity: targetState?.identity ?? "stub",
                bricks: targetState?.bricks ?? [],
                entities: targetState?.entities ?? [],
                workflows: targetState?.workflows ?? [],
              },
              catalog,
            ),
            null,
            2,
          ) + "\n";

    return new Response(specJson, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${project}-openapi.json"`,
        "Cache-Control": "no-store",
      },
    });
  });

  return router;
}
