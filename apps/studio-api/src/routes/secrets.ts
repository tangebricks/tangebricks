// Issue #218: a project's sealed secrets, moved from index.ts: the list (never a value), sealing or rotating one, and
// deleting one. Only a person writes or deletes a secret; an agent's token is refused.
import { Hono } from "hono";
import { z } from "zod";
import { isValidSecretRefHandle, PROJECT_SLUG_PATTERN } from "@tangebricks/blueprint";
import { ensureConnectionsTable, upsertSealedConnection } from "@tangebricks/runtime";
import { getBlueprintStub } from "../blueprint-stub.ts";
import { resolveConnectionRequests } from "../connection-requests.ts";
import { authorizeProjectAccess, recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { ProjectStatePayload, StudioApiEnv } from "../blueprint-do.ts";
import { encryptSecretValue } from "../secrets-vault.ts";
import { isLivePaymentCredential } from "../../../../packages/deploy/src/target.ts";

const UpsertSecretBodySchema = z.strictObject({
  ref: z.string().min(1).max(128),
  kind: z.enum(["api_key", "webhook_secret", "brick_secret"]).default("api_key"),
  label: z.string().min(1).max(120),
  appOrBrick: z.string().min(1).max(120).default("custom"),
  envScope: z.string().min(1).max(60).default("all"),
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
      const fallbackOrgId =
        resolved.caller.kind === "mcp_token"
          ? resolved.caller.orgId
          : // Story 16: the audit row goes to the project's own org when the caller is a member of it, never to a
            // client-named org.
            ((
              await db
                .prepare(
                  `SELECT p.org_id FROM projects p
                   JOIN studio_org_members m ON m.org_id = p.org_id AND m.user_id = ?
                   WHERE p.project_id = ? LIMIT 1`,
                )
                .bind(resolved.caller.userId, project)
                .first<{ org_id: string }>()
            )?.org_id ?? "unassigned");
      await recordStudioAuditLog(db, {
        orgId: fallbackOrgId,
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

    const activeSandboxForSecret = await db
      .prepare("SELECT sandbox_id FROM studio_sandboxes WHERE project_id = ? AND status = 'active' LIMIT 1")
      .bind(project)
      .first<{ sandbox_id: string }>();

    if (activeSandboxForSecret || parsedBody.data.envScope === "sandbox") {
      const livePaymentCheck = isLivePaymentCredential(`${parsedBody.data.ref}:${parsedBody.data.label}:${parsedBody.data.appOrBrick}`, parsedBody.data.value);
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

    const vaultKeySecret = c.env.PX_VAULT_KEY ?? c.env.BETTER_AUTH_SECRET;
    const connKeySecret = c.env.PX_CONN_KEY ?? vaultKeySecret;
    const sealed = await encryptSecretValue(parsedBody.data.value, vaultKeySecret);
    const nowIso = new Date().toISOString();
    const secretId = `vault_${project}_${parsedBody.data.ref}`;
    const createOnly = parsedBody.data.createOnly === true;
    const handleInUse = () =>
      c.json(
        {
          error: {
            code: "SECRET_HANDLE_IN_USE",
            message: `Secret ref "${parsedBody.data.ref}" is already in use; seal the new value under another ref.`,
          },
        },
        409,
      );

    // A create-only seal refuses a handle a connection already holds (a Connections key has no vault row).
    if (createOnly) {
      const heldByConnection = await db
        .prepare("SELECT 1 AS held FROM studio_connections_metadata WHERE project_id = ? AND ref = ? LIMIT 1")
        .bind(project, parsedBody.data.ref)
        .first<{ held: number }>();
      if (heldByConnection) return handleInUse();
    }

    const vaultWrite = await db
      .prepare(
        `INSERT INTO studio_secret_vault (
           id, org_id, project_id, ref, kind, label, app_or_brick, env_scope,
           ciphertext_b64, iv_b64, key_hint, status, created_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'valid', ?, ?)
         ON CONFLICT(project_id, ref) DO ${
           createOnly
             ? "NOTHING"
             : `UPDATE SET
           kind = excluded.kind,
           label = excluded.label,
           app_or_brick = excluded.app_or_brick,
           env_scope = excluded.env_scope,
           ciphertext_b64 = excluded.ciphertext_b64,
           iv_b64 = excluded.iv_b64,
           key_hint = excluded.key_hint,
           status = 'valid',
           updated_at = excluded.updated_at`
         }`,
      )
      .bind(
        secretId,
        authz.orgId,
        project,
        parsedBody.data.ref,
        parsedBody.data.kind,
        parsedBody.data.label,
        parsedBody.data.appOrBrick,
        parsedBody.data.envScope,
        sealed.ciphertextB64,
        sealed.ivB64,
        sealed.keyHint,
        resolved.caller.userId,
        nowIso,
      )
      .run();
    // The vault's insert is the claim: a handle sealed meanwhile is left alone, and nothing below is written.
    if (createOnly && Number(vaultWrite.meta?.changes ?? 0) === 0) return handleInUse();

    // Also seal into Case A px_connections (environment D1) and record non-secret metadata in studio_connections_metadata
    const envDb = db;
    const authType = parsedBody.data.kind === "webhook_secret" ? "webhook-secret" : "api-key";
    await upsertSealedConnection(
      envDb,
      {
        ref: parsedBody.data.ref,
        projectId: project,
        envName: parsedBody.data.envScope === "production" ? "production" : "preview",
        workspaceId: "default",
        app: parsedBody.data.appOrBrick,
        authType,
        label: parsedBody.data.label,
        scopes: [],
        credentials:
          parsedBody.data.kind === "webhook_secret"
            ? { webhookSecret: parsedBody.data.value, signingSecret: parsedBody.data.value }
            : { apiKey: parsedBody.data.value, token: parsedBody.data.value },
        status: "connected",
        lastCheckedAt: nowIso,
      },
      connKeySecret,
    );

    await db
      .prepare(
        `INSERT INTO studio_connections_metadata (
           id, org_id, project_id, ref, app, auth_type, label, env_scope, scopes_json,
           status, expires_at, last_checked_at, key_hint, created_by, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 'connected', NULL, ?, ?, ?, ?)
         ON CONFLICT(project_id, ref) DO UPDATE SET
           app = excluded.app,
           auth_type = excluded.auth_type,
           label = excluded.label,
           env_scope = excluded.env_scope,
           status = 'connected',
           last_checked_at = excluded.last_checked_at,
           key_hint = excluded.key_hint,
           updated_at = excluded.updated_at`,
      )
      .bind(
        `conn_${project}_${parsedBody.data.ref}`,
        authz.orgId,
        project,
        parsedBody.data.ref,
        parsedBody.data.appOrBrick,
        authType,
        parsedBody.data.label,
        parsedBody.data.envScope,
        nowIso,
        sealed.keyHint,
        resolved.caller.userId,
        nowIso,
      )
      .run();

    // A create-only seal is not bound yet: its app's requests stay open until the commit that binds it.
    if (!createOnly || parsedBody.data.bindTarget) await resolveConnectionRequests(db, project, [parsedBody.data.appOrBrick], nowIso);

    await recordStudioAuditLog(db, {
      orgId: authz.orgId,
      projectId: project,
      actorType: "human",
      actorId: resolved.caller.userId,
      action: "secret.upsert",
      status: "succeeded",
      details: {
        ref: parsedBody.data.ref,
        kind: parsedBody.data.kind,
        label: parsedBody.data.label,
        appOrBrick: parsedBody.data.appOrBrick,
        keyHint: sealed.keyHint,
      },
    });

    let bindResponsePayload: Record<string, unknown> | null = null;
    if (parsedBody.data.bindTarget) {
      const target = parsedBody.data.bindTarget;
      const stub = getBlueprintStub(c.env, project);
      const bindOp = {
        opId: `bind-sec-${parsedBody.data.ref}-${target.targetId}-${Date.now()}`,
        type: "bind_secret_ref",
        targetKind: target.targetKind === "node" ? "connection" : target.targetKind,
        targetId: target.targetId,
        secretName: target.secretName,
        ref: parsedBody.data.ref,
      };
      const doRes = await stub.fetch("http://blueprint-do/ops", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-studio-caller-role": authz.role,
        },
        body: JSON.stringify({
          project,
          orgId: authz.orgId,
          callerRole: authz.role,
          author: resolved.caller.author,
          summary: `Bind secret ${parsedBody.data.ref} to ${target.targetKind} ${target.targetId}`,
          ops: [bindOp],
        }),
      });
      if (doRes.status === 200) {
        bindResponsePayload = (await doRes.json()) as Record<string, unknown>;
      }
    }

    return c.json(
      {
        secret: {
          id: secretId,
          ref: parsedBody.data.ref,
          kind: parsedBody.data.kind,
          label: parsedBody.data.label,
          appOrBrick: parsedBody.data.appOrBrick,
          envScope: parsedBody.data.envScope,
          keyHint: sealed.keyHint,
          status: "valid",
          updatedAt: nowIso,
        },
        ...(bindResponsePayload
          ? {
              revision: bindResponsePayload.revision,
              state: bindResponsePayload.state,
              semanticHash: bindResponsePayload.semanticHash,
              readiness: bindResponsePayload.readiness,
            }
          : {}),
      },
      200,
    );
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

    if (isAgentCaller) {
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
      return c.json({ error: authz.error }, authz.status);
    }

    // Story 16: only this project's own secret can be deleted; a ref this project does not hold is 404, never a success.
    const envDbForDelete = db;
    await ensureConnectionsTable(envDbForDelete);
    const heldVault = await db
      .prepare("SELECT ref FROM studio_secret_vault WHERE project_id = ? AND ref = ? LIMIT 1")
      .bind(project, ref)
      .first<{ ref: string }>();
    const heldMeta = await db
      .prepare("SELECT ref FROM studio_connections_metadata WHERE project_id = ? AND ref = ? LIMIT 1")
      .bind(project, ref)
      .first<{ ref: string }>();
    const heldLive = await envDbForDelete
      .prepare("SELECT ref FROM px_connections WHERE ref = ? AND project_id = ? LIMIT 1")
      .bind(ref, project)
      .first<{ ref: string }>();
    if (!heldVault && !heldMeta && !heldLive) {
      return c.json({ error: { code: "SECRET_NOT_FOUND", message: `Secret "${ref}" not found in this project` } }, 404);
    }

    await db.prepare("DELETE FROM studio_secret_vault WHERE project_id = ? AND ref = ?").bind(project, ref).run();
    await db.prepare("DELETE FROM studio_connections_metadata WHERE project_id = ? AND ref = ?").bind(project, ref).run();
    await envDbForDelete.prepare("DELETE FROM px_connections WHERE ref = ? AND project_id = ?").bind(ref, project).run();

    await recordStudioAuditLog(db, {
      orgId: authz.orgId,
      projectId: project,
      actorType: "human",
      actorId: resolved.caller.userId,
      action: "secret.delete",
      status: "succeeded",
      details: { ref },
    });

    let unbindResponsePayload: Record<string, unknown> | null = null;
    if (c.req.query("unbind") === "true") {
      const stub = getBlueprintStub(c.env, project);
      const stateRes = await stub.fetch(`http://blueprint-do/state?project=${encodeURIComponent(project)}`, { method: "GET" });
      const current = (await stateRes.json()) as ProjectStatePayload;
      const matchingRefs = (current.state?.secretRefs ?? []).filter((sr) => sr.ref === ref);
      if (matchingRefs.length > 0) {
        const ops = matchingRefs.map((sr, idx) => ({
          opId: `unbind-sec-${ref}-${idx}-${Date.now()}`,
          type: "unbind_secret_ref",
          targetKind: sr.targetKind,
          targetId: sr.targetId,
          secretName: sr.secretName,
        }));
        const doRes = await stub.fetch("http://blueprint-do/ops", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-studio-caller-role": authz.role,
          },
          body: JSON.stringify({
            project,
            orgId: authz.orgId,
            callerRole: authz.role,
            author: resolved.caller.author,
            summary: `Unbind deleted secret ${ref}`,
            ops,
          }),
        });
        if (doRes.status === 200) {
          unbindResponsePayload = (await doRes.json()) as Record<string, unknown>;
        }
      }
    }

    return c.json(
      {
        deleted: true,
        ref,
        ...(unbindResponsePayload
          ? {
              revision: unbindResponsePayload.revision,
              state: unbindResponsePayload.state,
              semanticHash: unbindResponsePayload.semanticHash,
              readiness: unbindResponsePayload.readiness,
            }
          : {}),
      },
      200,
    );
  });

  return router;
}
