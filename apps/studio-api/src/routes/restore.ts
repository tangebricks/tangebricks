// Story 16.10: what an operator needs around a restore of Studio's own database (docs/bad-days.md): the list of who has
// access, taken before it; ending all access, after it; and the check whether the parts of Studio fit together.
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { isClosed } from "../closed.ts";
import { asOperator, recorded } from "../operator-log.ts";
import {
  AccessListSchema,
  compareWithList,
  deleteOrganizationAgain,
  deletePersonAgain,
  endAllAccessStatements,
  removeReplacedProject,
  takeAccessList,
} from "../restore-access.ts";
import { checkStep } from "../restore-check.ts";
import { closeProjectSockets } from "../socket-access.ts";

type Ctx = Context<{ Bindings: StudioApiEnv }>;

export const END_ACCESS_CONFIRMATION = "end all access";
/** Organizations, people and projects. Each takes up to some 60 statements, and a Worker may do 1,000 in a request on the free plan. */
const DELETED_PER_REQUEST = 12;
/** An older list is not the state right before the restore: it could give back what somebody lost since. */
const LIST_AGE_MS = 24 * 3_600_000;

const EndAccessSchema = z.strictObject({ confirm: z.string().optional(), list: AccessListSchema.optional(), removals: z.number().int().optional() });
const PROJECTS_PER_CLOSE = 200;
/** Not ended by a row: a live connection stays open while its project sleeps, also when Studio is deployed again. */
const THEN =
  "Sign in again. After a restore, put back the projects made since that somebody needs. Then send POST /api/admin/restore/close-connections until it says finished: live connections are still open.";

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
      const db = c.env.STUDIO_DB;
      const now = new Date().toISOString();
      if (list && !isClosed(c.env)) return notClosed(c);
      const compared = list ? await compareWithList(c.env, list, now) : null;
      if (confirm !== END_ACCESS_CONFIRMATION) {
        const message = `This signs everybody out, you too, and ends every agent token, open invitation and approval. To do it, send "confirm": "${END_ACCESS_CONFIRMATION}". Nothing was done.`;
        return c.json({ error: { code: "END_ACCESS_NOT_CONFIRMED", message }, ...(compared ? { would: compared.found } : {}) }, 422);
      }
      if (!list || !compared) {
        await recorded(c, caller, "operator.end_all_access", endAllAccessStatements(db, now), { details: { withList: false } });
        return c.json({ finished: true, withList: false, next: THEN });
      }
      const { found, doubtful, removals, tooShort, replaced, statements } = compared;
      const age = Date.now() - Date.parse(list.takenAt);
      if (tooShort || !(age < LIST_AGE_MS)) {
        const message = tooShort
          ? `The list has the passwords changed since ${list.since}, but the database was put back to before that. Undo the restore with the bookmark, take a list for the earlier moment, and go back again. Nothing was done.`
          : "The list is older than a day, so it does not say who has access now. Undo the restore with the bookmark, take a new list, and go back again. Nothing was done.";
        return c.json({ error: { code: "ACCESS_LIST_NOT_FITTING", message } }, 409);
      }
      if (doubtful && removals !== expected) {
        const message = `The list would remove ${found.membersRemoved.length} memberships, ${found.signInsRemoved.length} ways to sign in and ${found.cloudflareDisconnected.length} Cloudflare connections: more than half of one of them. If the accident deleted them, the list is wrong: read "When the list is wrong" in docs/bad-days.md. If it is right, add "removals": ${removals}. Nothing was done.`;
        return c.json({ error: { code: "ACCESS_LIST_DOUBTFUL", message, removals } }, 409);
      }
      // First, because the caller is signed out at the end: with many of them the same request is sent again. In this order: an
      // organization takes its projects along, and a person is taken out of the organizations that are left.
      const again = [
        ...replaced.map((project) => () => removeReplacedProject(db, project)),
        ...found.organizationsDeleted.map((org) => () => deleteOrganizationAgain(db, list, org)),
        ...found.peopleDeleted.map((person) => () => deletePersonAgain(c.env, list, person)),
      ];
      for (const remove of again.slice(0, DELETED_PER_REQUEST)) await remove();
      const left = again.length - DELETED_PER_REQUEST;
      if (left > 0) {
        await recorded(c, caller, "operator.end_all_access", [], { details: { withList: true, finished: false, left } });
        const message = `${left} of what had been deleted is left, and access is not ended yet. Keep this answer, and send the same request again.`;
        return c.json({ finished: false, message, ...found }, 202);
      }
      const {
        look: _look,
        organizationsDeleted,
        peopleDeleted,
        projectNamesUsedAgain,
        projectsDeleted,
        deployedSince,
        membersRemoved,
        signInsRemoved,
        cloudflareDisconnected,
        ...counts
      } = found;
      const details = {
        withList: true,
        finished: true,
        takenAt: list.takenAt,
        ...counts,
        membersRemoved: membersRemoved.length,
        signInsRemoved: signInsRemoved.length,
        cloudflareDisconnected: cloudflareDisconnected.length,
        organizationsDeleted: organizationsDeleted.length,
        peopleDeleted: peopleDeleted.length,
        projectNamesUsedAgain: projectNamesUsedAgain.length,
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
      const again = failedProjects > 0 ? { message: "Some projects did not answer. Begin again with {} after the last step." } : {};
      return c.json({ closed, failedProjects, next, finished: next === null && failedProjects === 0, ...again });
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
