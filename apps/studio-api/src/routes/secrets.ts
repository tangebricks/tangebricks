// Issue #218: a project's sealed secrets, moved from index.ts: the list (never a value), sealing or rotating one, and
// deleting one. Only a person writes or deletes a secret; an agent's token is refused.
import { Hono } from "hono";
import { z } from "zod";
import { isValidSecretRefHandle, PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import { ensureConnectionsTable } from "@tangebricks/runtime";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { resolveConnectionRequests } from "../connection-requests.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import { SecretScopeSchema } from "../secret-scope.ts";
import {
  auditOfWrite,
  auditOrgOf,
  changedMeanwhile,
  credentialsForNewValue,
  isWebhookAuthType,
  readHeldSecret,
  writeSecret,
  writeSecretRefs,
} from "../secret-writes.ts";
import type { BlueprintWriteAnswer, SecretWrite } from "../secret-writes.ts";
import { isLivePaymentCredential } from "../../../../packages/deploy/src/target.ts";

// A field left out keeps what the ref already has; a new ref gets the usual one (an API key for app "custom", every environment).
const UpsertSecretBodySchema = z.strictObject({
  ref: z.string().min(1).max(128),
  kind: z.enum(["api_key", "webhook_secret", "brick_secret"]).optional(),
  label: z.string().min(1).max(120),
  appOrBrick: z.string().min(1).max(120).optional(),
  envScope: SecretScopeSchema.optional(),
  value: z.string().min(1).max(8192),
  orgId: z.string().min(1).max(128).optional(),
  /**
   * Seal a new handle only: refuse with 409 SECRET_HANDLE_IN_USE when the handle exists, rather than overwrite it. A
   * create-only seal also leaves the app's pending connection requests open; the commit that binds it resolves them.
   */
  createOnly: z.boolean().optional(),
  bindTarget: z
    .strictObject({
      targetKind: z.enum(["brick", "node", "connection"]),
      targetId: z.string().min(1).max(120),
      secretName: z.string().min(1).max(120),
    })
    .optional(),
});

export function createSecretRoutes() {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.get("/api/projects/:project/secrets", async (c) => {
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

    const stub = getBlueprintStub(c.env, project);
    const stateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
    const current = (await stateRes.json()) as ProjectStatePayload;
    const secretRefs = current.state?.secretRefs ?? [];

    const usedByMap = new Map<
      string,
      Array<{
        targetKind: "brick" | "node" | "connection";
        targetId: string;
        secretName: string;
      }>
    >();
    for (const sr of secretRefs) {
      const list = usedByMap.get(sr.ref) ?? [];
      list.push({
        targetKind: sr.targetKind === "connection" ? "node" : sr.targetKind,
        targetId: sr.targetId,
        secretName: sr.secretName,
      });
      usedByMap.set(sr.ref, list);
    }

    for (const wf of current.state?.workflows ?? []) {
      for (const node of wf.nodes ?? []) {
        const dataRec = (node.data as Record<string, unknown> | undefined) ?? {};
        const nodeConnRef =
          typeof dataRec.connectionRef === "string" && dataRec.connectionRef.trim()
            ? dataRec.connectionRef.trim()
            : typeof dataRec.connection === "string" && dataRec.connection.trim()
              ? dataRec.connection.trim()
              : null;
        if (nodeConnRef) {
          const list = usedByMap.get(nodeConnRef) ?? [];
          if (!list.some((item) => item.targetId === node.id)) {
            list.push({
              targetKind: "node",
              targetId: node.id,
              secretName: "connection",
            });
            usedByMap.set(nodeConnRef, list);
          }
        }
      }
    }

    const envDb = db;
    await ensureConnectionsTable(envDb);

    const livePxRows = await envDb
      .prepare(
        `SELECT ref, app, auth_type, label, scopes_json, key_hint, status, expires_at, last_checked_at, updated_at
         FROM px_connections
         WHERE project_id = ?`,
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
      }>();
    const livePxByRef = new Map<
      string,
      {
        app: string;
        auth_type: string;
        label: string;
        scopes_json: string;
        key_hint: string;
        status: string;
        expires_at: string | null;
        last_checked_at: string | null;
        updated_at: string;
      }
    >();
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

    const vaultRows = await db
      .prepare(
        `SELECT id, org_id, project_id, ref, kind, label, app_or_brick, env_scope, key_hint, status, created_by, updated_at
         FROM studio_secret_vault
         WHERE project_id = ?
         ORDER BY ref ASC`,
      )
      .bind(project)
      .all<{
        id: string;
        org_id: string;
        project_id: string;
        ref: string;
        kind: "api_key" | "webhook_secret" | "brick_secret";
        label: string;
        app_or_brick: string;
        env_scope: string;
        key_hint: string;
        status: string;
        created_by: string;
        updated_at: string;
      }>();

    const rows = vaultRows.results ?? [];
    const seenRefs = new Set<string>();
    const secrets: Array<Record<string, unknown>> = rows.map((row) => {
      seenRefs.add(row.ref);
      const livePx = livePxByRef.get(row.ref);
      const effectiveStatus = livePx?.status === "expired" || livePx?.status === "revoked" || livePx?.status === "error" ? livePx.status : row.status;
      return {
        id: row.id,
        ref: row.ref,
        kind: row.kind,
        authType: livePx?.auth_type ?? (row.kind === "webhook_secret" ? "webhook-secret" : "api-key"),
        label: row.label,
        appOrBrick: row.app_or_brick,
        envScope: row.env_scope,
        keyHint: row.key_hint,
        status: effectiveStatus as "valid" | "connected" | "expired" | "revoked" | "error" | "missing",
        expiresAt: livePx?.expires_at ?? null,
        lastCheckedAt: livePx?.last_checked_at ?? null,
        usedBy: usedByMap.get(row.ref) ?? [],
        createdBy: row.created_by,
        updatedAt: livePx?.updated_at ?? row.updated_at,
      };
    });

    for (const meta of metaRows.results ?? []) {
      if (seenRefs.has(meta.ref)) continue;
      seenRefs.add(meta.ref);
      const livePx = livePxByRef.get(meta.ref);
      let scopes: string[] = [];
      try {
        const parsed = JSON.parse(livePx?.scopes_json ?? meta.scopes_json);
        if (Array.isArray(parsed)) scopes = parsed.map(String);
      } catch {
        scopes = [];
      }
      const rawStatus = livePx?.status ?? meta.status;
      secrets.push({
        id: meta.id,
        ref: meta.ref,
        kind: meta.auth_type === "webhook-secret" || meta.auth_type === "webhookSecret" ? "webhook_secret" : "api_key",
        authType: meta.auth_type,
        scopes,
        label: meta.label,
        appOrBrick: meta.app,
        envScope: meta.env_scope,
        keyHint: livePx?.key_hint ?? meta.key_hint,
        status: (rawStatus === "connected" ? "valid" : rawStatus) as "valid" | "connected" | "expired" | "revoked" | "error" | "missing",
        connectionStatus: rawStatus,
        expiresAt: livePx?.expires_at ?? meta.expires_at ?? null,
        lastCheckedAt: livePx?.last_checked_at ?? meta.last_checked_at ?? null,
        usedBy: usedByMap.get(meta.ref) ?? [],
        createdBy: meta.created_by,
        updatedAt: livePx?.updated_at ?? meta.updated_at,
        authorizedAt: meta.authorized_at ?? null,
      });
    }

    for (const [ref, usedBy] of usedByMap.entries()) {
      if (!seenRefs.has(ref)) {
        const firstTarget = usedBy[0];
        secrets.push({
          id: `missing:${project}:${ref}`,
          ref,
          kind: firstTarget?.targetKind === "brick" ? "brick_secret" : "api_key",
          label: firstTarget?.secretName ?? ref,
          appOrBrick: firstTarget?.targetId ?? "unbound",
          envScope: "all",
          keyHint: "••••(missing)",
          status: "missing",
          usedBy,
          createdBy: "blueprint",
          updatedAt: new Date(0).toISOString(),
        });
      }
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

    return c.json({ project, secrets, connectionRequests }, 200);
  });

  router.post("/api/projects/:project/secrets", async (c) => {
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

    // AD-S12: MCP agent callers are strictly forbidden from writing or rotating secret values
    const isAgentCaller =
      resolved.caller.kind === "mcp_token" ||
      resolved.caller.author.type === "agent" ||
      Boolean(c.req.header("x-mcp-client-name")) ||
      Boolean(c.req.header("x-mcp-client-id"));

    if (isAgentCaller) {
      await recordStudioAuditLog(db, {
        // Story 16: the project's own org when the caller is a member of it, never a client-named one.
        orgId: await auditOrgOf(db, resolved.caller, project),
        projectId: project,
        actorType: "agent",
        actorId: resolved.caller.author.id,
        action: "secret.upsert",
        status: "forbidden",
        details: {
          code: "FORBIDDEN_AGENT_SECRET_ACCESS",
          message: "MCP agents are forbidden from reading or writing secret values",
        },
      });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_AGENT_SECRET_ACCESS",
            message: "MCP agent tokens are forbidden from writing or rotating secret values. Use the human Studio Connections Center.",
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
      "mutate",
      (rawJson && typeof rawJson === "object" && typeof (rawJson as { orgId?: unknown }).orgId === "string"
        ? (rawJson as { orgId: string }).orgId
        : undefined) ?? c.req.header("x-org-id"),
    );
    if (!authz.ok) {
      await recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "secret.upsert",
        status: "forbidden",
        details: { code: authz.error.code, role: authz.role },
      });
      return c.json({ error: authz.error }, authz.status);
    }

    const parsedBody = UpsertSecretBodySchema.safeParse(rawJson);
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

    const refCheck = isValidSecretRefHandle(parsedBody.data.ref);
    if (!refCheck.ok) {
      return c.json(
        {
          error: {
            code: "INVALID_SECRET_REF",
            message: refCheck.reason ?? `Secret ref "${parsedBody.data.ref}" must start with sec_ and match ^sec_[a-z0-9_]{3,60}$`,
          },
        },
        422,
      );
    }

    const data = parsedBody.data;
    await ensureConnectionsTable(db);
    const held = await readHeldSecret(db, project, data.ref);
    const { kept } = held;
    const kind = data.kind ?? held.vault?.kind ?? (isWebhookAuthType(kept?.authType ?? "") ? "webhook_secret" : "api_key");
    const appOrBrick = data.appOrBrick ?? kept?.app ?? "custom";
    const envScope = data.envScope ?? kept?.envScope ?? "all";
    // The kind says webhook or key; a connection already of that sort keeps its own auth type (bearer, say).
    const isWebhook = kind === "webhook_secret";
    const authType = kept?.authType && isWebhookAuthType(kept.authType) === isWebhook ? kept.authType : isWebhook ? "webhook-secret" : "api-key";

    const activeSandboxForSecret = await db
      .prepare("SELECT sandbox_id FROM studio_sandboxes WHERE project_id = ? AND status = 'active' LIMIT 1")
      .bind(project)
      .first<{ sandbox_id: string }>();

    if (activeSandboxForSecret || envScope === "sandbox") {
      const livePaymentCheck = isLivePaymentCredential(`${data.ref}:${data.label}:${appOrBrick}`, data.value);
      if (livePaymentCheck.blocked) {
        return c.json(
          {
            error: {
              code: "SANDBOX_LIVE_PAYMENTS_BLOCKED",
              message: livePaymentCheck.reason ?? "Live payment credentials (sk_live_*, Cashfree production keys) are blocked in hosted sandboxes.",
            },
          },
          403,
        );
      }
    }

    const nowIso = new Date().toISOString();
    const createOnly = data.createOnly === true;
    const handleInUse = () =>
      c.json({ error: { code: "SECRET_HANDLE_IN_USE", message: `Secret ref "${data.ref}" is already in use; seal the new value under another ref.` } }, 409);
    // A create-only seal refuses a handle in use, a connection's included (a Connections key has no vault row).
    if (createOnly && kept) return handleInUse();

    const next = await credentialsForNewValue(held, data.ref, data.value, authType, c.env.PX_CONN_KEY ?? c.env.PX_VAULT_KEY ?? c.env.BETTER_AUTH_SECRET);
    if (!next.ok) {
      await recordStudioAuditLog(db, {
        orgId: authz.orgId,
        projectId: project,
        actorType: "human",
        actorId: resolved.caller.userId,
        action: "secret.upsert",
        status: "validation_failed",
        details: { ref: data.ref, code: next.error.code },
      });
      return c.json({ error: next.error }, next.status);
    }
    const write: SecretWrite = {
      ref: data.ref,
      app: appOrBrick,
      authType,
      label: data.label,
      envScope,
      workspaceId: kept?.workspaceId ?? "default",
      scopes: kept?.scopes ?? [],
      credentials: next.credentials,
      vault: { kind, value: data.value, label: data.label, app: appOrBrick },
    };
    const saved = await writeSecret({ env: c.env, project, orgId: authz.orgId, userId: resolved.caller.userId, held, write, nowIso });
    if (!saved.ok) return createOnly ? handleInUse() : c.json(changedMeanwhile(data.ref), 409);

    // A create-only seal is not bound yet: its app's requests stay open until the commit that binds it.
    if (!createOnly || data.bindTarget) await resolveConnectionRequests(db, project, [appOrBrick], nowIso);

    await recordStudioAuditLog(db, {
      orgId: authz.orgId,
      projectId: project,
      actorType: "human",
      actorId: resolved.caller.userId,
      action: "secret.upsert",
      status: "succeeded",
      details: { ref: data.ref, kind, label: data.label, appOrBrick, keyHint: saved.keyHint, ...auditOfWrite(held, write) },
    });

    const secret = {
      id: `vault_${project}_${data.ref}`,
      ref: data.ref,
      kind,
      label: data.label,
      appOrBrick,
      envScope,
      keyHint: saved.keyHint,
      status: "valid",
      updatedAt: nowIso,
    };
    let bound: BlueprintWriteAnswer = {};
    if (data.bindTarget) {
      const target = data.bindTarget;
      const bind = await writeSecretRefs({
        env: c.env,
        project,
        orgId: authz.orgId,
        role: authz.role,
        caller: resolved.caller,
        action: "secret.bind",
        ref: data.ref,
        summary: `Bind secret ${data.ref} to ${target.targetKind} ${target.targetId}`,
        ops: [
          {
            opId: `bind-sec-${data.ref}-${target.targetId}-${Date.now()}`,
            type: "bind_secret_ref",
            targetKind: target.targetKind === "node" ? "connection" : target.targetKind,
            targetId: target.targetId,
            secretName: target.secretName,
            ref: data.ref,
          },
        ],
        refusal: { code: "SECRET_SAVED_NOT_BOUND", message: `"${data.ref}" is saved, but ${target.targetId} does not use it yet: it could not be bound.` },
      });
      if (!bind.ok) return c.json({ error: bind.error, secret }, bind.status);
      bound = bind.answer;
    }

    return c.json({ secret, ...bound }, 200);
  });

  router.delete("/api/projects/:project/secrets/:ref", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const project = c.req.param("project");
    const ref = c.req.param("ref");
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

    const auditDelete = (orgId: string, status: string, details: Record<string, unknown>) =>
      recordStudioAuditLog(db, {
        orgId,
        projectId: project,
        actorType: isAgentCaller ? "agent" : resolved.caller.author.type,
        actorId: isAgentCaller ? resolved.caller.author.id : resolved.caller.userId,
        action: "secret.delete",
        status,
        details: { ref, ...details },
      });

    if (isAgentCaller) {
      await auditDelete(await auditOrgOf(db, resolved.caller, project), "forbidden", { code: "FORBIDDEN_AGENT_SECRET_ACCESS" });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_AGENT_SECRET_ACCESS",
            message: "MCP agent tokens are forbidden from deleting secrets.",
          },
        },
        403,
      );
    }

    const authz = await authorizeProjectAccess(db, resolved.caller, project, "mutate", c.req.query("orgId") ?? c.req.header("x-org-id"));
    if (!authz.ok) {
      await auditDelete(await auditOrgOf(db, resolved.caller, project), "forbidden", { code: authz.error.code });
      return c.json({ error: authz.error }, authz.status);
    }

    // Story 16: only this project's own secret can be deleted; a ref this project does not hold is 404, never a success.
    await ensureConnectionsTable(db);
    if (!(await readHeldSecret(db, project, ref)).kept) {
      return c.json({ error: { code: "SECRET_NOT_FOUND", message: `Secret "${ref}" not found in this project` } }, 404);
    }

    // Unbound first: when that fails nothing is deleted, so no brick or step is left naming a secret that is gone.
    let unbound: BlueprintWriteAnswer = {};
    if (c.req.query("unbind") === "true") {
      const refusal = { code: "SECRET_NOT_UNBOUND", message: `"${ref}" could not be unbound from what uses it, so it was not deleted.` };
      const stateRes = await getBlueprintStub(c.env, project).fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
      const current = stateRes.ok ? ((await stateRes.json()) as ProjectStatePayload) : null;
      if (!current) return c.json({ error: refusal }, 502);
      const uses = (current.state?.secretRefs ?? []).filter((sr) => sr.ref === ref);
      if (uses.length > 0) {
        const unbind = await writeSecretRefs({
          env: c.env,
          project,
          orgId: authz.orgId,
          role: authz.role,
          caller: resolved.caller,
          action: "secret.unbind",
          ref,
          summary: `Unbind secret ${ref} to delete it`,
          ops: uses.map((sr, idx) => ({
            opId: `unbind-sec-${ref}-${idx}-${Date.now()}`,
            type: "unbind_secret_ref",
            targetKind: sr.targetKind,
            targetId: sr.targetId,
            secretName: sr.secretName,
          })),
          refusal,
        });
        if (!unbind.ok) return c.json({ error: unbind.error }, unbind.status);
        unbound = unbind.answer;
      }
    }

    const tables = ["studio_secret_vault", "studio_connections_metadata", "px_connections"];
    await db.batch(tables.map((table) => db.prepare(`DELETE FROM ${table} WHERE project_id = ? AND ref = ?`).bind(project, ref)));
    await auditDelete(authz.orgId, "succeeded", {});

    return c.json({ deleted: true, ref, ...unbound }, 200);
  });

  return router;
}
