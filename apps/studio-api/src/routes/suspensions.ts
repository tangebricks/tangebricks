// Story 16.7, part C: the operator routes that suspend a person or an organization, undo it, and list both.
// What a suspension does is in suspensions.ts; docs/sign-up-controls.md describes it for operators.
import { Hono } from "hono";
import { z } from "zod";
import { isPlatformOperator } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { queryStudioAuditLogs } from "../auth.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { OPERATOR_LOG, asOperator, recorded } from "../operator-log.ts";
import { applySuspension, organizationsOf, suspendStatements, undoStatements } from "../suspensions.ts";
import type { SuspensionTarget } from "../suspensions.ts";

const id = z.string().trim().min(1).max(200);
const TargetSchema = z.union([
  z.object({ person: z.union([z.object({ id }).strict(), z.object({ email: z.string().trim().toLowerCase().email().max(255) }).strict()]) }),
  z.object({ organization: z.object({ id }).strict() }),
]);
const ReasonSchema = z.object({ reason: z.string().trim().min(1).max(500) });

const invalid = (message: string) => ({ code: "INVALID_SUSPENSION", message });
const TARGET_HELP = 'Send {"person": {"id": "..."}}, {"person": {"email": "..."}} or {"organization": {"id": "..."}}.';
const SUSPEND = "operator.suspend";
const UNDO = "operator.undo_suspension";

/** The account or organization that is there under this name, or null. */
async function findTarget(db: D1Like, asked: z.infer<typeof TargetSchema>): Promise<SuspensionTarget | null> {
  if ("organization" in asked) {
    const org = await db.prepare("SELECT id FROM studio_orgs WHERE id = ?").bind(asked.organization.id).first<{ id: string }>();
    return org ? { kind: "organization", id: org.id } : null;
  }
  const by = "id" in asked.person ? { column: '"id"', value: asked.person.id } : { column: 'lower("email")', value: asked.person.email };
  const user = await db.prepare(`SELECT "id" AS id, "email" AS email FROM "user" WHERE ${by.column} = ?`).bind(by.value).first<{ id: string; email: string }>();
  return user ? { kind: "person", id: user.id, email: user.email } : null;
}

export function createSuspensionRoutes(): Hono<{ Bindings: StudioApiEnv }> {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/admin/suspensions", (c) =>
    asOperator(c, async () => {
      const db = c.env.STUDIO_DB;
      const { results } = await db
        .prepare(
          `SELECT s.kind, s.id, COALESCE(u."email", o.name) AS name, s.reason, s.suspended_at AS suspendedAt, s.suspended_by AS suspendedBy
           FROM studio_suspensions s LEFT JOIN "user" u ON s.kind = 'person' AND u."id" = s.id LEFT JOIN studio_orgs o ON s.kind = 'organization' AND o.id = s.id
           WHERE s.kind <> 'token' ORDER BY s.suspended_at DESC LIMIT 1000`,
        )
        .all();
      const log = await Promise.all(
        [SUSPEND, UNDO].map((action) => queryStudioAuditLogs(db, { orgId: OPERATOR_LOG, action, limit: 100, privateDetails: true })),
      );
      return c.json({
        suspended: results ?? [],
        log: log
          .flat()
          .sort((a, b) => b.ts.localeCompare(a.ts))
          .map(({ ts, actorId, action, targetRef, details }) => ({ at: ts, by: actorId, action, about: targetRef, ...details })),
      });
    }),
  );

  router.post("/api/admin/suspensions", (c) =>
    asOperator(c, async (caller) => {
      const body: unknown = await c.req.json().catch(() => null);
      const asked = TargetSchema.safeParse(body);
      if (!asked.success) return c.json({ error: invalid(TARGET_HELP) }, 400);
      const reason = ReasonSchema.safeParse(body);
      if (!reason.success) return c.json({ error: invalid('Give a "reason" of 1 to 500 characters. Only operators see it.') }, 400);
      const db = c.env.STUDIO_DB;
      const target = await findTarget(db, asked.data);
      if (!target) return c.json({ error: { code: "NOT_FOUND", message: "There is no such person or organization" } }, 404);
      if (target.kind === "person" && (target.id === caller.userId || isPlatformOperator(c.env, target.id))) {
        const message = "An operator cannot be suspended. Take the person out of PX_PLATFORM_OPERATORS first.";
        return c.json({ error: { code: "OPERATOR_NOT_SUSPENDED", message } }, 409);
      }
      const change = await suspendStatements(c.env, target, { operatorId: caller.userId, reason: reason.data.reason, at: new Date().toISOString() });
      await recorded(c, caller, SUSPEND, change, { targetRef: `${target.kind}:${target.id}`, details: { reason: reason.data.reason } });
      const effect = await applySuspension(c.env, target, true);
      return c.json({
        kind: target.kind,
        id: target.id,
        suspended: true,
        ...effect,
        ...(target.kind === "person" ? { organizations: await organizationsOf(db, target.id) } : {}),
      });
    }),
  );

  router.post("/api/admin/suspensions/undo", (c) =>
    asOperator(c, async (caller) => {
      const asked = TargetSchema.safeParse(await c.req.json().catch(() => null));
      if (!asked.success) return c.json({ error: invalid(TARGET_HELP) }, 400);
      const db = c.env.STUDIO_DB;
      // By id also when the account or the organization is gone: its row may still be there.
      const named = "organization" in asked.data ? asked.data.organization : asked.data.person;
      const kind = "organization" in asked.data ? ("organization" as const) : ("person" as const);
      const target = (await findTarget(db, asked.data)) ?? ("id" in named ? { kind, id: named.id } : null);
      if (!target) return c.json({ error: { code: "NOT_FOUND", message: "There is no such person or organization" } }, 404);
      const changed = await recorded(c, caller, UNDO, undoStatements(db, target), { targetRef: `${target.kind}:${target.id}` });
      const { sandboxes } = await applySuspension(c.env, target, false);
      return c.json({ kind: target.kind, id: target.id, suspended: false, changed: changed > 0, sandboxes });
    }),
  );

  return router;
}
