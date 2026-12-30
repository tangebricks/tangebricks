// Story 14.41: the OAuth clients of an organization: which apps have one, save or replace, delete. No answer holds a secret.
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import type { StudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { OAUTH_APP_NOT_CONFIGURED, getIntegrationOAuthConfig, studioOAuthCallbackUrl } from "../connection-oauth.ts";
import { deleteOAuthClient, listOAuthClients, oauthClientId, saveOAuthClient, signInApps } from "../oauth-clients.ts";
import { authorizeOrgTokenCustody } from "../org-token-custody.ts";

/** Printable text without spaces, as providers give both; a pasted line break or space around it is cut off. */
const pasted = (name: string, max: number) =>
  z
    .string()
    .trim()
    .min(1, `Enter the ${name}`)
    .max(max, `The ${name} is too long`)
    .regex(/^[\x21-\x7e]*$/, `The ${name} has a space or another character that can't be in one`);
const SaveClientBodySchema = z.strictObject({ clientId: pasted("client id", 512), clientSecret: pasted("client secret", 4096) });

type Ctx = Context<{ Bindings: StudioApiEnv }>;

const isAgent = (c: Ctx, caller: StudioCaller) =>
  caller.kind === "mcp_token" || caller.author.type === "agent" || Boolean(c.req.header("x-mcp-client-name")) || Boolean(c.req.header("x-mcp-client-id"));

export function createOAuthClientRoutes() {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  /** The person who may change the organization's clients, or the refusal, which is kept in the audit log. */
  const changer = async (c: Ctx, action: "oauth_client.save" | "oauth_client.delete") => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return { ok: false as const, response: c.json({ error: resolved.error }, 401) };
    const { caller } = resolved;
    const orgId = c.req.param("orgId") ?? "";
    const app = c.req.param("app") ?? "";
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);
    const authz = await authorizeOrgTokenCustody(db, caller, orgId, "read");
    let error: { code: string; message: string } | null = null;
    if (isAgent(c, caller)) error = { code: "FORBIDDEN_AGENT_SECRET_ACCESS", message: "Agents can't change an organization's OAuth clients." };
    else if (!authz.ok) ({ error } = authz);
    else if (authz.role !== "owner" && authz.role !== "admin") {
      error = { code: "FORBIDDEN_ROLE", message: "Only an owner or admin of the organization can change its OAuth clients." };
    }
    const audit = (status: "succeeded" | "forbidden", details: Record<string, unknown>) =>
      recordStudioAuditLog(db, {
        request: c.req.raw,
        orgId,
        actorType: caller.author.type,
        actorId: caller.author.id,
        action,
        status,
        targetRef: app.slice(0, 120),
        details: { app: app.slice(0, 120), ...details },
      });
    if (error) {
      await audit("forbidden", { code: error.code });
      return { ok: false as const, response: c.json({ error }, 403) };
    }
    return { ok: true as const, db, orgId, app, userId: caller.userId, audit };
  };

  router.get("/api/orgs/:orgId/oauth-clients", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);
    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "read");
    if (!authz.ok) return c.json({ error: authz.error }, authz.status);
    const canManage = authz.role === "owner" || authz.role === "admin";
    const saved = new Map((await listOAuthClients(db, orgId)).map((client) => [client.app, client]));
    const apps = signInApps().map((app) => {
      const client = saved.get(app);
      return {
        app,
        configured: client !== undefined,
        callbackUrl: studioOAuthCallbackUrl(c.req.raw, c.env, app),
        ...(client && canManage ? { clientId: client.clientId, updatedAt: client.updatedAt } : {}),
      };
    });
    return c.json({ orgId, canManage, apps }, 200);
  });

  router.put("/api/orgs/:orgId/oauth-clients/:app", async (c) => {
    const by = await changer(c, "oauth_client.save");
    if (!by.ok) return by.response;
    const { db, orgId, app } = by;
    if (!getIntegrationOAuthConfig(app)) return c.json(OAUTH_APP_NOT_CONFIGURED(app), 404);
    const parsed = SaveClientBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      // The messages name the fields only, never what was sent.
      return c.json({ error: { code: "VALIDATION_FAILED", message: parsed.error.issues.map((i) => i.message).join("; ") } }, 422);
    }
    const { clientId, clientSecret } = parsed.data;
    const before = await oauthClientId(db, orgId, app);
    const nowIso = new Date().toISOString();
    const saved = await saveOAuthClient(c.env, { orgId, app, clientId, clientSecret, userId: by.userId, nowIso });
    if (!saved) return c.json({ error: { code: "ORG_NOT_FOUND", message: "This organization no longer exists" } }, 404);
    await by.audit("succeeded", { clientId, ...(before === null ? {} : { replaced: before }) });
    return c.json({ app, configured: true, clientId, updatedAt: nowIso, callbackUrl: studioOAuthCallbackUrl(c.req.raw, c.env, app) }, 200);
  });

  router.delete("/api/orgs/:orgId/oauth-clients/:app", async (c) => {
    const by = await changer(c, "oauth_client.delete");
    if (!by.ok) return by.response;
    const clientId = await deleteOAuthClient(by.db, by.orgId, by.app);
    if (clientId === null) return c.json({ error: { code: "OAUTH_CLIENT_NOT_FOUND", message: "This organization has no OAuth client for that app" } }, 404);
    await by.audit("succeeded", { clientId });
    return c.json({ deleted: true, app: by.app }, 200);
  });

  return router;
}
