import { Hono } from "hono";
import type { Context } from "hono";
import { refuseMcpTokenOnOrgRoute, resolveStudioCaller } from "../auth.ts";
import type { StudioCaller } from "../auth.ts";
import { SESSION_OVER } from "../password.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import {
  PUSH_RATE_LIMITS,
  PushSubscribeBodySchema,
  PushUnsubscribeBodySchema,
  deletePushSubscription,
  listPushSubscriptions,
  pushPublicKey,
  pushRateLimited,
  pushSubscriptionProblem,
  upsertPushSubscription,
} from "../push/subscriptions.ts";

// Story 12.2 (architecture AD-8, AD-11; epic R9): the push subscription routes. Logic in push/subscriptions.ts.
//
//   GET    /api/push/public-key                              the VAPID public key (503 PUSH_NOT_CONFIGURED when unset)
//   POST   /api/orgs/:orgId/push/subscriptions               subscribe or refresh this device
//   GET    /api/orgs/:orgId/push/subscriptions               the caller's own devices in the org
//   DELETE /api/orgs/:orgId/push/subscriptions               this device, by its endpoint
//   DELETE /api/orgs/:orgId/push/subscriptions/:id           one of the caller's own devices
//
// A signed-in person only: an MCP token is refused (403 FORBIDDEN_TOKEN_CALLER, as every org-level route), and the org
// routes need the caller to be a member (403 FORBIDDEN_ORG). Every query is scoped to the caller's own user id, so a
// member never sees or changes another person's devices (another's id answers 404, as a missing one does). Subscribe
// and delete are rate limited per user (429 RATE_LIMITED, Retry-After).

type Ctx = Context<{ Bindings: StudioApiEnv }>;
type Refused = { response: Response };

/** The signed-in person, or the refusal: 401 with no session, 403 for an agent's MCP token. */
async function personOf(c: Ctx): Promise<Extract<StudioCaller, { kind: "session" }> | Refused> {
  const resolved = await resolveStudioCaller(c.env, c.req.raw);
  if (!resolved.ok) return { response: c.json({ error: resolved.error }, 401) };
  const tokenRefusal = refuseMcpTokenOnOrgRoute(resolved.caller);
  if (tokenRefusal || resolved.caller.kind !== "session") {
    return { response: c.json({ error: tokenRefusal ?? { code: "FORBIDDEN_TOKEN_CALLER", message: "Sign in to Studio" } }, 403) };
  }
  return resolved.caller;
}

/** The person, a member of the route's org; or the refusal. */
async function memberOf(c: Ctx): Promise<{ userId: string; orgId: string; sessionId: string } | Refused> {
  const person = await personOf(c);
  if ("response" in person) return person;
  const orgId = c.req.param("orgId") ?? "";
  const db = c.env.STUDIO_DB;
  await ensureStudioD1Schema(db);
  const member = await db
    .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
    .bind(orgId, person.userId)
    .first<{ role: string }>();
  if (!member) {
    return { response: c.json({ error: { code: "FORBIDDEN_ORG", message: "Caller is not a member of this organization" } }, 403) };
  }
  return { userId: person.userId, orgId, sessionId: person.sessionId };
}

function tooMany(c: Ctx, retryAfter: number): Response {
  c.header("Retry-After", String(retryAfter));
  return c.json({ error: { code: "RATE_LIMITED", message: "Too many push subscription changes. Try again later.", retryAfter } }, 429);
}

const notConfigured = { code: "PUSH_NOT_CONFIGURED", message: "Push notifications aren't set up on this Studio." };

export function createPushRoutes(): Hono<{ Bindings: StudioApiEnv }> {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/push/public-key", async (c) => {
    const person = await personOf(c);
    if ("response" in person) return person.response;
    const key = await pushPublicKey(c.env);
    if (!key) return c.json({ error: notConfigured }, 503);
    return c.json(key, 200);
  });

  router.post("/api/orgs/:orgId/push/subscriptions", async (c) => {
    const member = await memberOf(c);
    if ("response" in member) return member.response;
    const db = c.env.STUDIO_DB;
    const wait = await pushRateLimited(db, c.env as unknown as Record<string, unknown>, PUSH_RATE_LIMITS.subscribe, member.userId);
    if (wait !== null) return tooMany(c, wait);
    const parsed = PushSubscribeBodySchema.safeParse(await c.req.json().catch(() => null));
    const problem = parsed.success ? pushSubscriptionProblem(parsed.data) : parsed.error.issues.map((i) => i.message).join("; ");
    if (!parsed.success || problem) {
      return c.json({ error: { code: "INVALID_PUSH_SUBSCRIPTION", message: problem ?? "Invalid push subscription" } }, 400);
    }
    const key = await pushPublicKey(c.env);
    if (!key) return c.json({ error: notConfigured }, 503);
    const device = await upsertPushSubscription(db, { ...member, body: parsed.data, keyId: key.keyId, nowMs: Date.now() });
    if (!device) {
      return c.json({ error: { code: "PUSH_DEVICE_IN_USE", message: "This browser already gets push for another person in this organization." } }, 409);
    }
    const ended = await db
      .prepare(`DELETE FROM studio_push_subscriptions WHERE id = ?1 AND user_id = ?2 AND ${SESSION_OVER("?3")}`)
      .bind(device.id, member.userId, member.sessionId)
      .run();
    if ((ended.meta.changes ?? 0) > 0) return c.json({ error: { code: "UNAUTHORIZED", message: "Your sign-in has ended. Sign in again." } }, 401);
    return c.json({ device }, 201);
  });

  router.get("/api/orgs/:orgId/push/subscriptions", async (c) => {
    const member = await memberOf(c);
    if ("response" in member) return member.response;
    return c.json({ devices: await listPushSubscriptions(c.env.STUDIO_DB, member.userId, member.orgId) }, 200);
  });

  router.delete("/api/orgs/:orgId/push/subscriptions", async (c) => {
    const member = await memberOf(c);
    if ("response" in member) return member.response;
    const db = c.env.STUDIO_DB;
    const wait = await pushRateLimited(db, c.env as unknown as Record<string, unknown>, PUSH_RATE_LIMITS.delete, member.userId);
    if (wait !== null) return tooMany(c, wait);
    const parsed = PushUnsubscribeBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: { code: "INVALID_PUSH_SUBSCRIPTION", message: parsed.error.issues.map((i) => i.message).join("; ") } }, 400);
    }
    const deleted = await deletePushSubscription(db, { ...member, endpoint: parsed.data.endpoint });
    return deleted ? c.json({ ok: true }, 200) : c.json({ error: { code: "PUSH_DEVICE_NOT_FOUND", message: "No such device" } }, 404);
  });

  router.delete("/api/orgs/:orgId/push/subscriptions/:id", async (c) => {
    const member = await memberOf(c);
    if ("response" in member) return member.response;
    const db = c.env.STUDIO_DB;
    const wait = await pushRateLimited(db, c.env as unknown as Record<string, unknown>, PUSH_RATE_LIMITS.delete, member.userId);
    if (wait !== null) return tooMany(c, wait);
    const deleted = await deletePushSubscription(db, { ...member, id: c.req.param("id") });
    return deleted ? c.json({ ok: true }, 200) : c.json({ error: { code: "PUSH_DEVICE_NOT_FOUND", message: "No such device" } }, 404);
  });

  return router;
}
