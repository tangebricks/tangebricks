// Issue #218: the connected project routes, moved from index.ts. Logic in connected-projects.ts.
import { Hono } from "hono";
import { z } from "zod";
import { authorizeOrgTokenCustody, tokenNotActiveMessage } from "../org-token-custody.ts";
import { recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import type { StudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { CloudflareSignInError, cloudflareFetch } from "../security/cloudflare-sign-in.ts";
import { isUsableDeployToken, decryptToken, getDeployTokenMetadata } from "../security/token-vault.ts";
import {
  CloudflareApiError,
  RequestGuardError,
  AnalyticsResponseTooLargeError,
  queryAnalyticsEngineSql,
} from "../../../../packages/deploy/src/provisioner/cloudflare.ts";
import {
  buildFlipDateSql,
  buildRouteGroupTrafficSql,
  buildTimeline,
  checkConnectedProjectBaseUrl,
  createConnectedProject,
  deleteConnectedProject,
  fetchProjectStatus,
  getConnectedProjectRow,
  isValidDatasetName,
  listConnectedProjects,
  parseConnectedProjectWindow,
  readStatusKey,
  recordFlipDates,
  isValidStatusKey,
  summarizeFlipRows,
  summarizeTrafficRows,
  toConnectedProjectView,
  updateConnectedProject,
} from "../connected-projects.ts";
import type { ConnectedProjectRow, ConnectedProjectWindow, FirstSeen, GroupTraffic, StatusFetchDeps, StatusResult } from "../connected-projects.ts";
import { studioDeployClientMode } from "../deploy-client.ts";
import type { StudioDeployOptions } from "../deploy-client.ts";

// -------------------------------------------------------------------------------------------------------------------
// Story 2.14: connected projects. An existing app that runs bricks, added by a member with token custody. The status
// key is sealed at rest and never returned (only a hint); the Cloudflare token stays in the vault and is decrypted for
// one Analytics Engine query per overview. Upstream failures are partial: the overview never answers 500 for them.
// -------------------------------------------------------------------------------------------------------------------

const CreateConnectedProjectBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  baseUrl: z.string().min(1).max(2048),
  statusKey: z.string(),
  tokenRef: z.string().trim().min(1).max(128),
  dataset: z.string().max(256),
});

function connectedProjectAudit(
  db: StudioApiEnv["STUDIO_DB"],
  caller: StudioCaller,
  orgId: string,
  action: "connected_project.create" | "connected_project.update" | "connected_project.delete" | "connected_project.overview",
  status: "succeeded" | "forbidden" | "rejected" | "not_found" | "invalid_window",
  details: Record<string, unknown>,
): Promise<void> {
  return recordStudioAuditLog(db, { orgId, actorType: caller.author.type, actorId: caller.author.id, action, status, details });
}

// Story 3.10: replace a project's status key and/or analytics token reference in place, so its saved flip dates (older
// than Analytics Engine's 90 days) survive a rotation. Same custody, key rule and same-org token rule as create; the
// audit row names the fields that changed, never their values, and the answer carries only the new key hint.
const UpdateConnectedProjectBodySchema = z
  .object({
    statusKey: z.string().optional(),
    tokenRef: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export interface ConnectedProjectRoutesOptions {
  /** How a connected project's status endpoint is reached (StudioApiAppOptions.connectedProjects). */
  readonly connectedProjects?: StatusFetchDeps;
  /** The fetch that reaches Cloudflare; Analytics Engine queries go through it (StudioApiAppOptions.deploy). */
  readonly deploy?: Pick<StudioDeployOptions, "fetch">;
}

export function createConnectedProjectRoutes(appOptions: ConnectedProjectRoutesOptions = {}): Hono<{ Bindings: StudioApiEnv }> {
  const router = new Hono<{ Bindings: StudioApiEnv }>();

  router.post("/api/orgs/:orgId/connected-projects", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    const caller = resolved.caller;
    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeOrgTokenCustody(db, caller, orgId, "connect");
    if (!authz.ok) {
      await connectedProjectAudit(db, caller, orgId, "connected_project.create", "forbidden", { code: authz.error.code });
      return c.json({ error: authz.error }, authz.status);
    }

    const reject = async (status: 400 | 404 | 409, code: string, message: string) => {
      await connectedProjectAudit(db, caller, orgId, "connected_project.create", status === 404 ? "not_found" : "rejected", { code });
      return c.json({ error: { code, message } }, status);
    };

    // The body's issues are never echoed: a field could be the status key.
    const parsed = CreateConnectedProjectBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? "body")))];
      return reject(400, "INVALID_CONNECTED_PROJECT_BODY", `Check these fields: ${fields.join(", ")}`);
    }
    const body = parsed.data;
    if (!isValidStatusKey(body.statusKey)) {
      return reject(400, "INVALID_STATUS_KEY", "statusKey must be 1 to 512 visible ASCII characters, with no spaces");
    }
    if (!isValidDatasetName(body.dataset)) {
      return reject(400, "INVALID_DATASET", "dataset must be lower-case letters, digits and underscores, start with a letter, at most 64 characters");
    }
    const url = await checkConnectedProjectBaseUrl(body.baseUrl, appOptions.connectedProjects?.resolveHost);
    if (!url.ok) return reject(400, url.code, url.message);

    const tokenMeta = await getDeployTokenMetadata(db, body.tokenRef, orgId);
    if (!tokenMeta) return reject(404, "TOKEN_NOT_FOUND", "No Cloudflare token with that reference in this organization");
    if (!isUsableDeployToken(tokenMeta)) return reject(409, "TOKEN_NOT_ACTIVE", tokenNotActiveMessage(tokenMeta));

    const project = await createConnectedProject(
      db,
      {
        orgId,
        name: body.name,
        baseUrl: url.baseUrl,
        statusKey: body.statusKey,
        tokenRef: tokenMeta.tokenRef,
        dataset: body.dataset,
        createdBy: caller.author.id,
      },
      c.env.PX_VAULT_KEY,
    );
    await connectedProjectAudit(db, caller, orgId, "connected_project.create", "succeeded", {
      connectedProjectId: project.id,
      name: project.name,
      baseUrl: project.baseUrl,
      tokenRef: project.tokenRef,
      dataset: project.dataset,
    });
    return c.json(project, 201);
  });

  router.get("/api/orgs/:orgId/connected-projects", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);
    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "read");
    if (!authz.ok) return c.json({ error: authz.error }, authz.status);
    return c.json({ orgId, projects: await listConnectedProjects(db, orgId) }, 200);
  });

  router.get("/api/orgs/:orgId/connected-projects/:id", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);
    const authz = await authorizeOrgTokenCustody(db, resolved.caller, orgId, "read");
    if (!authz.ok) return c.json({ error: authz.error }, authz.status);
    const row = await getConnectedProjectRow(db, orgId, c.req.param("id"));
    if (!row) return c.json({ error: { code: "CONNECTED_PROJECT_NOT_FOUND", message: "No connected project with that id in this organization" } }, 404);
    return c.json(toConnectedProjectView(row), 200);
  });

  router.patch("/api/orgs/:orgId/connected-projects/:id", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    const caller = resolved.caller;
    const orgId = c.req.param("orgId");
    const id = c.req.param("id");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);

    const authz = await authorizeOrgTokenCustody(db, caller, orgId, "connect");
    if (!authz.ok) {
      await connectedProjectAudit(db, caller, orgId, "connected_project.update", "forbidden", { connectedProjectId: id, code: authz.error.code });
      return c.json({ error: authz.error }, authz.status);
    }

    const reject = async (status: 400 | 404 | 409, code: string, message: string) => {
      await connectedProjectAudit(db, caller, orgId, "connected_project.update", status === 404 ? "not_found" : "rejected", { connectedProjectId: id, code });
      return c.json({ error: { code, message } }, status);
    };

    const row = await getConnectedProjectRow(db, orgId, id);
    if (!row) return reject(404, "CONNECTED_PROJECT_NOT_FOUND", "No connected project with that id in this organization");

    // The body's issues are never echoed: a field could be the status key.
    const parsed = UpdateConnectedProjectBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? "body")))];
      return reject(400, "INVALID_CONNECTED_PROJECT_BODY", `Only statusKey and tokenRef can be replaced. Check these fields: ${fields.join(", ")}`);
    }
    const body = parsed.data;
    if (body.statusKey === undefined && body.tokenRef === undefined) {
      return reject(400, "INVALID_CONNECTED_PROJECT_BODY", "Give a new statusKey, a new tokenRef, or both");
    }
    if (body.statusKey !== undefined && !isValidStatusKey(body.statusKey)) {
      return reject(400, "INVALID_STATUS_KEY", "statusKey must be 1 to 512 visible ASCII characters, with no spaces");
    }
    // A token change is only recorded when the reference actually differs; the same token again changes nothing.
    let tokenRef: string | undefined;
    if (body.tokenRef !== undefined) {
      const tokenMeta = await getDeployTokenMetadata(db, body.tokenRef, orgId);
      if (!tokenMeta) return reject(404, "TOKEN_NOT_FOUND", "No Cloudflare token with that reference in this organization");
      if (!isUsableDeployToken(tokenMeta)) return reject(409, "TOKEN_NOT_ACTIVE", tokenNotActiveMessage(tokenMeta));
      if (tokenMeta.tokenRef !== row.token_ref) {
        // The dataset lives in the current token's account: a token of another account would silently read another
        // account's dataset of the same name.
        const currentMeta = await getDeployTokenMetadata(db, row.token_ref, orgId);
        if (currentMeta && currentMeta.accountId.toLowerCase() !== tokenMeta.accountId.toLowerCase()) {
          return reject(409, "TOKEN_ACCOUNT_MISMATCH", "That Cloudflare token is for another account than the one that holds this project's dataset");
        }
        tokenRef = tokenMeta.tokenRef;
      }
    }

    const result = await updateConnectedProject(
      db,
      orgId,
      id,
      { ...(body.statusKey !== undefined ? { statusKey: body.statusKey } : {}), ...(tokenRef !== undefined ? { tokenRef } : {}) },
      c.env.PX_VAULT_KEY,
    );
    if (!result.ok) {
      return result.reason === "token_not_active"
        ? reject(409, "TOKEN_NOT_ACTIVE", "That Cloudflare token is revoked or expired")
        : reject(404, "CONNECTED_PROJECT_NOT_FOUND", "No connected project with that id in this organization");
    }
    const changed = [...(body.statusKey !== undefined ? ["statusKey"] : []), ...(tokenRef !== undefined ? ["tokenRef"] : [])];
    await connectedProjectAudit(db, caller, orgId, "connected_project.update", "succeeded", { connectedProjectId: result.project.id, changed });
    return c.json(result.project, 200);
  });

  router.delete("/api/orgs/:orgId/connected-projects/:id", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    const caller = resolved.caller;
    const orgId = c.req.param("orgId");
    const id = c.req.param("id");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);
    const authz = await authorizeOrgTokenCustody(db, caller, orgId, "connect");
    if (!authz.ok) {
      await connectedProjectAudit(db, caller, orgId, "connected_project.delete", "forbidden", { connectedProjectId: id, code: authz.error.code });
      return c.json({ error: authz.error }, authz.status);
    }
    const deleted = await deleteConnectedProject(db, orgId, id);
    await connectedProjectAudit(db, caller, orgId, "connected_project.delete", deleted ? "succeeded" : "not_found", { connectedProjectId: id });
    if (!deleted) return c.json({ error: { code: "CONNECTED_PROJECT_NOT_FOUND", message: "No connected project with that id in this organization" } }, 404);
    return c.json({ ok: true, id }, 200);
  });

  /**
   * Reads the project's route-group traffic from Analytics Engine with the org's vault token. Every failure is a code:
   * a token without Analytics read is ANALYTICS_FORBIDDEN; a missing or revoked token TOKEN_UNAVAILABLE; anything else
   * from Cloudflare ANALYTICS_UNAVAILABLE.
   */
  async function readConnectedProjectTraffic(
    env: StudioApiEnv,
    row: ConnectedProjectRow,
    window: ConnectedProjectWindow,
    actor: string,
  ): Promise<{ ok: true; groups: GroupTraffic[]; firstSeen: FirstSeen | null } | { ok: false; error: string }> {
    if (!isValidDatasetName(row.dataset)) return { ok: false, error: "INVALID_DATASET" };
    // In the explicit test mode, Cloudflare is reachable only through an injected fetch: never the real API by default.
    if (studioDeployClientMode(env) === "fake" && !appOptions.deploy?.fetch) return { ok: false, error: "ANALYTICS_UNAVAILABLE" };
    const db = env.STUDIO_DB;
    const meta = await getDeployTokenMetadata(db, row.token_ref, row.org_id);
    // Story 11.11: a pending token is never decrypted for analytics.
    if (!meta || !isUsableDeployToken(meta)) return { ok: false, error: "TOKEN_UNAVAILABLE" };
    let token: string;
    try {
      token = await decryptToken(db, row.token_ref, { actor, deployId: `connected-project:${row.id}`, action: "analytics.read" }, env);
    } catch {
      return { ok: false, error: "TOKEN_UNAVAILABLE" };
    }
    // Analytics reads draw on their own per-account budget (the default), never the deploy budget.
    const send = cloudflareFetch(env, appOptions.deploy?.fetch ?? ((request) => fetch(request)));
    const query = (sql: string) => queryAnalyticsEngineSql({ accountId: meta.accountId, token, sql, fetch: send });
    try {
      const groups = summarizeTrafficRows(await query(buildRouteGroupTrafficSql(row.dataset, window)));
      // Flip dates over the whole retention, not the viewer's window. A failure here leaves the traffic shown.
      let firstSeen: FirstSeen | null = null;
      try {
        firstSeen = summarizeFlipRows(await query(buildFlipDateSql(row.dataset)));
      } catch {
        firstSeen = null;
      }
      return { ok: true, groups, firstSeen };
    } catch (error) {
      if (error instanceof AnalyticsResponseTooLargeError) return { ok: false, error: "ANALYTICS_TOO_LARGE" };
      if (error instanceof CloudflareApiError && (error.status === 401 || error.status === 403)) return { ok: false, error: "ANALYTICS_FORBIDDEN" };
      if (error instanceof RequestGuardError) return { ok: false, error: error instanceof CloudflareSignInError ? "TOKEN_UNAVAILABLE" : "GUARD_REFUSED" };
      return { ok: false, error: "ANALYTICS_UNAVAILABLE" };
    }
  }

  router.get("/api/orgs/:orgId/connected-projects/:id/overview", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    const caller = resolved.caller;
    const orgId = c.req.param("orgId");
    const id = c.req.param("id");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);
    const authz = await authorizeOrgTokenCustody(db, caller, orgId, "connect");
    if (!authz.ok) {
      await connectedProjectAudit(db, caller, orgId, "connected_project.overview", "forbidden", { connectedProjectId: id, code: authz.error.code });
      return c.json({ error: authz.error }, authz.status);
    }
    const window = parseConnectedProjectWindow(c.req.query("window"));
    if (!window) {
      await connectedProjectAudit(db, caller, orgId, "connected_project.overview", "invalid_window", { connectedProjectId: id });
      return c.json({ error: { code: "INVALID_WINDOW", message: "window must be 24h, 7d or 30d" } }, 400);
    }
    const row = await getConnectedProjectRow(db, orgId, id);
    if (!row) {
      await connectedProjectAudit(db, caller, orgId, "connected_project.overview", "not_found", { connectedProjectId: id });
      return c.json({ error: { code: "CONNECTED_PROJECT_NOT_FOUND", message: "No connected project with that id in this organization" } }, 404);
    }

    const statusPromise = (async (): Promise<StatusResult> => {
      let key: string;
      try {
        key = await readStatusKey(row, c.env.PX_VAULT_KEY);
      } catch {
        return { ok: false, error: "STATUS_KEY_UNREADABLE" };
      }
      try {
        return await fetchProjectStatus(row.base_url, key, appOptions.connectedProjects ?? {});
      } catch {
        return { ok: false, error: "STATUS_UNAVAILABLE" };
      }
    })();
    const [status, traffic] = await Promise.all([statusPromise, readConnectedProjectTraffic(c.env, row, window, caller.author.id)]);
    const saved = await recordFlipDates(db, row.id, traffic.ok ? traffic.firstSeen : null);

    await connectedProjectAudit(db, caller, orgId, "connected_project.overview", "succeeded", {
      connectedProjectId: row.id,
      window,
      status: status.ok ? "ok" : status.error,
      traffic: traffic.ok ? "ok" : traffic.error,
    });
    return c.json(
      {
        project: toConnectedProjectView(row),
        window,
        status: status.ok ? status.body : { error: status.error },
        traffic: traffic.ok ? { window, groups: traffic.groups } : { error: traffic.error },
        timeline: buildTimeline(status.ok ? status.body : null, traffic.ok ? traffic.groups : null, saved),
      },
      200,
    );
  });

  return router;
}
