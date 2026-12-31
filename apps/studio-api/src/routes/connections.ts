// Issue #218: a project's connections and the requests for them, moved from index.ts.
import { fillKeyAddresses } from "../key-addresses.ts";
import { savedForOther } from "../step-connections.ts";
import { catalog } from "@tangebricks/assembler/catalog";
import { reservedNameRefusal } from "../reserved-secret-names.ts";
import { Hono } from "hono";
import { z } from "zod";
import { ofWorkflow, PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import {
  OAUTH_APP_NOT_CONFIGURED,
  beginConnectionSignIn,
  generateRandomBase64Url,
  getIntegrationOAuthConfig,
  signInNameRefusal,
  signInScopes,
  studioOAuthCallbackUrl,
} from "../connection-oauth.ts";
import { OAUTH_CLIENT_MISSING, oauthClientId, signInNote } from "../oauth-clients.ts";
import { resolveConnectionRequests } from "../connection-requests.ts";
import { livePaymentRefusal } from "../live-payment-check.ts";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { claimProject, projectRemoved } from "../project-claim.ts";
import { resolveConnectionWorkspace } from "../project-workspace.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import { resolveProjectDataStore } from "../project-data-store.ts";
import type { ProjectDataSchemas } from "../project-data-store.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import { SecretScopeSchema } from "../secret-scope.ts";
import { secretUsesOf } from "../secret-uses.ts";
import { auditOfWrite, changedMeanwhile, credentialsForConnection, readHeldSecret, signInRefusal, writeSecret, writeSecretRefs } from "../secret-writes.ts";
import type { BlueprintWriteAnswer, SecretWrite } from "../secret-writes.ts";
import { ensureConnectionsTable } from "@tangebricks/runtime";
import { openConnection } from "../root-keys.ts";

const UpsertConnectionBodySchema = z.object({
  ref: z.string().min(1).max(128),
  app: z.string().min(1).max(120),
  authType: z.enum(["oauth2", "apiKey", "bearer", "basic", "webhookSecret", "api-key", "webhook-secret"]).optional(),
  label: z.string().min(1).max(120).optional(),
  // Story 14.27: a field left out keeps what the connection already has.
  envScope: SecretScopeSchema.optional(),
  workspaceId: z.string().min(1).max(120).optional(),
  scopes: z.array(z.string()).optional(),
  value: z.string().min(1).max(8192).optional(),
  credentials: z.record(z.string(), z.unknown()).optional(),
  expiresAt: z.string().nullable().optional(),
  orgId: z.string().min(1).max(128).optional(),
  bindTarget: z
    .strictObject({
      targetKind: z.enum(["brick", "node", "connection"]),
      targetId: z.string().min(1).max(120),
      secretName: z.string().min(1).max(120),
      /** The step's workflow, when two workflows have a step of this id. */
      workflowId: z.string().min(1).max(64).optional(),
    })
    .optional(),
});

/** What re-authorizing takes: a new value under the rules of saving, or neither value nor credentials for a new sign-in. */
const ReauthorizeBodySchema = UpsertConnectionBodySchema.pick({ authType: true, credentials: true }).extend({
  app: z.string().max(120).optional(),
  value: z.string().max(8192).optional(),
});

const CreateConnectionRequestBodySchema = z.object({
  app: z.string().min(1).max(120),
  reason: z.string().min(1).max(500),
  scopes: z.array(z.string()).default([]),
  suggestedRef: z.string().min(1).max(128).optional(),
  orgId: z.string().min(1).max(128).optional(),
});

export interface ConnectionRoutesOptions {
  /** The app's catalog and its cache of assembled schemas: one per app, never module state. */
  readonly dataSchemas: ProjectDataSchemas;
}

/** A project's connections: the list, save, test, reauthorize and delete, and an agent's request for one. */
export function createConnectionRoutes({ dataSchemas }: ConnectionRoutesOptions) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/projects/:project/connections", async (c) => {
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

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "read", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const stub = getBlueprintStub(c.env, project);
    const stateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
    const current = (await stateRes.json()) as ProjectStatePayload;
    const usedByMap = secretUsesOf(current.state);

    const envDb = db;
    await ensureConnectionsTable(envDb);
    /** Why the key has to be saved again before its app's steps use it, or null (story 14.48). */
    const saveAgain = (row: { ref: string; app: string; saved_for: string | null } | undefined) => (row ? savedForOther(current.state, row, catalog) : null);
    const livePxRows = await envDb
      .prepare(
        `SELECT ref, app, auth_type, label, scopes_json, key_hint, status, expires_at, last_checked_at, updated_at, saved_for
         FROM px_connections
         WHERE project_id = ?
         ORDER BY ref ASC`,
      )
      .bind(project)
      .all<{
        ref: string;
        app: string;
        auth_type: string;
        label: string;
        scopes_json: string;
        key_hint: string;
        status: string;
        expires_at: string | null;
        last_checked_at: string | null;
        updated_at: string;
        saved_for: string | null;
      }>();
    await fillKeyAddresses(c.env, envDb, project, livePxRows.results ?? []);
    const livePxByRef = new Map<string, (typeof livePxRows.results)[number]>();
    for (const r of livePxRows.results ?? []) {
      livePxByRef.set(r.ref, r);
    }

    const metaRows = await db
      .prepare(
        `SELECT id, org_id, project_id, ref, app, auth_type, label, env_scope, scopes_json, status, expires_at, last_checked_at, key_hint, created_by, updated_at, authorized_at
         FROM studio_connections_metadata
         WHERE project_id = ?
         ORDER BY ref ASC`,
      )
      .bind(project)
      .all<{
        id: string;
        org_id: string;
        project_id: string;
        ref: string;
        app: string;
        auth_type: string;
        label: string;
        env_scope: string;
        scopes_json: string;
        status: string;
        expires_at: string | null;
        last_checked_at: string | null;
        key_hint: string;
        created_by: string;
        updated_at: string;
        authorized_at: string | null;
      }>();

    const seenRefs = new Set<string>();
    const connections: Array<Record<string, unknown>> = [];

    for (const meta of metaRows.results ?? []) {
      seenRefs.add(meta.ref);
      const livePx = livePxByRef.get(meta.ref);
      let scopes: string[] = [];
      try {
        const parsed = JSON.parse(livePx?.scopes_json ?? meta.scopes_json);
        if (Array.isArray(parsed)) scopes = parsed.map(String);
      } catch {
        scopes = [];
      }
      connections.push({
        id: meta.id,
        ref: meta.ref,
        app: meta.app,
        authType: meta.auth_type,
        label: meta.label,
        envScope: meta.env_scope,
        scopes,
        status: (livePx?.status ?? meta.status) as "connected" | "expired" | "revoked" | "error",
        expiresAt: livePx?.expires_at ?? meta.expires_at ?? null,
        lastCheckedAt: livePx?.last_checked_at ?? meta.last_checked_at ?? null,
        keyHint: livePx?.key_hint ?? meta.key_hint,
        usedBy: usedByMap.get(meta.ref) ?? [],
        createdBy: meta.created_by,
        updatedAt: livePx?.updated_at ?? meta.updated_at,
        // When a provider sign-in last completed (set only by the OAuth callback); null for a typed value.
        authorizedAt: meta.authorized_at ?? null,
        saveAgain: saveAgain(livePx),
      });
    }

    for (const [ref, livePx] of livePxByRef.entries()) {
      if (seenRefs.has(ref) || !livePx) continue;
      seenRefs.add(ref);
      let scopes: string[] = [];
      try {
        const parsed = JSON.parse(livePx.scopes_json);
        if (Array.isArray(parsed)) scopes = parsed.map(String);
      } catch {
        scopes = [];
      }
      connections.push({
        id: `conn_${project}_${ref}`,
        ref,
        app: livePx.app,
        authType: livePx.auth_type,
        label: livePx.label || ref,
        envScope: "preview",
        scopes,
        status: livePx.status as "connected" | "expired" | "revoked" | "error",
        expiresAt: livePx.expires_at ?? null,
        lastCheckedAt: livePx.last_checked_at ?? null,
        keyHint: livePx.key_hint,
        usedBy: usedByMap.get(ref) ?? [],
        createdBy: "system",
        updatedAt: livePx.updated_at,
        saveAgain: saveAgain(livePx),
      });
    }

    const reqRows = await db
      .prepare(
        `SELECT request_id, app, reason, scopes_json, suggested_ref, connect_url, status, requested_by, created_at
         FROM studio_connection_requests
         WHERE project_id = ? AND status = 'pending_user_consent'
         ORDER BY created_at DESC`,
      )
      .bind(project)
      .all<{
        request_id: string;
        app: string;
        reason: string;
        scopes_json: string;
        suggested_ref: string;
        connect_url: string;
        status: string;
        requested_by: string;
        created_at: string;
      }>();
    const connectionRequests = (reqRows.results ?? []).map((r) => {
      let scopes: string[] = [];
      try {
        const parsed = JSON.parse(r.scopes_json);
        if (Array.isArray(parsed)) scopes = parsed.map(String);
      } catch {
        scopes = [];
      }
      return {
        requestId: r.request_id,
        app: r.app,
        reason: r.reason,
        scopes,
        suggestedRef: r.suggested_ref,
        connectUrl: r.connect_url,
        status: r.status === "pending_user_consent" ? "pending" : r.status,
        rawStatus: r.status,
        requestedBy: r.requested_by,
        createdAt: r.created_at,
      };
    });

    return c.json({ project, connections, connectionRequests }, 200);
  });

  router.post("/api/projects/:project/connections", async (c) => {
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

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const isAgentCaller =
      resolved.caller.kind === "mcp_token" ||
      resolved.caller.author.type === "agent" ||
      Boolean(c.req.header("x-mcp-client-name")) ||
      Boolean(c.req.header("x-mcp-client-id"));
    if (isAgentCaller) {
      return c.json(
        {
          error: {
            code: "FORBIDDEN_AGENT_SECRET_ACCESS",
            message: "MCP agent tokens are forbidden from writing or rotating connection credentials. Use request_connection instead.",
          },
        },
        403,
      );
    }

    let rawJson: unknown;
    try {
      rawJson = await c.req.json();
    } catch {
      return c.json(
        {
          error: {
            code: "INVALID_JSON",
            message: "Request body must be valid JSON",
          },
        },
        400,
      );
    }

    const authz = await authorizeProjectAccess(
      db,
      resolved.caller,
      project,
      "create",
      (rawJson && typeof rawJson === "object" && typeof (rawJson as { orgId?: unknown }).orgId === "string"
        ? (rawJson as { orgId: string }).orgId
        : undefined) ?? c.req.header("x-org-id"),
    );
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const parsedBody = UpsertConnectionBodySchema.safeParse(rawJson);
    if (!parsedBody.success) {
      return c.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            message: parsedBody.error.issues.map((i) => i.message).join("; "),
            issues: parsedBody.error.issues,
          },
        },
        422,
      );
    }

    const data = parsedBody.data;
    const reserved = reservedNameRefusal([data.bindTarget?.secretName]);
    if (reserved) return c.json({ error: reserved.error }, reserved.status);
    // Story 1.17: the stored workspace is trimmed and must be `default` or one of the project's own preview workspaces.
    const connectionWorkspace = await resolveConnectionWorkspace({
      studioDb: db,
      projectDataDbs: [(await resolveProjectDataStore(c.env, db, project, authz.orgId, "preview", dataSchemas))?.d1 ?? null],
      project,
      requested: data.workspaceId,
    });
    if (!connectionWorkspace.ok) return connectionWorkspace.response;
    await ensureConnectionsTable(db);
    const held = await readHeldSecret(db, project, data.ref);
    const authType = data.authType ?? held.kept?.authType ?? "apiKey";
    const envScope = data.envScope ?? held.kept?.envScope ?? "preview";
    const next = await credentialsForConnection(held, { ref: data.ref, authType, value: data.value, credentials: data.credentials }, c.env);
    if (!next.ok) return c.json({ error: next.error }, next.status);
    const credentialsPayload = next.credentials;

    const nowIso = new Date().toISOString();
    const write: SecretWrite = {
      ref: data.ref,
      app: data.app,
      authType,
      label: data.label ?? held.kept?.label ?? `${data.app} (${authType})`,
      envScope,
      workspaceId: data.workspaceId === undefined ? (held.kept?.workspaceId ?? "default") : connectionWorkspace.workspaceId,
      scopes: data.scopes ?? held.kept?.scopes ?? [],
      credentials: credentialsPayload,
      expiresAt: data.expiresAt ?? null,
      vault: next.vault,
    };
    const live = await livePaymentRefusal(db, project, write, data.value);
    if (live) return c.json(live, 403);
    const unclaimed = authz.exists ? null : await claimProject(db, project, authz.orgId, { env: c.env, person: resolved.caller.userId });
    if (unclaimed) return c.json({ error: unclaimed.error }, unclaimed.status);
    const saved = await writeSecret({ env: c.env, project, orgId: authz.orgId, userId: resolved.caller.userId, held, write, nowIso });
    if (!saved.ok) return c.json(changedMeanwhile(data.ref), 409);

    await resolveConnectionRequests(db, project, [data.app], nowIso);

    await recordStudioAuditLog(db, {
      request: c.req.raw,
      orgId: authz.orgId,
      projectId: project,
      actorType: "human",
      actorId: resolved.caller.userId,
      action: "connection.upsert",
      status: "succeeded",
      details: {
        ref: data.ref,
        app: data.app,
        keyHint: saved.keyHint,
        ...auditOfWrite(held, write),
      },
    });

    const connection = {
      id: `conn_${project}_${data.ref}`,
      ref: data.ref,
      project,
      app: data.app,
      authType,
      label: write.label,
      envScope,
      scopes: write.scopes,
      status: "connected",
      expiresAt: write.expiresAt,
      lastCheckedAt: nowIso,
      keyHint: saved.keyHint,
      updatedAt: nowIso,
    };
    let bound: BlueprintWriteAnswer = {};
    if (data.bindTarget) {
      const target = data.bindTarget;
      const bind = await writeSecretRefs({
        env: c.env,
        request: c.req.raw,
        project,
        orgId: authz.orgId,
        role: authz.role,
        caller: resolved.caller,
        action: "secret.bind",
        ref: data.ref,
        summary: `Bind connection ${data.ref} to ${target.targetKind} ${target.targetId}`,
        ops: [
          {
            opId: `bind-conn-${data.ref}-${target.targetId}-${Date.now()}`,
            type: "bind_secret_ref",
            targetKind: target.targetKind === "node" ? "connection" : target.targetKind,
            targetId: target.targetId,
            secretName: target.secretName,
            ...ofWorkflow(target),
            ref: data.ref,
          },
        ],
        refusal: { code: "SECRET_SAVED_NOT_BOUND", message: `"${data.ref}" is saved, but ${target.targetId} does not use it yet: it could not be bound.` },
      });
      if (!bind.ok) return c.json({ error: bind.error, connection }, bind.status);
      bound = bind.answer;
    }

    return c.json({ connection, ...bound }, 200);
  });

  router.post("/api/projects/:project/connections/:ref/test", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    const ref = c.req.param("ref");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const isAgentCaller =
      resolved.caller.kind === "mcp_token" ||
      resolved.caller.author.type === "agent" ||
      Boolean(c.req.header("x-mcp-client-name")) ||
      Boolean(c.req.header("x-mcp-client-id"));
    if (isAgentCaller) {
      return c.json(
        {
          error: {
            code: "FORBIDDEN_AGENT_SECRET_ACCESS",
            message: "MCP agent tokens are forbidden from testing connection credentials.",
          },
        },
        403,
      );
    }

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "mutate", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const envDb = db;
    await ensureConnectionsTable(envDb);
    const pxRow = await envDb
      .prepare("SELECT ref, app, auth_type, ciphertext_b64, iv_b64, status, expires_at FROM px_connections WHERE ref = ? AND project_id = ? LIMIT 1")
      .bind(ref, project)
      .first<{
        ref: string;
        app: string;
        auth_type: string;
        ciphertext_b64: string;
        iv_b64: string;
        status: string;
        expires_at: string | null;
      }>();

    if (!pxRow) {
      return c.json(
        {
          error: {
            code: "CONNECTION_NOT_FOUND",
            message: `Connection "${ref}" not found`,
          },
        },
        404,
      );
    }

    const nowIso = new Date().toISOString();
    let status: "connected" | "expired" | "revoked" | "error" = pxRow.status === "revoked" ? "revoked" : "connected";

    try {
      await openConnection(c.env, pxRow);
      if (pxRow.expires_at) {
        const expMs = Date.parse(pxRow.expires_at);
        if (Number.isFinite(expMs) && expMs <= Date.now()) {
          status = "expired";
        }
      }
    } catch {
      status = "error";
    }

    // The status is that of the credential just read; one saved meanwhile keeps its own.
    const [checked] = await db.batch([
      db
        .prepare("UPDATE px_connections SET status = ?, last_checked_at = ?, updated_at = ? WHERE ref = ? AND project_id = ? AND iv_b64 = ?")
        .bind(status, nowIso, nowIso, ref, project, pxRow.iv_b64),
      db
        .prepare(
          `UPDATE studio_connections_metadata SET status = ?, last_checked_at = ?, updated_at = ? WHERE project_id = ? AND ref = ?
           AND EXISTS (SELECT 1 FROM px_connections WHERE project_id = ? AND ref = ? AND iv_b64 = ?)`,
        )
        .bind(status, nowIso, nowIso, project, ref, project, ref, pxRow.iv_b64),
    ]);
    if (checked?.meta?.changes === 0) return c.json(changedMeanwhile(ref), 409);

    return c.json(
      {
        ok: status === "connected",
        ref,
        status,
        lastCheckedAt: nowIso,
      },
      200,
    );
  });

  router.post("/api/projects/:project/connections/:ref/reauthorize", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    const ref = c.req.param("ref");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const isAgentCaller =
      resolved.caller.kind === "mcp_token" ||
      resolved.caller.author.type === "agent" ||
      Boolean(c.req.header("x-mcp-client-name")) ||
      Boolean(c.req.header("x-mcp-client-id"));
    if (isAgentCaller) {
      return c.json(
        {
          error: {
            code: "FORBIDDEN_AGENT_SECRET_ACCESS",
            message: "MCP agent tokens are forbidden from re-authorizing connections.",
          },
        },
        403,
      );
    }

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "mutate", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    let rawBody: Record<string, unknown> = {};
    try {
      const parsed = await c.req.json();
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        rawBody = parsed as Record<string, unknown>;
      }
    } catch {
      rawBody = {};
    }

    const parsedBody = ReauthorizeBodySchema.safeParse({
      ...rawBody,
      ...(typeof rawBody.authType === "string" ? { authType: rawBody.authType.trim() || undefined } : {}),
    });
    if (!parsedBody.success) {
      return c.json(
        { error: { code: "VALIDATION_FAILED", message: parsedBody.error.issues.map((i) => i.message).join("; "), issues: parsedBody.error.issues } },
        422,
      );
    }
    const body = parsedBody.data;

    const envDb = db;
    await ensureConnectionsTable(envDb);
    const existing = await envDb
      .prepare("SELECT app, auth_type FROM px_connections WHERE ref = ? AND project_id = ? LIMIT 1")
      .bind(ref, project)
      .first<{ app: string; auth_type: string }>();

    const appSlug = body.app?.trim() || (existing?.app ?? "custom");
    const authType = body.authType ?? existing?.auth_type ?? "oauth2";

    const nowIso = new Date().toISOString();

    if (body.value !== undefined || body.credentials !== undefined) {
      // New credentials replace this project's own connection; a ref this project does not hold is not found here.
      if (!existing) {
        return c.json({ error: { code: "CONNECTION_NOT_FOUND", message: `Connection "${ref}" not found` } }, 404);
      }
      const valStr = body.value ?? "";
      const held = await readHeldSecret(db, project, ref);
      const next = await credentialsForConnection(
        held,
        {
          ref,
          authType,
          value: valStr,
          credentials:
            body.credentials ??
            (authType === "oauth2" && existing.auth_type !== "oauth2" && valStr
              ? { accessToken: valStr, tokenType: "Bearer", expiresAt: new Date(Date.now() + 3600_000).toISOString() }
              : undefined),
        },
        c.env,
      );
      if (!next.ok) return c.json({ error: next.error }, next.status);
      const creds = next.credentials;
      const expiresAt = typeof creds.expiresAt === "string" ? creds.expiresAt : authType === "oauth2" ? new Date(Date.now() + 3600_000).toISOString() : null;
      const { label, envScope, workspaceId, scopes } = held.kept!;
      const write: SecretWrite = { ref, app: appSlug, authType, label, envScope, workspaceId, scopes, credentials: creds, expiresAt, vault: next.vault };
      const live = await livePaymentRefusal(db, project, write, valStr);
      if (live) return c.json(live, 403);
      const saved = await writeSecret({ env: c.env, project, orgId: authz.orgId, userId: resolved.caller.userId, held, write, nowIso });
      if (!saved.ok) return c.json(changedMeanwhile(ref), 409);
      await recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: "human",
        actorId: resolved.caller.userId,
        action: "connection.reauthorize",
        status: "succeeded",
        targetRef: ref,
        details: {
          ref,
          app: appSlug,
          keyHint: saved.keyHint,
          ...auditOfWrite(held, write),
        },
        request: c.req.raw,
      });
      return c.json(
        {
          ok: true,
          ref,
          app: appSlug,
          status: "connected",
          expiresAt,
          lastCheckedAt: nowIso,
          keyHint: saved.keyHint,
        },
        200,
      );
    }

    // Story 14.27: the connection's own workspace, environment and scopes are what the callback saves.
    const held = await readHeldSecret(db, project, ref);
    const refusal = signInRefusal(held, ref);
    if (refusal) return c.json({ error: refusal.error }, refusal.status);
    const unnamed = signInNameRefusal(held, ref);
    if (unnamed) return c.json(unnamed, 422);
    const signInApp = appSlug.trim().toLowerCase();
    const oauthCfg = getIntegrationOAuthConfig(signInApp);
    if (!oauthCfg) return c.json(OAUTH_APP_NOT_CONFIGURED(appSlug), 400);
    const redirectUri = studioOAuthCallbackUrl(c.req.raw, c.env, signInApp);
    const clientId = await oauthClientId(db, authz.orgId, signInApp);
    if (!clientId) return c.json(OAUTH_CLIENT_MISSING(signInApp, redirectUri), 409);
    const scopes = signInScopes(held, oauthCfg.defaultScopes);
    const { state, codeChallenge, authorizeUrl } = await beginConnectionSignIn(db, oauthCfg.authorizationUrl, held, {
      orgId: authz.orgId,
      project,
      app: signInApp,
      ref,
      label: held.kept?.label ?? `${signInApp} OAuth2`,
      envScope: held.kept?.envScope ?? "preview",
      workspaceId: held.kept?.workspaceId ?? "default",
      scopes,
      redirectUri,
      clientId,
      userId: resolved.caller.userId,
    });

    // Begun, not done: the callback records the sign-in itself. The state is not logged.
    await recordStudioAuditLog(db, {
      orgId: authz.orgId,
      projectId: project,
      actorType: "human",
      actorId: resolved.caller.userId,
      action: "connection.reauthorize",
      status: "started",
      targetRef: ref,
      details: { ref, app: signInApp, authType: "oauth2", scopes },
      request: c.req.raw,
    });

    return c.json(
      {
        ok: true,
        ref,
        app: signInApp,
        state,
        codeChallenge,
        codeChallengeMethod: "S256",
        authorizationUrl: authorizeUrl,
        scopes,
        status: existing ? "connected" : "pending",
        // As on start: the re-authorization is done once the connection's authorizedAt is later than this.
        serverTime: new Date().toISOString(),
      },
      200,
    );
  });

  router.delete("/api/projects/:project/connections/:ref", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    const ref = c.req.param("ref");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const isAgentCaller =
      resolved.caller.kind === "mcp_token" ||
      resolved.caller.author.type === "agent" ||
      Boolean(c.req.header("x-mcp-client-name")) ||
      Boolean(c.req.header("x-mcp-client-id"));
    if (isAgentCaller) {
      return c.json(
        {
          error: {
            code: "FORBIDDEN_AGENT_SECRET_ACCESS",
            message: "MCP agent tokens are forbidden from deleting connections.",
          },
        },
        403,
      );
    }

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "mutate", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      return c.json({ error: authz.error }, authz.status);
    }

    const envDb = db;
    await ensureConnectionsTable(envDb);
    // Story 16: only this project's own connection can be deleted; a ref that is not this project's is 404.
    const ownLive = await envDb.prepare("SELECT ref FROM px_connections WHERE ref = ? AND project_id = ? LIMIT 1").bind(ref, project).first<{ ref: string }>();
    const ownMeta = await db
      .prepare("SELECT ref FROM studio_connections_metadata WHERE project_id = ? AND ref = ? LIMIT 1")
      .bind(project, ref)
      .first<{ ref: string }>();
    if (!ownLive && !ownMeta) {
      return c.json({ error: { code: "CONNECTION_NOT_FOUND", message: `Connection "${ref}" not found` } }, 404);
    }
    await envDb.prepare("DELETE FROM px_connections WHERE ref = ? AND project_id = ?").bind(ref, project).run();
    await db.prepare("DELETE FROM studio_connections_metadata WHERE project_id = ? AND ref = ?").bind(project, ref).run();
    await db.prepare("DELETE FROM studio_secret_vault WHERE project_id = ? AND ref = ?").bind(project, ref).run();

    await recordStudioAuditLog(db, {
      request: c.req.raw,
      orgId: authz.orgId,
      projectId: project,
      actorType: "human",
      actorId: resolved.caller.userId,
      action: "connection.delete",
      status: "succeeded",
      details: { ref },
    });

    return c.json({ deleted: true, ref }, 200);
  });

  router.post("/api/projects/:project/connections/requests", async (c) => {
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

    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    let rawJson: unknown;
    try {
      rawJson = await c.req.json();
    } catch {
      return c.json(
        {
          error: {
            code: "INVALID_JSON",
            message: "Request body must be valid JSON",
          },
        },
        400,
      );
    }

    const authz = await authorizeProjectAccess(
      db,
      resolved.caller,
      project,
      "create",
      (rawJson && typeof rawJson === "object" && typeof (rawJson as { orgId?: unknown }).orgId === "string"
        ? (rawJson as { orgId: string }).orgId
        : undefined) ?? c.req.header("x-org-id"),
      "connect",
    );
    if (!authz.ok) {
      await recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "connection.request",
        status: "forbidden",
        details: { code: authz.error.code, role: authz.role },
        request: c.req.raw,
      });
      return c.json({ error: authz.error }, authz.status);
    }

    const parsedBody = CreateConnectionRequestBodySchema.safeParse(rawJson);
    if (!parsedBody.success) {
      return c.json(
        {
          error: {
            code: "VALIDATION_FAILED",
            message: parsedBody.error.issues.map((i) => i.message).join("; "),
          },
        },
        422,
      );
    }

    const appSlug = parsedBody.data.app.trim().toLowerCase();
    const suggestedRef = parsedBody.data.suggestedRef ?? `sec_${appSlug.replace(/[^a-z0-9_]/g, "_")}_conn`;
    const requestId = `connreq_${project}_${appSlug}_${Date.now()}_${generateRandomBase64Url(6)}`;
    const connectUrl = `https://studio.tangebricks.local/projects/${encodeURIComponent(project)}/connections/new?app=${encodeURIComponent(appSlug)}&ref=${encodeURIComponent(suggestedRef)}`;
    const nowIso = new Date().toISOString();
    const unclaimed = authz.exists ? null : await claimProject(db, project, authz.orgId, { env: c.env, person: resolved.caller.userId });
    if (unclaimed) return c.json({ error: unclaimed.error }, unclaimed.status);

    const requested = await db
      .prepare(
        `INSERT INTO studio_connection_requests (
           request_id, org_id, project_id, app, reason, scopes_json, suggested_ref,
           connect_url, status, requested_by, created_at
         ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'pending_user_consent', ?, ?
           WHERE EXISTS (SELECT 1 FROM projects WHERE project_id = ? AND org_id = ?)`,
      )
      .bind(
        requestId,
        authz.orgId,
        project,
        appSlug,
        parsedBody.data.reason,
        JSON.stringify(parsedBody.data.scopes),
        suggestedRef,
        connectUrl,
        resolved.caller.author.id,
        nowIso,
        project,
        authz.orgId,
      )
      .run();
    if (requested.meta?.changes === 0) return c.json({ error: projectRemoved(project).error }, 404);

    await recordStudioAuditLog(db, {
      orgId: authz.orgId,
      projectId: project,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "connection.request",
      status: "succeeded",
      targetRef: suggestedRef,
      details: {
        requestId,
        app: appSlug,
        suggestedRef,
        scopes: parsedBody.data.scopes,
      },
      request: c.req.raw,
    });

    const signIn = await signInNote(db, authz.orgId, appSlug);
    return c.json(
      {
        requestId,
        project,
        app: appSlug,
        reason: parsedBody.data.reason,
        scopes: parsedBody.data.scopes,
        suggestedRef,
        connectUrl,
        status: "pending_user_consent",
        createdAt: nowIso,
        ...(signIn ? { signIn } : {}),
      },
      200,
    );
  });

  return router;
}
