import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { fieldColumns, parseEntities, requirePermission } from "@tangebricks/sdk";
import type { D1Like, RequestContext } from "@tangebricks/sdk";
import { ENTITY_PERMISSIONS } from "./permissions.ts";
import { UUID, describeIssues, entityRecords, present, q, store } from "./records.ts";
import type { Row } from "./records.ts";

// Create, list, read, update and delete for any declared entity, interpreted at run time from the declaration. No code
// is written for any entity: the validation and the SQL are built once, here and in records.ts (which the create_record
// workflow step shares), from the same declaration the assembler wrote the table from. Three rules hold for every query:
//   1. the workspace is the one the guard resolved; nothing in the URL, query or body can change it;
//   2. only identifiers that passed parseEntities (strict patterns) are ever placed in SQL text, and they are quoted;
//   3. every value from a request is a bound parameter.
// A relation field holds the id of a row of its target entity; the router checks that row exists in the same workspace
// before it writes (no FOREIGN KEY, so deleting the referenced row stays allowed).

/** The Hono environment the routes expect. Matches what the workspace guard sets, written out so bricks stay independent. */
export interface EntityEnv {
  Bindings: { DB: D1Like };
  Variables: { user?: { uid: string }; workspace?: { id: string; role: string; suspended: boolean }; ctx?: RequestContext };
}

type Ctx = Context<EntityEnv>;

const ListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

export interface EntityRoutesOptions {
  /** The declarations. Checked in full on start-up; a bad one stops the Worker from starting rather than being served. */
  entities: unknown;
}

export function createEntityRoutes(options: EntityRoutesOptions): Hono<EntityEnv> {
  const parsed = parseEntities(options.entities);
  if (!parsed.ok) throw new Error(`invalid entity declaration: ${parsed.errors.join("; ")}`);
  const router = new Hono<EntityEnv>();

  // Fails closed: with no identity or no resolved workspace, nothing below runs.
  const needWorkspace = (c: Ctx) => {
    const user = c.get("user");
    const workspace = c.get("workspace");
    if (!user) return { failure: c.json({ error: { code: "UNAUTHORIZED", message: "Unauthorized" } }, 401) } as const;
    if (!workspace) return { failure: c.json({ error: { code: "MISSING_WORKSPACE", message: "Missing workspace context" } }, 400) } as const;
    return { user, workspace } as const;
  };
  // Story 3.4: the permission check for a write, from the verified context (`ctx`, or the same guard's `workspace`).
  const mayWrite = (c: Ctx, ctx: { user: { uid: string }; workspace: { id: string; role: string } }, permission: keyof typeof ENTITY_PERMISSIONS.permissions) =>
    requirePermission(c, ENTITY_PERMISSIONS, permission, {
      ctx: c.get("ctx") ?? { userId: ctx.user.uid, workspaceId: ctx.workspace.id, role: ctx.workspace.role },
    });
  const failed = (c: Ctx, where: string, error: unknown) => {
    console.error(where, error);
    return c.json({ error: "Internal error" }, 500);
  };

  for (const entity of parsed.entities) {
    const records = entityRecords(entity);
    const { table, selectList, updateSchema } = records;
    const base = `/${entity.name}`;

    router.post(base, async (c) => {
      const ctx = needWorkspace(c);
      if ("failure" in ctx) return ctx.failure;
      const denied = await mayWrite(c, ctx, "entities.create");
      if (denied) return denied;
      try {
        const created = await records.create(c.env.DB, ctx.workspace.id, await c.req.json().catch(() => undefined));
        if (!created.ok) return c.json({ error: { code: "VALIDATION_ERROR", message: created.message } }, 400);
        return c.json({ item: created.item }, 201);
      } catch (error) {
        return failed(c, `POST ${base}:`, error);
      }
    });

    router.get(base, async (c) => {
      const ctx = needWorkspace(c);
      if ("failure" in ctx) return ctx.failure;
      const query = ListQuery.safeParse({ limit: c.req.query("limit"), offset: c.req.query("offset") });
      if (!query.success) return c.json({ error: { code: "VALIDATION_ERROR", message: describeIssues(query.error) } }, 400);
      try {
        const { results } = await c.env.DB.prepare(
          `SELECT ${selectList} FROM ${table} WHERE "workspace_id" = ? ORDER BY "created_at" DESC, "id" LIMIT ? OFFSET ?`,
        )
          .bind(ctx.workspace.id, query.data.limit, query.data.offset)
          .all<Row>();
        const total = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE "workspace_id" = ?`).bind(ctx.workspace.id).first<{ n: number }>();
        return c.json({ items: results.map((row) => present(entity, row)), total: total?.n ?? 0, limit: query.data.limit, offset: query.data.offset });
      } catch (error) {
        return failed(c, `GET ${base}:`, error);
      }
    });

    router.get(`${base}/:id`, async (c) => {
      const ctx = needWorkspace(c);
      if ("failure" in ctx) return ctx.failure;
      const id = c.req.param("id");
      if (!UUID.test(id)) return c.json({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
      try {
        const row = await records.readOne(c.env.DB, ctx.workspace.id, id);
        // A row in another workspace is answered exactly like a row that does not exist.
        return row ? c.json({ item: present(entity, row) }) : c.json({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
      } catch (error) {
        return failed(c, `GET ${base}/:id:`, error);
      }
    });

    router.patch(`${base}/:id`, async (c) => {
      const ctx = needWorkspace(c);
      if ("failure" in ctx) return ctx.failure;
      const denied = await mayWrite(c, ctx, "entities.update");
      if (denied) return denied;
      const id = c.req.param("id");
      if (!UUID.test(id)) return c.json({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
      const body = updateSchema.safeParse(await c.req.json().catch(() => undefined));
      if (!body.success) return c.json({ error: { code: "VALIDATION_ERROR", message: describeIssues(body.error) } }, 400);
      const changes = entity.fields.filter((f) => (body.data as Row)[f.name] !== undefined);
      if (changes.length === 0) return c.json({ error: { code: "VALIDATION_ERROR", message: "Nothing to update: send at least one declared field" } }, 400);
      try {
        const missing = await records.missingRelations(c.env.DB, ctx.workspace.id, body.data as Row);
        if (missing) return c.json({ error: { code: "VALIDATION_ERROR", message: missing } }, 400);
        const assignments = changes.flatMap((f) => fieldColumns(f).map((column) => `${q(column)} = ?`));
        const result = await c.env.DB.prepare(
          `UPDATE ${table} SET ${assignments.join(", ")}, "updated_at" = datetime('now') WHERE "id" = ? AND "workspace_id" = ?`,
        )
          .bind(...changes.flatMap((f) => store(f, (body.data as Row)[f.name])), id, ctx.workspace.id)
          .run();
        if (result.meta.changes === 0) return c.json({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
        return c.json({ item: present(entity, (await records.readOne(c.env.DB, ctx.workspace.id, id))!) });
      } catch (error) {
        return failed(c, `PATCH ${base}/:id:`, error);
      }
    });

    router.delete(`${base}/:id`, async (c) => {
      const ctx = needWorkspace(c);
      if ("failure" in ctx) return ctx.failure;
      const denied = await mayWrite(c, ctx, "entities.delete");
      if (denied) return denied;
      const id = c.req.param("id");
      if (!UUID.test(id)) return c.json({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
      try {
        const result = await c.env.DB.prepare(`DELETE FROM ${table} WHERE "id" = ? AND "workspace_id" = ?`).bind(id, ctx.workspace.id).run();
        return result.meta.changes === 0 ? c.json({ error: { code: "NOT_FOUND", message: "Not found" } }, 404) : c.json({ deleted: true });
      } catch (error) {
        return failed(c, `DELETE ${base}/:id:`, error);
      }
    });
  }

  return router;
}
