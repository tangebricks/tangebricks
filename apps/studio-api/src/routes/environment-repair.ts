// Story 14.26: the repair of a project's saved environments that are recorded under another organization. Nothing reads such
// a row, and it keeps the project from being connected. The repair deletes it. Nothing in it is kept: its account, token and
// deployed state may have been written by the other organization, so the project's own must not build on them.
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import type { D1Like } from "@tangebricks/sdk";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller, studioAuditLogStatements } from "../auth.ts";
import type { StudioCaller } from "../auth.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { savedEnvironments, savedEnvironmentsStatement } from "../security/token-vault.ts";

const ACTION = "environment.repair_organization";

const RepairBodySchema = z
  .object({
    confirm: z.literal(true),
    environments: z
      .array(z.enum(["preview", "production"]))
      .min(1)
      .max(2),
  })
  .strict();

const LOST = [
  "The saved Cloudflare account and token of these environments. Connect Cloudflare again to deploy.",
  "Studio's record of what is deployed there: the revision, the build, the applied migrations and which secrets were sent. The next deploy is planned as a first deploy, so read its plan before you apply it.",
];
const KEPT = [
  "The project, its history of revisions, its connections and its secrets.",
  "Everything in Cloudflare. Studio deletes no app and no database, and an app that runs keeps running.",
];

const misrecordedStatement = (db: D1Like, project: string, orgId: string) =>
  db.prepare("SELECT env_name FROM project_environments WHERE project_id = ? AND org_id <> ? ORDER BY env_name").bind(project, orgId);

/** The names of `project`'s environments that are recorded under another organization than the project's, `orgId`. */
async function misrecorded(db: D1Like, project: string, orgId: string): Promise<string[]> {
  return ((await misrecordedStatement(db, project, orgId).all<{ env_name: string }>()).results ?? []).map((row) => row.env_name);
}

/** The project's environments, and the names of those Studio does not use until they are repaired, in one round trip. */
export async function readEnvironmentsAndRepair(db: D1Like, project: string, orgId: string) {
  const [saved, other] = await db.batch([savedEnvironmentsStatement(db, { orgId, projectId: project }), misrecordedStatement(db, project, orgId)]);
  const toRepair = ((other?.results ?? []) as Array<{ env_name: string }>).map((row) => row.env_name);
  return {
    environments: savedEnvironments((saved?.results ?? []) as Parameters<typeof savedEnvironments>[0]),
    repair: toRepair.length > 0 ? { environmentsToRepair: toRepair } : {},
  };
}

/** The signed-in owner of the project's own organization, or the refusal. A read, so a project that does not exist is a 404. */
async function authorizeOwner(c: Context<{ Bindings: StudioApiEnv }>): Promise<{ caller: StudioCaller; project: string; orgId: string } | Response> {
  const resolved = await resolveStudioCaller(c.env, c.req.raw);
  if (!resolved.ok) return c.json({ error: resolved.error }, 401);
  const { caller } = resolved;
  const project = c.req.param("project") ?? "";
  if (!PROJECT_SLUG_PATTERN.test(project)) return c.json({ error: { code: "INVALID_PROJECT_SLUG", message: "Invalid project slug" } }, 400);
  const db = c.env.STUDIO_DB;
  const authz = await authorizeProjectAccess(db, caller, project, "read");
  const allowed = authz.ok && authz.role === "owner" && caller.kind === "session";
  if (allowed) return { caller, project, orgId: authz.orgId };
  const error = authz.ok
    ? { code: "FORBIDDEN_ROLE", message: "Only an owner of the project's organization, signed in to Studio, can repair its environments" }
    : authz.error;
  const status = authz.ok ? 403 : authz.status;
  if (status === 403)
    await recordStudioAuditLog(db, {
      orgId: authz.orgId,
      projectId: project,
      actorType: caller.author.type,
      actorId: caller.author.id,
      action: ACTION,
      status: "forbidden",
      details: { code: error.code },
      request: c.req.raw,
    });
  return c.json({ error }, status);
}

export function createEnvironmentRepairRoutes() {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  /** What the repair would remove, and what is lost with it. Changes nothing. */
  router.get("/api/projects/:project/environment-repair", async (c) => {
    const found = await authorizeOwner(c);
    if (found instanceof Response) return found;
    const environments = await misrecorded(c.env.STUDIO_DB, found.project, found.orgId);
    if (environments.length === 0) return c.json({ project: found.project, needed: false, environments });
    const confirmWith = { confirm: true, environments };
    return c.json({ project: found.project, needed: true, environments, lost: LOST, kept: KEPT, confirmWith });
  });

  router.post("/api/projects/:project/environment-repair", async (c) => {
    const found = await authorizeOwner(c);
    if (found instanceof Response) return found;
    const { caller, project, orgId } = found;
    const db = c.env.STUDIO_DB;
    const parsed = RepairBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.json({ error: { code: "INVALID_REPAIR_BODY", message: "GET this address first, then send its confirmWith", issues: parsed.error.issues } }, 400);

    const environments = await misrecorded(db, project, orgId);
    const named = [...new Set(parsed.data.environments)].sort().join();
    if (environments.join() !== named)
      return c.json(
        { error: { code: "REPAIR_CHANGED", message: "These are not the environments that need the repair now. Look again before you confirm." } },
        409,
      );

    // One transaction: the audit row, then the rows it is about. Both ask the same again: the caller is an owner of the
    // project's organization, and the rows are exactly the confirmed ones. So either both happen or neither.
    const when = `EXISTS (SELECT 1 FROM projects p JOIN studio_org_members m ON m.org_id = p.org_id AND m.user_id = ?1 AND m.role = 'owner'
        WHERE p.project_id = ?2 AND p.org_id = ?3)
      AND ?4 = (SELECT group_concat(env_name) FROM (SELECT env_name FROM project_environments WHERE project_id = ?2 AND org_id <> ?3 ORDER BY env_name))`;
    const binds = [caller.userId, project, orgId, named];
    const audit = await studioAuditLogStatements(
      db,
      {
        orgId,
        projectId: project,
        actorType: caller.author.type,
        actorId: caller.author.id,
        action: ACTION,
        status: "succeeded",
        details: { removed: environments },
        request: c.req.raw,
      },
      { sql: when, binds },
    );
    const results = await db.batch([
      ...audit,
      db.prepare(`DELETE FROM project_environments WHERE project_id = ?2 AND org_id <> ?3 AND ${when} RETURNING env_name`).bind(...binds),
    ]);
    const removed = (results.at(-1)?.results ?? []).map((row) => String(row.env_name)).sort();
    if (removed.length === 0) return c.json({ error: { code: "REPAIR_CHANGED", message: "Nothing was removed: this changed meanwhile. Look again." } }, 409);
    return c.json({ ok: true, project, removed, next: "Connect Cloudflare again, then read the plan before you deploy." });
  });

  return router;
}
