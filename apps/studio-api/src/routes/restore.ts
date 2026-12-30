// Story 16.10: what an operator needs around a restore of Studio's own database (docs/bad-days.md): the list of who has
// access, taken before it; ending all access, after it; and the check whether the parts of Studio fit together.
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { isClosed } from "../closed.ts";
import { asOperator, recorded } from "../operator-log.ts";
import { AccessListSchema, compareWithList, deleteOrganizationAgain, endAllAccessStatements, takeAccessList } from "../restore-access.ts";
import { checkStep } from "../restore-check.ts";
import { closeProjectSockets } from "../socket-access.ts";

type Ctx = Context<{ Bindings: StudioApiEnv }>;

export const END_ACCESS_CONFIRMATION = "end all access";
/** Each takes some 40 statements, and a Worker may do 1,000 in a request on the free plan. */
const ORGANIZATIONS_PER_REQUEST = 15;

const EndAccessSchema = z.strictObject({ confirm: z.string(), list: AccessListSchema.optional(), removals: z.number().int().optional() });
const PROJECTS_PER_CLOSE = 200;
/** Not ended by a row: a live connection stays open while its project sleeps, also when Studio is deployed again. */
const THEN = "Sign in again, then send POST /api/admin/restore/close-connections until it says finished: live connections are still open.";

const CheckSchema = z.strictObject({ after: z.string().max(500).nullish() });

const STEPS = 'Send {} to begin, and {"after": "..."} with the "next" of the last answer to go on.';
const invalid = (c: Ctx, message: string) => c.json({ error: { code: "INVALID_RESTORE_REQUEST", message } }, 400);
const notClosed = (c: Ctx) =>
  c.json({ error: { code: "STUDIO_NOT_CLOSED", message: "Close Studio first (PX_STUDIO_CLOSED), so that nothing changes meanwhile. Nothing was done." } }, 409);

export function createRestoreRoutes(): Hono<{ Bindings: StudioApiEnv }> {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/admin/restore/access-list", (c) =>
    asOperator(c, async (caller) => {
      if (!isClosed(c.env)) return notClosed(c);
      const since = new Date(c.req.query("since") ?? "");
      if (Number.isNaN(since.getTime())) return invalid(c, "Give the moment you go back to, for example ?since=2026-12-31T09:00:00Z.");
      const list = await takeAccessList(c.env.STUDIO_DB, since.toISOString());
      await recorded(c, caller, "operator.take_access_list", [], { details: { since: since.toISOString() } });
      return c.json(list, 200, { "cache-control": "no-store" });
    }),
  );

  router.post("/api/admin/restore/end-access", (c) =>
    asOperator(c, async (caller) => {
      const parsed = EndAccessSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return invalid(c, `Send {"confirm": "${END_ACCESS_CONFIRMATION}"}, and after a restore also "list" with the whole access list.`);
      const { confirm, list, removals: expected } = parsed.data;
      if (confirm !== END_ACCESS_CONFIRMATION) {
        const message = `This signs everybody out, you too, and ends every agent token, open invitation and approval. To do it, send "confirm": "${END_ACCESS_CONFIRMATION}". Nothing was done.`;
        return c.json({ error: { code: "END_ACCESS_NOT_CONFIRMED", message } }, 422);
      }
      const db = c.env.STUDIO_DB;
      const now = new Date().toISOString();
      if (!list) {
        await recorded(c, caller, "operator.end_all_access", endAllAccessStatements(db, now), { details: { withList: false } });
        return c.json({ finished: true, withList: false, next: THEN });
      }
      if (!isClosed(c.env)) return notClosed(c);
      await ensureStudioD1Schema(db);
      const { found, doubtful, statements } = await compareWithList(c.env, list, now);
      const removals = found.membersRemoved + found.signInsRemoved;
      if (doubtful && removals !== expected) {
        const message = `The list would remove ${found.membersRemoved} memberships and ${found.signInsRemoved} ways to sign in, more than half of one of them. If the accident deleted them, the list is wrong: read "When the list is wrong" in docs/bad-days.md. If it is right, add "removals": ${removals}. Nothing was done.`;
        return c.json({ error: { code: "ACCESS_LIST_DOUBTFUL", message, removals } }, 409);
      }
      // First, because the caller is signed out at the end: with many of them the same request is sent again.
      const orgs = found.organizationsDeleted;
      for (const org of orgs.slice(0, ORGANIZATIONS_PER_REQUEST)) await deleteOrganizationAgain(db, list, org);
      const left = orgs.length - ORGANIZATIONS_PER_REQUEST;
      if (left > 0) {
        await recorded(c, caller, "operator.end_all_access", [], { details: { withList: true, finished: false, left } });
        return c.json({ finished: false, message: `${left} deleted organizations are left, and access is not ended yet. Send the same request again.` }, 202);
      }
      const { look: _look, organizationsDeleted, projectsDeleted, deployedSince, ...counts } = found;
      const details = {
        withList: true,
        finished: true,
        takenAt: list.takenAt,
        ...counts,
        organizationsDeleted: organizationsDeleted.length,
        projectsDeleted: projectsDeleted.length,
        deployedSince: deployedSince.length,
      };
      // All of it or nothing.
      await recorded(c, caller, "operator.end_all_access", [...endAllAccessStatements(db, now), ...statements], { details });
      return c.json({ finished: true, withList: true, next: THEN, ...found });
    }),
  );

  router.post("/api/admin/restore/close-connections", (c) =>
    asOperator(c, async (caller) => {
      const parsed = CheckSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return invalid(c, STEPS);
      const after = parsed.data.after ?? null;
      const rows = await c.env.STUDIO_DB.prepare("SELECT project_id FROM projects WHERE project_id > ? ORDER BY project_id LIMIT ?")
        .bind(after ?? "", PROJECTS_PER_CLOSE)
        .all<{ project_id: string }>();
      const projects = (rows.results ?? []).map((row) => row.project_id);
      const { closed, failedProjects } = await closeProjectSockets(c.env, projects, { all: true });
      await recorded(c, caller, "operator.close_connections", [], { details: { after, closed, failedProjects } });
      const next = projects.length === PROJECTS_PER_CLOSE ? projects.at(-1)! : null;
      return c.json({ closed, failedProjects, next, finished: next === null });
    }),
  );

  router.post("/api/admin/restore/check", (c) =>
    asOperator(c, async (caller) => {
      const parsed = CheckSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return invalid(c, STEPS);
      const after = parsed.data.after ?? null;
      const step = await checkStep(c.env, after);
      await recorded(c, caller, "operator.restore_check", [], { details: { after, checked: step.checked, findings: step.findings.length } });
      return c.json({ ...step, finished: step.next === null });
    }),
  );
  return router;
}
