import { betterAuth } from "better-auth";
import { getAdapter } from "better-auth/db/adapter";
import { bearer } from "better-auth/plugins/bearer";
import { Hono } from "hono";
import { z } from "zod";
import { sha256Hex } from "@tangebricks/assembler";
import { boundProjectRefusal } from "@tangebricks/mcp-server";
import { PROJECT_SLUG_PATTERN, createEmptyBlueprint, semanticHash } from "@tangebricks/blueprint";
import { hardenedBetterAuthOptions, hashedSessionDatabase, isPlatformOperator, rateLimit, readSessionCookie } from "@tangebricks/sdk";
import type { D1Like, RateLimitRule } from "@tangebricks/sdk";
import { ensureStudioD1Schema } from "./blueprint-do.ts";
import type { AuthorAttribution, StudioApiEnv } from "./blueprint-do.ts";
import { firstRowOnCurrentSchema } from "./studio-schema-check.ts";
import { confirmEmailNote, signUpGate, signUpNeeds, signUpRefusal } from "./sign-up-controls.ts";
import { linkedOnce, ownScopesPlugin, providerSignInOptions } from "./provider-sign-in.ts";
import { recordStudioOnboardingEvent } from "./security/token-vault.ts";
import { instantiateStarterTemplateForProject } from "./templates.ts";
import { emitAgentConnected } from "./agent-events.ts";
import { recordProjectTemplate } from "./template-sample-data.ts";
import { RESERVED_PROJECT_SLUGS, refuseProjectName, reservedProjectSlugError } from "./project-claim.ts";
import { purgeProjectState, recordProjectPurgeFailure } from "./project-purge.ts";
import type { PurgeProjectStateOptions } from "./project-purge.ts";
import { closeProjectSockets, closeSocketsOfEndedSessions } from "./socket-access.ts";
import { insertWithinLimits, writeOrganization, writeProject } from "./usage-limits.ts";
import type { LimitRefusal, UsageLimitSettings } from "./usage-limits.ts";
import {
  AUTH_WHILE_SUSPENDED,
  accountSuspended,
  orgOfPath,
  organizationSuspended,
  refreshSandboxes,
  suspendNewTokenStatement,
  suspendedNote,
} from "./suspensions.ts";
import { SESSION_OVER, passwordHelp, passwordOnce, passwordRules } from "./password.ts";
import { auditAddressCode } from "./audit-address.ts";
import { seesPrivateDetails, withoutPrivateDetails } from "./audit-details.ts";
import { termsNote } from "./terms.ts";
import { deleteOrganization } from "./organization-deletion.ts";
import { AUDIT_LOG_NO_UPDATE_DDL, jsonWithoutAddress } from "./stored-data.ts";
import { SUSPENDED_ORGS_OF_SESSION, orgStoppedSql, orgSuspendedSql, personSuspendedSql, tokenSuspendedSql } from "./suspension-sql.ts";

export type StudioOrgRole = "owner" | "admin" | "builder" | "viewer";
export type StudioOrgRoleInput = StudioOrgRole | "editor";
export type StudioMcpScope = "read" | "edit" | "deploy" | "connect";

export interface StudioAuthUser {
  id: string;
  email: string;
  displayName: string | null;
  emailVerified: boolean;
  createdAt: string;
}

export interface StudioAuthSession {
  id: string;
  userId: string;
  email: string;
  displayName: string | null;
  token: string;
  expiresAt: string;
}

export type StudioCaller =
  | {
      kind: "session";
      userId: string;
      email: string;
      displayName: string | null;
      sessionId: string;
      author: AuthorAttribution;
      /** Story 16.7: those of their organizations that are suspended; absent when none is. */
      suspendedOrgs?: string[];
    }
  | {
      kind: "mcp_token";
      userId: string;
      orgId: string;
      orgRole: StudioOrgRole;
      tokenId: string;
      clientName: string;
      /** The one project this token is bound to (story 0.15). Every tool call is authorised against it. */
      projectId: string;
      scopes: StudioMcpScope[];
      author: AuthorAttribution;
    };

/** The only scopes an MCP token can carry. Anything else (including `*` and `write`) is refused at issuance. */
export const STUDIO_MCP_SCOPES: readonly StudioMcpScope[] = ["read", "edit", "deploy", "connect"];

function isStudioMcpScope(value: string): value is StudioMcpScope {
  return (STUDIO_MCP_SCOPES as readonly string[]).includes(value);
}

export interface StudioAuditLogInput {
  orgId: string;
  projectId?: string | null;
  actorType: "human" | "agent";
  actorId: string;
  action: string;
  status: string;
  targetRef?: string | null;
  metadata?: Record<string, unknown> | null;
  details?: Record<string, unknown> | null;
  request?: Request | null;
}

export interface StudioAuditLogRecord {
  id: string;
  ts: string;
  orgId: string;
  projectId: string | null;
  actorType: string;
  actorId: string;
  actor: string;
  action: string;
  status: string;
  targetRef: string;
  metadata: Record<string, unknown>;
  details: Record<string, unknown> | null;
  createdAt: string;
}

function requireStudioSecret(name: string, value: string | undefined): string {
  if (!value || value.trim().length === 0) {
    throw new Error(`Missing required secret ${name}`);
  }
  return value;
}

export function normalizeOrgRole(role: StudioOrgRoleInput): StudioOrgRole {
  if (role === "editor") return "builder";
  return role;
}

export function canManageOrg(role: StudioOrgRole | null): boolean {
  return role === "owner" || role === "admin";
}

export function canReadProject(role: StudioOrgRole | null, scopes?: string[]): boolean {
  const roleOk = role === "owner" || role === "admin" || role === "builder" || role === "viewer";
  if (!roleOk) return false;
  if (scopes !== undefined) {
    return scopes.includes("read") || scopes.includes("edit") || scopes.includes("deploy") || scopes.includes("connect");
  }
  return true;
}

export function canMutateProject(role: StudioOrgRole | null, scopes?: string[], requiredScope: StudioMcpScope | "any" = "edit"): boolean {
  const roleOk = role === "owner" || role === "admin" || role === "builder";
  if (!roleOk) return false;
  if (scopes !== undefined) {
    // "any": a builder-or-higher action that any valid token scope may perform (e.g. a plain deploy plan).
    if (requiredScope === "any") return canReadProject(role, scopes);
    return scopes.includes(requiredScope);
  }
  return true;
}

export function parseTokenScopes(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((s) => String(s).trim()).filter(Boolean);
      }
    } catch {
      // fall through to comma/space split
    }
  }
  return trimmed
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** GitHub sign-in is configured only when both credentials are provided. */
function githubSignIn(env: StudioApiEnv) {
  const clientId = env.GITHUB_CLIENT_ID?.trim();
  const clientSecret = env.GITHUB_CLIENT_SECRET?.trim();
  return clientId && clientSecret ? { github: { clientId, clientSecret } } : {};
}

export function createStudioBetterAuth(env: StudioApiEnv, requestUrl?: string, sessionDurationSeconds = 86400, requestHeaders?: Headers) {
  const origin = requestUrl ? new URL(requestUrl).origin : "http://localhost";
  // No fallback: a missing signing secret must fail loudly, never sign sessions with a value written in source.
  const secret = requireStudioSecret("BETTER_AUTH_SECRET", env.BETTER_AUTH_SECRET);
  // Story 0.14: every session setting explicit (cookie flags, trusted origins from PX_ALLOWED_ORIGINS, rate limit),
  // and session tokens stored as sha256 digests.
  const hardening = hardenedBetterAuthOptions({
    requestUrl: origin,
    env,
    sessionDurationSeconds,
    hasClientIp: Boolean(requestHeaders?.get("cf-connecting-ip")),
  });

  return betterAuth({
    ...providerSignInOptions,
    database: passwordOnce(linkedOnce(hashedSessionDatabase(getAdapter, env.STUDIO_DB))) as unknown as Record<string, unknown>,
    baseURL: origin,
    basePath: "/api/auth",
    secret,
    trustedOrigins: hardening.trustedOrigins,
    advanced: hardening.advanced,
    session: hardening.session,
    rateLimit: hardening.rateLimit,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
    },
    socialProviders: githubSignIn(env),
    // Where a sign-in ends that cannot say which page it came from (its state is gone or too old).
    onAPIError: { errorURL: "/sign-in" },
    plugins: [bearer(), ownScopesPlugin, signUpGate(env, origin), passwordRules(env)],
  });
}

export function normalizeStudioAuthHeaders(rawHeaders: Headers): {
  headers: Headers;
  presentedCredentials: boolean;
  bearerToken: string | null;
} {
  const { headers, hasSessionCookie } = readSessionCookie(rawHeaders);
  const authHeader = headers.get("authorization")?.trim() ?? "";
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader);
  const bearerToken = bearerMatch?.[1]?.trim() ?? null;
  return {
    headers,
    presentedCredentials: Boolean(bearerToken) || hasSessionCookie,
    bearerToken,
  };
}

export async function resolveStudioAuthSession(
  env: StudioApiEnv,
  request: Request,
  sessionDurationSeconds = 86400,
): Promise<{
  user: StudioAuthUser | null;
  session: StudioAuthSession | null;
  presentedCredentials: boolean;
  /** Story 16.7: an operator suspended this person. */
  suspended?: true;
  /** The person's organizations that are suspended; absent when none is. */
  suspendedOrgs?: string[];
}> {
  await ensureStudioD1Schema(env.STUDIO_DB);
  const { headers, presentedCredentials } = normalizeStudioAuthHeaders(request.headers);
  if (!presentedCredentials) {
    return { user: null, session: null, presentedCredentials: false };
  }

  const auth = createStudioBetterAuth(env, request.url, sessionDurationSeconds);
  const resolved = await auth.api.getSession({ headers }).catch(() => null);
  if (!resolved || !resolved.session || !resolved.user) {
    return { user: null, session: null, presentedCredentials: true };
  }

  const expiresAtIso = resolved.session.expiresAt instanceof Date ? resolved.session.expiresAt.toISOString() : String(resolved.session.expiresAt);
  const expiresAtMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    return { user: null, session: null, presentedCredentials: true };
  }

  // Also verify against D1 directly in case session expiry was modified in SQLite
  const dbSession = await env.STUDIO_DB.prepare(
    `SELECT s."expiresAt" AS "expiresAt", ${personSuspendedSql('s."userId"')} AS suspended, ${SUSPENDED_ORGS_OF_SESSION} AS suspended_orgs
     FROM "session" s WHERE s."id" = ? LIMIT 1`,
  )
    .bind(resolved.session.id)
    .first<{ expiresAt: string; suspended: number; suspended_orgs: string | null }>();
  if (!dbSession) {
    return { user: null, session: null, presentedCredentials: true };
  }
  const dbExpiresMs = Date.parse(String(dbSession.expiresAt));
  if (!Number.isFinite(dbExpiresMs) || dbExpiresMs <= Date.now()) {
    return { user: null, session: null, presentedCredentials: true };
  }

  // An operator is never kept out, whatever an older row says: PX_PLATFORM_OPERATORS is set by whoever runs the Studio.
  const suspended = Number(dbSession.suspended) === 1 && !isPlatformOperator(env, resolved.user.id);
  const suspendedOrgs = JSON.parse(dbSession.suspended_orgs ?? "[]") as string[];
  const createdAtIso = resolved.user.createdAt instanceof Date ? resolved.user.createdAt.toISOString() : String(resolved.user.createdAt);

  return {
    user: {
      id: resolved.user.id,
      email: resolved.user.email,
      displayName: resolved.user.name ?? null,
      emailVerified: Boolean(resolved.user.emailVerified),
      createdAt: createdAtIso,
    },
    session: {
      id: resolved.session.id,
      userId: resolved.user.id,
      email: resolved.user.email,
      displayName: resolved.user.name ?? null,
      token: resolved.session.token,
      expiresAt: expiresAtIso,
    },
    presentedCredentials: true,
    ...(suspended ? { suspended } : {}),
    ...(suspendedOrgs.length > 0 ? { suspendedOrgs } : {}),
  };
}

/** Story 11.12: the shortest gap between two last-used writes of one token. */
const MCP_TOKEN_LAST_USED_THROTTLE_MS = 60_000;

/**
 * Story 11.12: records that a token which fully resolved was used. `previous` is the value read with the token, so a call
 * within a minute of the last write issues no write at all. The first use (null to set) is never throttled: 11.24 detects
 * a token's first connection on it. Each UPDATE is conditional, so concurrent calls write at most once per window. A
 * failed write is logged and never fails the call.
 */
async function recordMcpTokenUse(db: D1Like, tokenId: string, previous: string | null): Promise<"first" | "updated" | "throttled"> {
  const now = Date.now();
  if (previous !== null) {
    const previousMs = Date.parse(previous);
    if (Number.isFinite(previousMs) && now - previousMs < MCP_TOKEN_LAST_USED_THROTTLE_MS) return "throttled";
  }
  const nowIso = new Date(now).toISOString();
  try {
    if (previous === null) {
      const res = await db.prepare("UPDATE studio_mcp_tokens SET last_used_at = ? WHERE id = ? AND last_used_at IS NULL").bind(nowIso, tokenId).run();
      return res.meta.changes > 0 ? "first" : "throttled";
    }
    const cutoffIso = new Date(now - MCP_TOKEN_LAST_USED_THROTTLE_MS).toISOString();
    const res = await db.prepare("UPDATE studio_mcp_tokens SET last_used_at = ? WHERE id = ? AND last_used_at <= ?").bind(nowIso, tokenId, cutoffIso).run();
    return res.meta.changes > 0 ? "updated" : "throttled";
  } catch (error) {
    console.error("MCP token last-used write failed:", error instanceof Error ? error.message : error);
    return "throttled";
  }
}

export async function resolveStudioCaller(
  env: StudioApiEnv,
  request: Request,
): Promise<
  | { ok: true; caller: StudioCaller }
  | {
      ok: false;
      status: 401;
      error: { code: string; message: string };
      /** Set when a suspended person signed in: for the few routes that still answer them (who they are, signing out). */
      suspendedPerson?: Extract<StudioCaller, { kind: "session" }>;
    }
> {
  const db = env.STUDIO_DB;
  const { bearerToken, presentedCredentials } = normalizeStudioAuthHeaders(request.headers);

  // 1. Check scoped MCP token if a Bearer token was presented
  if (bearerToken) {
    const tokenHash = await sha256Hex(bearerToken);
    const lookup = db
      .prepare(
        // The owner's current role comes with the token, in one read; no row in studio_org_members leaves it null.
        `SELECT t.id, t.org_id, t.project_id, t.user_id, t.client_name, t.scopes, t.revoked_at, t.last_used_at, m.role AS owner_role,
           (${personSuspendedSql("t.user_id")} OR ${tokenSuspendedSql("t.id")}) AS person_suspended, ${orgSuspendedSql("t.org_id")} AS org_suspended
         FROM studio_mcp_tokens t
         LEFT JOIN studio_org_members m ON m.org_id = t.org_id AND m.user_id = t.user_id
         WHERE t.token_hash = ?
         LIMIT 1`,
      )
      .bind(tokenHash);
    // The request's first read carries the schema comparison with it.
    const mcpTokenRow = await firstRowOnCurrentSchema<{
      id: string;
      org_id: string;
      project_id: string | null;
      user_id: string;
      client_name: string;
      scopes: string;
      revoked_at: string | null;
      last_used_at: string | null;
      owner_role: StudioOrgRole | null;
      person_suspended: number;
      org_suspended: number;
    }>(db, ensureStudioD1Schema, lookup);

    if (mcpTokenRow) {
      if (mcpTokenRow.revoked_at !== null) {
        return {
          ok: false,
          status: 401,
          error: {
            code: "REVOKED_MCP_TOKEN",
            message: "MCP token has been revoked",
          },
        };
      }

      // Story 0.15: org-wide tokens (no project) are no longer honoured.
      if (mcpTokenRow.project_id === null || mcpTokenRow.project_id.trim().length === 0) {
        return {
          ok: false,
          status: 401,
          error: {
            code: "LEGACY_MCP_TOKEN",
            message:
              "This MCP token is not bound to a project and is no longer accepted; issue a project token (POST /api/orgs/:orgId/mcp-tokens with a projectId)",
          },
        };
      }

      if (!mcpTokenRow.owner_role) {
        return {
          ok: false,
          status: 401,
          error: {
            code: "UNAUTHORIZED",
            message: "Token owner is not a member of the organization",
          },
        };
      }

      if (Number(mcpTokenRow.person_suspended) === 1) return { ok: false, status: 401, error: accountSuspended(env, "token") };
      if (Number(mcpTokenRow.org_suspended) === 1) return { ok: false, status: 401, error: organizationSuspended(env) };

      const use = await recordMcpTokenUse(db, mcpTokenRow.id, mcpTokenRow.last_used_at);
      // Story 11.24: the first use only (the null-to-set UPDATE changed the row), so a race sends one frame.
      if (use === "first") {
        await emitAgentConnected(env, mcpTokenRow.project_id, { orgId: mcpTokenRow.org_id, id: mcpTokenRow.id, name: mcpTokenRow.client_name });
      }

      // Only the fixed scope list counts; anything else stored on an old row (`*`, `write`) grants nothing.
      const scopes = parseTokenScopes(mcpTokenRow.scopes).filter(isStudioMcpScope);
      return {
        ok: true,
        caller: {
          kind: "mcp_token",
          userId: mcpTokenRow.user_id,
          orgId: mcpTokenRow.org_id,
          orgRole: mcpTokenRow.owner_role,
          tokenId: mcpTokenRow.id,
          clientName: mcpTokenRow.client_name,
          projectId: mcpTokenRow.project_id,
          scopes,
          author: {
            type: "agent",
            id: mcpTokenRow.id,
            client: mcpTokenRow.client_name,
            onBehalfOf: mcpTokenRow.user_id,
          },
        },
      };
    }

    if (bearerToken.startsWith("px_mcp_")) {
      return {
        ok: false,
        status: 401,
        error: {
          code: "INVALID_MCP_TOKEN",
          message: "Invalid or unknown MCP token",
        },
      };
    }
  }

  // 2. Check Better Auth session (cookie or bearer session token)
  if (presentedCredentials) {
    const { user, session, suspended, suspendedOrgs } = await resolveStudioAuthSession(env, request);
    if (user && session) {
      const caller: Extract<StudioCaller, { kind: "session" }> = {
        kind: "session",
        userId: user.id,
        email: user.email,
        displayName: user.displayName,
        sessionId: session.id,
        author: {
          type: "human",
          id: user.id,
        },
        ...(suspendedOrgs ? { suspendedOrgs } : {}),
      };
      if (suspended) return { ok: false, status: 401, error: accountSuspended(env), suspendedPerson: caller };
      // Every route of one organization has it in its address; routes of a project ask authorizeProjectAccess.
      if (suspendedOrgs?.includes(orgOfPath(request) ?? "")) return { ok: false, status: 401, error: organizationSuspended(env) };
      return { ok: true, caller };
    }

    return {
      ok: false,
      status: 401,
      error: {
        code: "UNAUTHORIZED",
        message: "Invalid or expired session credentials",
      },
    };
  }

  return {
    ok: false,
    status: 401,
    error: {
      code: "UNAUTHORIZED",
      message: "Authentication required",
    },
  };
}

/** Refused callers from outside an organization: how many rows a day its log takes from one person, and from all together. */
const OUTSIDER_AUDIT_ROWS_PER_DAY = { person: 3, all: 20 };

/**
 * Records `entry` in its organization's log. A refusal of someone who is not in that organization is recorded there too, so
 * its people see who tried, but shortly: the action and the reason, once a day per person and action, and only
 * OUTSIDER_AUDIT_ROWS_PER_DAY rows; one more row says when the last of them was used. Nothing the caller wrote goes along,
 * only a project or an MCP token that is the organization's.
 */
export async function recordStudioAuditLog(db: D1Like, entry: StudioAuditLogInput): Promise<void> {
  await ensureStudioD1Schema(db);
  if (entry.status !== "forbidden" || (await isOrgActor(db, entry.orgId, entry.actorId))) {
    await db.batch(await studioAuditLogStatements(db, entry));
    return;
  }
  const { orgId, actorType, actorId, action, status, request } = entry;
  const project = entry.projectId
    ? await db.prepare("SELECT project_id FROM projects WHERE project_id = ? AND org_id = ?").bind(entry.projectId, orgId).first<{ project_id: string }>()
    : null;
  const { code, tokenId } = { ...entry.details, ...entry.metadata };
  const ownToken = typeof tokenId === "string" && (await isOrgActor(db, orgId, tokenId)) ? tokenId : null;
  const details = { ...(typeof code === "string" ? { code } : {}), ...(ownToken ? { tokenId: ownToken } : {}), outsider: true };
  const today = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
  const outsiders = "SELECT COUNT(*) FROM studio_audit_logs WHERE org_id = ?1 AND ts >= ?2 AND json_extract(metadata_json, '$.outsider') = 1";
  await db.batch([
    ...(await studioAuditLogStatements(
      db,
      { orgId, projectId: project?.project_id ?? null, targetRef: ownToken, actorType, actorId, action, status, request, details },
      {
        sql: `(?1 = 'unassigned' OR EXISTS (SELECT 1 FROM studio_orgs WHERE id = ?1))
          AND (${outsiders}) < ?3 AND (${outsiders} AND actor_id = ?4) < ?5 AND (${outsiders} AND actor_id = ?4 AND action = ?6) = 0`,
        binds: [orgId, today, OUTSIDER_AUDIT_ROWS_PER_DAY.all, actorId, OUTSIDER_AUDIT_ROWS_PER_DAY.person, action],
      },
    )),
    ...(await studioAuditLogStatements(
      db,
      {
        orgId,
        actorType: "agent",
        actorId: "studio",
        action: OUTSIDER_LIMIT_ACTION,
        status: "limited",
        details: { message: "This log lists no more refusals of people outside the organization today." },
      },
      {
        sql: `(${outsiders}) >= ?3 AND NOT EXISTS (SELECT 1 FROM studio_audit_logs WHERE org_id = ?1 AND ts >= ?2 AND action = ?4)`,
        binds: [orgId, today, OUTSIDER_AUDIT_ROWS_PER_DAY.all, OUTSIDER_LIMIT_ACTION],
      },
    )),
  ]);
}

const OUTSIDER_LIMIT_ACTION = "audit.outsiders_limited";

/** Whether an id (of a user, or of an MCP token) is one of the organization's. */
async function isOrgActor(db: D1Like, orgId: string, actorId: string): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 AS n FROM studio_org_members WHERE org_id = ?1 AND user_id = ?2 UNION ALL SELECT 1 FROM studio_mcp_tokens WHERE org_id = ?1 AND id = ?2 LIMIT 1",
    )
    .bind(orgId, actorId.replace(/^(user|agent):/, ""))
    .first();
  return row !== null;
}

/**
 * The statements that record `entry`, for a batch that also makes the change it is about. With `when`, a condition over
 * `binds` (numbered from ?1), the row is written only if it holds at that point of the batch.
 */
export async function studioAuditLogStatements(db: D1Like, entry: StudioAuditLogInput, when: { sql: string; binds: unknown[] } = { sql: "1", binds: [] }) {
  const id = `audit_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();
  const actorPrefix = entry.actorType === "agent" ? "agent:" : "user:";
  const actor = entry.actorId.startsWith("user:") || entry.actorId.startsWith("agent:") ? entry.actorId : `${actorPrefix}${entry.actorId}`;
  const mergedMetadata = {
    ...entry.details,
    ...entry.metadata,
  };
  const detailsJson =
    entry.details !== undefined
      ? entry.details
        ? JSON.stringify(entry.details)
        : null
      : Object.keys(mergedMetadata).length > 0
        ? JSON.stringify(mergedMetadata)
        : null;
  const metadataJson = JSON.stringify(mergedMetadata);
  const targetRef =
    entry.targetRef?.trim() ||
    (typeof mergedMetadata.targetRef === "string" && mergedMetadata.targetRef.trim() ? mergedMetadata.targetRef.trim() : (entry.projectId ?? entry.orgId));
  const addressCode = await auditAddressCode(entry.request);

  const param = (n: number) => `?${when.binds.length + n + 1}`;
  // Story 16.8: the log of a deleted organization holds no email address, also when this is written after the deletion. Nor does
  // an entry about an invitation that is gone, or a Cloudflare account whose name was changed, because the person with that
  // address deleted their account.
  const inviteId = typeof mergedMetadata.inviteId === "string" ? mergedMetadata.inviteId : null;
  const { tokenRef, accountName } = mergedMetadata;
  const account = inviteId === null && typeof tokenRef === "string" && typeof accountName === "string" ? [tokenRef, accountName] : null;
  const addressGone =
    inviteId !== null
      ? ` OR NOT EXISTS (SELECT 1 FROM studio_org_invites WHERE id = ${param(14)})`
      : account !== null
        ? ` OR EXISTS (SELECT 1 FROM deploy_tokens WHERE token_ref = ${param(14)} AND account_name IS NOT ${param(15)})`
        : "";
  const withoutAddress = (n: number) =>
    `CASE WHEN EXISTS (SELECT 1 FROM studio_deletions WHERE kind = 'organization' AND id = ${param(2)})${addressGone} THEN ${jsonWithoutAddress(param(n))} ELSE ${param(n)} END`;
  return [
    db.prepare(AUDIT_LOG_NO_UPDATE_DDL),
    db.prepare(
      "CREATE TRIGGER IF NOT EXISTS trg_studio_audit_logs_no_delete BEFORE DELETE ON studio_audit_logs BEGIN SELECT RAISE(ABORT, 'AUDIT_LOG_IMMUTABLE: UPDATE and DELETE are forbidden on studio_audit_logs'); END",
    ),
    db
      .prepare(
        `INSERT INTO studio_audit_logs (
          id, ts, org_id, project_id, actor_type, actor_id, actor, action, status, target_ref, metadata_json, details_json, ip_hash, created_at
        ) SELECT ${Array.from({ length: 14 }, (_, n) => (n === 10 || n === 11 ? withoutAddress(n) : param(n))).join(", ")} WHERE ${when.sql}`,
      )
      .bind(
        ...when.binds,
        id,
        nowIso,
        entry.orgId,
        entry.projectId ?? null,
        entry.actorType,
        entry.actorId,
        actor,
        entry.action,
        entry.status,
        targetRef,
        metadataJson,
        detailsJson,
        addressCode,
        nowIso,
        ...(inviteId !== null ? [inviteId] : (account ?? [])),
      ),
    db
      .prepare(
        `INSERT INTO studio_audit_log (id, org_id, project_id, actor_type, actor_id, action, status, details_json, created_at)
         SELECT id, org_id, project_id, actor_type, actor_id, action, status, details_json, created_at FROM studio_audit_logs WHERE id = ?`,
      )
      .bind(id),
  ];
}

export async function queryStudioAuditLogs(
  db: D1Like,
  filters: {
    orgId: string;
    projectId?: string;
    action?: string;
    limit?: number;
    /** Story 16.9: also addresses and hints of keys (audit-details.ts). Whoever asks for a log has to decide this. */
    privateDetails: boolean;
  },
): Promise<StudioAuditLogRecord[]> {
  await ensureStudioD1Schema(db);
  const limit = Math.max(1, Math.min(500, filters.limit ?? 200));
  const whereClauses = ["org_id = ?"];
  const bindArgs: unknown[] = [filters.orgId];

  if (filters.projectId && filters.projectId.trim()) {
    whereClauses.push("project_id = ?");
    bindArgs.push(filters.projectId.trim());
  }
  if (filters.action && filters.action.trim()) {
    whereClauses.push("action = ?");
    bindArgs.push(filters.action.trim());
  }

  const rows = await db
    .prepare(
      `SELECT id, ts, org_id, project_id, actor_type, actor_id, actor, action, status, target_ref, metadata_json, details_json, created_at
       FROM studio_audit_logs
       WHERE ${whereClauses.join(" AND ")}
       ORDER BY ts DESC, created_at DESC
       LIMIT ?`,
    )
    .bind(...bindArgs, limit)
    .all<{
      id: string;
      ts: string;
      org_id: string;
      project_id: string | null;
      actor_type: string;
      actor_id: string;
      actor: string;
      action: string;
      status: string;
      target_ref: string;
      metadata_json: string | null;
      details_json: string | null;
      created_at: string;
    }>();

  const records = (rows.results ?? []).map((row) => {
    let parsedMeta: Record<string, unknown> = {};
    if (row.metadata_json) {
      try {
        const candidate = JSON.parse(row.metadata_json);
        if (typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)) {
          parsedMeta = candidate as Record<string, unknown>;
        }
      } catch {
        parsedMeta = {};
      }
    }
    let parsedDetails: Record<string, unknown> | null = null;
    if (row.details_json) {
      try {
        parsedDetails = JSON.parse(row.details_json) as Record<string, unknown>;
      } catch {
        parsedDetails = null;
      }
    }
    return {
      id: row.id,
      ts: row.ts ?? row.created_at,
      orgId: row.org_id,
      projectId: row.project_id,
      actorType: row.actor_type,
      actorId: row.actor_id,
      actor: row.actor,
      action: row.action,
      status: row.status,
      targetRef: row.target_ref || row.project_id || row.org_id,
      metadata: parsedMeta,
      details: parsedDetails ?? (Object.keys(parsedMeta).length > 0 ? parsedMeta : null),
      createdAt: row.created_at,
    };
  });
  return filters.privateDetails ? records : withoutPrivateDetails(records);
}

/**
 * The org a session caller's new project lands in (story 16). The client may name an org (path, `x-org-id`, body or
 * query `orgId`), but only to choose among the caller's own orgs; otherwise it is the caller's only org, or their
 * personal org. Refused when the caller belongs to no org, or belongs to several (none personal) and named none.
 */
export async function chooseSessionCreateOrg(
  db: D1Like,
  userId: string,
  selectedOrgId: string | undefined,
): Promise<{ ok: true; orgId: string } | { ok: false; status: 400 | 403; orgId: string; error: { code: string; message: string } }> {
  const memberships =
    (
      await db
        .prepare(
          `SELECT org_id, role, ${orgSuspendedSql("studio_org_members.org_id")} AS suspended FROM studio_org_members WHERE user_id = ? ORDER BY created_at ASC`,
        )
        .bind(userId)
        .all<{ org_id: string; role: StudioOrgRole; suspended: number }>()
    ).results ?? [];
  const selected = selectedOrgId?.trim();
  const inUse = memberships.filter((m) => Number(m.suspended) !== 1);
  if (inUse.length < memberships.length && (inUse.length === 0 || memberships.some((m) => m.org_id === selected && !inUse.includes(m)))) {
    return { ok: false, status: 403, orgId: selected ?? "unassigned", error: organizationSuspended() };
  }
  if (selected) {
    if (!memberships.some((m) => m.org_id === selected)) {
      return {
        ok: false,
        status: 403,
        orgId: selected,
        error: {
          code: "FORBIDDEN_ORG",
          message: "Access denied: caller is not a member of the selected organization",
        },
      };
    }
    return { ok: true, orgId: selected };
  }
  if (inUse.length === 1) return { ok: true, orgId: inUse[0]!.org_id };
  const personal = inUse.find((m) => m.org_id === `org_personal_${userId}` || m.org_id.startsWith(`org_personal_${userId}_`));
  if (personal) return { ok: true, orgId: personal.org_id };
  if (memberships.length === 0) {
    return {
      ok: false,
      status: 403,
      orgId: "unassigned",
      error: { code: "FORBIDDEN_ORG", message: "Caller does not belong to an organization" },
    };
  }
  return {
    ok: false,
    status: 400,
    orgId: "unassigned",
    error: {
      code: "ORG_SELECTION_REQUIRED",
      message: "Caller belongs to several organizations; select one (x-org-id or orgId) to create this project in",
    },
  };
}

/**
 * Authorises `caller` for `project` (story 16).
 *
 * - The org and role always come from the project's `projects` row, checked against the caller's verified membership
 *   (or, for an MCP token, the token's own org and project). A client-sent org (`explicitOrgId`, from `x-org-id` or a
 *   body/query `orgId`) never grants anything: it is ignored for an existing project.
 * - A project with no row is a 404, and nothing here ever creates one. A route whose first write may create the project
 *   asks for mode "create" (project-claim.ts lists the rule): it is then allowed with `exists: false`, in an org the caller
 *   can mutate (the org the client selected, one of the caller's own, else the caller's only or personal org), and the
 *   route's write takes the name. An MCP token ignores the client org entirely and can only write its own bound project.
 */
export async function authorizeProjectAccess(
  db: D1Like,
  caller: StudioCaller,
  project: string,
  mode: "read" | "mutate" | "create",
  explicitOrgId?: string,
  requiredScope: StudioMcpScope | "any" = "edit",
): Promise<
  | { ok: true; orgId: string; role: StudioOrgRole; exists: boolean }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      orgId: string;
      role: StudioOrgRole | null;
      error: { code: string; message: string };
    }
> {
  await ensureStudioD1Schema(db);

  // The project's org and the caller's current role in it, in one read (null: not a member).
  const readRow = () =>
    db
      .prepare(
        `SELECT p.project_id, p.org_id, m.role AS caller_role, ${orgSuspendedSql("p.org_id")} AS suspended
         FROM projects p
         LEFT JOIN studio_org_members m ON m.org_id = p.org_id AND m.user_id = ?
         WHERE p.project_id = ?
         LIMIT 1`,
      )
      .bind(caller.userId, project)
      .first<{ project_id: string; org_id: string; caller_role: StudioOrgRole | null; suspended: number }>();
  const projectRow = await readRow();

  // An MCP token is bound to one project; any other project, in its org or not, is refused.
  if (caller.kind === "mcp_token") {
    if (projectRow && projectRow.org_id !== caller.orgId) {
      return {
        ok: false,
        status: 403,
        orgId: projectRow.org_id,
        role: null,
        error: {
          code: "FORBIDDEN_ORG",
          message: "Access denied: project belongs to another organization",
        },
      };
    }
    if (project !== caller.projectId) {
      return {
        ok: false,
        status: 403,
        orgId: caller.orgId,
        role: null,
        error: {
          code: "FORBIDDEN_PROJECT",
          // Story 4.15: names the token's own project only, never anything about the one asked for.
          message: `Access denied: ${boundProjectRefusal(caller.projectId)}`,
        },
      };
    }
  }

  if (!projectRow && mode !== "create") {
    return {
      ok: false,
      status: 404,
      orgId: caller.kind === "mcp_token" ? caller.orgId : "unassigned",
      role: null,
      error: { code: "PROJECT_NOT_FOUND", message: `Project "${project}" not found` },
    };
  }

  let targetOrgId: string;
  if (projectRow) {
    targetOrgId = projectRow.org_id;
  } else if (caller.kind === "mcp_token") {
    targetOrgId = caller.orgId;
  } else {
    const chosen = await chooseSessionCreateOrg(db, caller.userId, explicitOrgId);
    if (!chosen.ok) {
      return { ok: false, status: chosen.status, orgId: chosen.orgId, role: null, error: chosen.error };
    }
    targetOrgId = chosen.orgId;
  }

  let role: StudioOrgRole | null = null;
  if (caller.kind === "mcp_token") {
    role = caller.orgRole;
  } else {
    role = projectRow
      ? projectRow.caller_role
      : ((
          await db
            .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
            .bind(targetOrgId, caller.userId)
            .first<{ role: StudioOrgRole }>()
        )?.role ?? null);
    if (!role) {
      return {
        ok: false,
        status: 403,
        orgId: targetOrgId,
        role: null,
        error: {
          code: "FORBIDDEN_ORG",
          message: "Access denied: caller is not a member of the project's organization",
        },
      };
    }
  }

  // Said only to a member. A project that does not exist yet goes to an organization chosen above, never to a suspended one.
  if (Number(projectRow?.suspended) === 1) return { ok: false, status: 403, orgId: targetOrgId, role, error: organizationSuspended() };

  const scopes = caller.kind === "mcp_token" ? caller.scopes : undefined;
  if (mode === "read") {
    if (!canReadProject(role, scopes)) {
      return {
        ok: false,
        status: 403,
        orgId: targetOrgId,
        role,
        error: { code: "FORBIDDEN_ROLE", message: "Caller lacks read permission for project" },
      };
    }
    return { ok: true, orgId: targetOrgId, role, exists: true };
  }

  if (!canMutateProject(role, scopes, requiredScope)) {
    const missingScope = caller.kind === "mcp_token" && (role === "owner" || role === "admin" || role === "builder");
    return {
      ok: false,
      status: 403,
      orgId: targetOrgId,
      role,
      error: {
        code: "FORBIDDEN_ROLE",
        message: missingScope ? `MCP token lacks required "${requiredScope}" scope for this operation` : "Viewer role cannot mutate project",
      },
    };
  }

  if (!projectRow) {
    const refusal = await refuseProjectName(db, project, targetOrgId);
    if (refusal) return { ...refusal, orgId: targetOrgId, role };
  }

  return { ok: true, orgId: targetOrgId, role, exists: projectRow !== null };
}

/**
 * The `/api/admin/*` routes are for platform operators only (story 16): a signed-in person listed in
 * `PX_PLATFORM_OPERATORS` (sdk `isPlatformOperator`). Every other caller, and every MCP token, is refused.
 */
export function refuseNonPlatformOperator(env: unknown, caller: StudioCaller): { code: string; message: string } | null {
  if (caller.kind === "mcp_token") {
    return {
      code: "FORBIDDEN_TOKEN_CALLER",
      message: "MCP tokens cannot use platform admin routes",
    };
  }
  if (!isPlatformOperator(env, caller.userId)) {
    return {
      code: "FORBIDDEN_PLATFORM_OPERATOR",
      message: "Only platform operators may use platform admin routes",
    };
  }
  return null;
}

/** Org-level routes (members, cloudflare-tokens, org settings) are for signed-in people only; an MCP token is project-bound. */
export function refuseMcpTokenOnOrgRoute(caller: StudioCaller): { code: string; message: string } | null {
  if (caller.kind !== "mcp_token") return null;
  return {
    code: "FORBIDDEN_TOKEN_CALLER",
    message: "MCP tokens are bound to one project and cannot use organization-level routes; sign in instead",
  };
}

const SignupBodySchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(8).max(256),
  displayName: z.string().min(1).max(120).optional(),
  name: z.string().min(1).max(120).optional(),
});

const LoginBodySchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(1).max(256),
});

const CreateOrgBodySchema = z.object({
  name: z.string().min(1).max(120),
  slug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,48}$/)
    .optional(),
});

const RoleInputSchema = z.enum(["owner", "admin", "builder", "editor", "viewer"]);

const UpsertMemberBodySchema = z.object({
  userId: z.string().min(1).max(128).optional(),
  email: z.string().email().max(255).optional(),
  role: RoleInputSchema,
});

const UpdateMemberRoleBodySchema = z.object({
  role: RoleInputSchema,
});

/** Story 11.16 review: an accept names the role the person saw, so a refresh to another role meanwhile is not taken blind. */
const AcceptInviteBodySchema = z.object({
  expectedRole: z.enum(["owner", "admin", "builder", "viewer"]),
});

/** Story 11.15: the shape of an org id (`org_<uuid>`, personal and seeded ids); anything else is no org a caller is in. */
const ORG_ID_PATTERN = /^[A-Za-z0-9_-]{1,160}$/;

/** Story 11.15: the shape of a user id (Better Auth ids and the seeded test ids); a path id outside it is a 404. */
const MEMBER_USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

type MemberChangeRefusal =
  | { status: 403; code: "FORBIDDEN_ROLE"; message: string }
  | { status: 404; code: "MEMBER_NOT_FOUND"; message: string }
  | { status: 409; code: "ORG_LAST_OWNER" | "MEMBER_CHANGED"; message: string };

const LAST_OWNER_REFUSAL: MemberChangeRefusal = {
  status: 409,
  code: "ORG_LAST_OWNER",
  message: "An organization needs at least one owner; make another member owner first",
};

const MEMBER_NOT_FOUND_REFUSAL: MemberChangeRefusal = {
  status: 404,
  code: "MEMBER_NOT_FOUND",
  message: "Target user is not a member of this organization",
};

async function countOrgOwners(db: D1Like, orgId: string): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM studio_org_members WHERE org_id = ? AND role = 'owner'").bind(orgId).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/**
 * Story 11.15: whether a caller may change (`newRole`) or remove (`newRole` null) a member whose role is `targetRole`.
 * Only an owner touches an owner or grants owner, so nobody grants a role above their own; the last owner is never
 * removed or demoted. The write that follows repeats the last-owner check in its WHERE, so a race cannot get past it.
 */
async function memberChangeRefusal(
  db: D1Like,
  orgId: string,
  callerRole: StudioOrgRole,
  targetRole: StudioOrgRole,
  newRole: StudioOrgRole | null,
): Promise<MemberChangeRefusal | null> {
  if (targetRole === "owner" && callerRole !== "owner") {
    return { status: 403, code: "FORBIDDEN_ROLE", message: "Only an organization owner can change or remove an owner" };
  }
  if (newRole === "owner" && callerRole !== "owner") {
    return { status: 403, code: "FORBIDDEN_ROLE", message: "Only an organization owner can assign the owner role" };
  }
  if (targetRole === "owner" && newRole !== "owner" && (await countOrgOwners(db, orgId)) <= 1) {
    return LAST_OWNER_REFUSAL;
  }
  return null;
}

/** Story 11.15: who may make a member change at write time: only an owner touches an owner or grants owner. */
function allowedCallerRoles(targetRole: StudioOrgRole, newRole: StudioOrgRole | null): StudioOrgRole[] {
  return targetRole === "owner" || newRole === "owner" ? ["owner"] : ["owner", "admin"];
}

/** Story 11.15: the write-time check that the caller still holds one of `roles` in the org (bound as org, caller, roles). */
function callerStillAllowedSql(roles: readonly StudioOrgRole[]): string {
  return `EXISTS (SELECT 1 FROM studio_org_members WHERE org_id = ? AND user_id = ? AND role IN (${roles.map(() => "?").join(", ")}))`;
}

/** Story 16.9: and that the session they asked with is not over, for a write that gives access. Goes last, with its bind. */
const sessionOf = (caller: StudioCaller) => (caller.kind === "session" ? { callerSessionId: caller.sessionId } : {});
const stillSignedIn = (session: string | undefined) =>
  session === undefined ? { sql: "", binds: [] } : { sql: `AND EXISTS (SELECT 1 FROM "session" WHERE "id" = ?)`, binds: [session] };

interface MemberWrite {
  orgId: string;
  userId: string;
  expectedRole: StudioOrgRole;
  callerUserId: string;
}

/**
 * Story 11.15: the role change itself, guarded in one statement. It applies only while the member still has
 * `expectedRole`, the caller still holds a role allowed to make it, and, for an owner, another owner remains. So two
 * owners demoting each other at once leave one, and a caller demoted meanwhile changes nothing. `changes` is the row
 * count; a miss is re-read and explained.
 */
export async function writeMemberRole(
  db: D1Like,
  write: MemberWrite & { newRole: StudioOrgRole; callerSessionId?: string },
): Promise<{ changes: number; refusal: MemberChangeRefusal | null }> {
  const roles = allowedCallerRoles(write.expectedRole, write.newRole);
  const signedIn = stillSignedIn(write.callerSessionId);
  const res = await db
    .prepare(
      `UPDATE studio_org_members SET role = ?
       WHERE org_id = ? AND user_id = ? AND role = ?
         AND (? = 'owner' OR role <> 'owner' OR (SELECT COUNT(*) FROM studio_org_members WHERE org_id = ? AND role = 'owner') > 1)
         AND ${callerStillAllowedSql(roles)} ${signedIn.sql}`,
    )
    .bind(
      write.newRole,
      write.orgId,
      write.userId,
      write.expectedRole,
      write.newRole,
      write.orgId,
      write.orgId,
      write.callerUserId,
      ...roles,
      ...signedIn.binds,
    )
    .run();
  const changes = res.meta.changes;
  return { changes, refusal: changes > 0 ? null : await explainMemberWriteMiss(db, write, roles) };
}

/**
 * Story 11.15: the removal, in one batch (one transaction). The DELETE carries the same guards as a role change. The
 * revoke runs only if the member is then gone, so a refused removal revokes nothing; it covers the member's own tokens in
 * the org and the tokens they issued there for anyone. A token's issuer is read from its `org.mcp_token.create` audit
 * entry, which is written before the token's secret is ever returned and cannot be changed.
 */
export async function removeMember(
  db: D1Like,
  write: MemberWrite,
): Promise<{ changes: number; refusal: MemberChangeRefusal | null; revokedTokenIds: string[] }> {
  const roles = allowedCallerRoles(write.expectedRole, null);
  const nowIso = new Date().toISOString();
  const [removed, revoked] = await db.batch([
    db
      .prepare(
        `DELETE FROM studio_org_members
         WHERE org_id = ? AND user_id = ? AND role = ?
           AND (role <> 'owner' OR (SELECT COUNT(*) FROM studio_org_members WHERE org_id = ? AND role = 'owner') > 1)
           AND ${callerStillAllowedSql(roles)}`,
      )
      .bind(write.orgId, write.userId, write.expectedRole, write.orgId, write.orgId, write.callerUserId, ...roles),
    db
      .prepare(
        `UPDATE studio_mcp_tokens SET revoked_at = ?
         WHERE org_id = ? AND revoked_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM studio_org_members WHERE org_id = ? AND user_id = ?)
           AND (
             user_id = ?
             OR id IN (
               SELECT json_extract(details_json, '$.tokenId') FROM studio_audit_logs
               WHERE org_id = ? AND action = 'org.mcp_token.create' AND status = 'succeeded' AND actor_type = 'human' AND actor_id = ?
             )
           )
         RETURNING id`,
      )
      .bind(nowIso, write.orgId, write.orgId, write.userId, write.userId, write.orgId, write.userId),
    // Story 12.2: their push subscriptions in the org go too, only if they are then gone (as the revoke above).
    db
      .prepare(
        `DELETE FROM studio_push_subscriptions
         WHERE org_id = ? AND user_id = ? AND NOT EXISTS (SELECT 1 FROM studio_org_members WHERE org_id = ? AND user_id = ?)`,
      )
      .bind(write.orgId, write.userId, write.orgId, write.userId),
  ]);
  const changes = removed?.meta.changes ?? 0;
  if (changes === 0) {
    return { changes, refusal: await explainMemberWriteMiss(db, write, roles), revokedTokenIds: [] };
  }
  const revokedTokenIds = ((revoked?.results ?? []) as Array<{ id: string }>).map((row) => row.id).sort();
  return { changes, refusal: null, revokedTokenIds };
}

/**
 * Story 11.15: why a guarded member write changed nothing: the caller lost the right to make it, the member is gone, the
 * member is the last owner, or the member changed meanwhile.
 */
async function explainMemberWriteMiss(db: D1Like, write: MemberWrite, roles: readonly StudioOrgRole[]): Promise<MemberChangeRefusal> {
  const caller = await db
    .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
    .bind(write.orgId, write.callerUserId)
    .first<{ role: StudioOrgRole }>();
  if (!caller || !roles.includes(caller.role)) {
    return { status: 403, code: "FORBIDDEN_ROLE", message: "Your role in this organization changed; you can no longer make this change" };
  }
  const now = await db
    .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
    .bind(write.orgId, write.userId)
    .first<{ role: StudioOrgRole }>();
  if (!now) return MEMBER_NOT_FOUND_REFUSAL;
  if (now.role === "owner" && write.expectedRole === "owner" && (await countOrgOwners(db, write.orgId)) <= 1) return LAST_OWNER_REFUSAL;
  return { status: 409, code: "MEMBER_CHANGED", message: "This member changed while the request ran; reload the members and try again" };
}

/**
 * Story 11.15: closes the open project sockets of a member just removed from the org, and of the tokens revoked with them,
 * in each of the org's projects. Runs after the removal has committed; a failure is logged and never fails the removal.
 */
async function closeRemovedMemberSockets(
  env: StudioApiEnv,
  orgId: string,
  userId: string,
  tokenIds: readonly string[],
): Promise<{ closed: number; failed: boolean }> {
  try {
    const rows = await env.STUDIO_DB.prepare(`SELECT project_id, ${orgStoppedSql("projects.org_id")} AS stopped FROM projects WHERE org_id = ?`)
      .bind(orgId)
      .all<{ project_id: string; stopped: number }>();
    const projects = (rows.results ?? []).map((row) => row.project_id);
    const { closed, failedProjects } = await closeProjectSockets(env, projects, { userId, tokenIds });
    // Story 16.7: only suspended people may be left in it.
    if (rows.results?.some((row) => Number(row.stopped) === 1)) await refreshSandboxes(env, [orgId]);
    return { closed, failed: failedProjects > 0 };
  } catch (error) {
    console.error("Removed member's sockets not closed:", error instanceof Error ? error.message : error);
    return { closed: 0, failed: true };
  }
}

const CreateMcpTokenBodySchema = z.object({
  clientName: z.string().min(1).max(120).optional(),
  client: z.string().min(1).max(120).optional(),
  name: z.string().min(1).max(120).optional(),
  userId: z.string().min(1).max(128).optional(),
  projectId: z.string().regex(PROJECT_SLUG_PATTERN),
  scopes: z.union([z.array(z.string().min(1)), z.string().min(1)]).optional(),
});

/** Story 11.12: the shape of a token id (`mcp_<uuid>`, and the seeded test ids); a path id outside it is a 404. */
const MCP_TOKEN_ID_PATTERN = /^mcp_[A-Za-z0-9_-]{1,96}$/;

/** Story 11.12: a scope change replaces the token's scopes with one to four of STUDIO_MCP_SCOPES. Nothing else changes. */
const UpdateMcpTokenBodySchema = z
  .object({
    scopes: z.array(z.string().min(1).max(32)).min(1).max(8),
  })
  .strict();

/** Story 11.12: what the Agents page sees of a token. Columns are named, so the token hash is never read. */
const MCP_TOKEN_SUMMARY_SELECT = `SELECT t.id, t.org_id, t.project_id, t.user_id, u."name" AS user_name, m.role AS user_role, t.client_name, t.scopes, t.created_at, t.last_used_at, t.revoked_at
  FROM studio_mcp_tokens t
  LEFT JOIN "user" u ON u."id" = t.user_id
  LEFT JOIN studio_org_members m ON m.org_id = t.org_id AND m.user_id = t.user_id`;

interface McpTokenSummaryRow {
  id: string;
  org_id: string;
  project_id: string | null;
  user_id: string;
  user_name: string | null;
  user_role: StudioOrgRole | null;
  client_name: string;
  scopes: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** Scopes in the fixed order of STUDIO_MCP_SCOPES; anything else stored on an old row grants nothing and is not shown. */
function canonicalMcpScopes(scopes: readonly string[]): StudioMcpScope[] {
  return STUDIO_MCP_SCOPES.filter((scope) => scopes.includes(scope));
}

/** Story 11.13 review: why a guarded token write missed, as the route answers it. */
export interface McpTokenWriteMiss {
  status: 403 | 404 | 409;
  code: "MCP_TOKEN_NOT_FOUND" | "MCP_TOKEN_REVOKED" | "MCP_TOKEN_CHANGED" | "FORBIDDEN_ROLE";
  message: string;
  /** Audit details when the miss is a refusal (a role changed under the request). */
  forbidden?: Record<string, unknown>;
}

const MCP_TOKEN_NOT_FOUND_MISS: McpTokenWriteMiss = { status: 404, code: "MCP_TOKEN_NOT_FOUND", message: "No MCP token with that id in this organization" };
const MCP_TOKEN_NOT_FOUND_MISS_BODY = { code: MCP_TOKEN_NOT_FOUND_MISS.code, message: MCP_TOKEN_NOT_FOUND_MISS.message };

/**
 * Story 11.13 review: a scope change as one compare-and-swap, like writeMemberRole. It lands only if the token is still
 * the one read (same scopes, not revoked), the caller is still an owner or admin, and, when it adds scopes for a caller
 * who is not an owner, the token's member is still not an owner. A miss is explained from a fresh read.
 */
export async function writeMcpTokenScopes(
  db: D1Like,
  write: {
    orgId: string;
    tokenId: string;
    callerUserId: string;
    callerRole: StudioOrgRole;
    expectedScopes: string;
    scopes: readonly StudioMcpScope[];
    adds: boolean;
  },
): Promise<McpTokenWriteMiss | null> {
  const ownerGuard = write.adds && write.callerRole !== "owner";
  const managers: StudioOrgRole[] = ["owner", "admin"];
  const res = await db
    .prepare(
      `UPDATE studio_mcp_tokens SET scopes = ?
       WHERE id = ? AND org_id = ? AND revoked_at IS NULL AND scopes = ?
         AND ${callerStillAllowedSql(managers)}
         ${ownerGuard ? "AND NOT EXISTS (SELECT 1 FROM studio_org_members m WHERE m.org_id = studio_mcp_tokens.org_id AND m.user_id = studio_mcp_tokens.user_id AND m.role = 'owner')" : ""}`,
    )
    .bind(write.scopes.join(","), write.tokenId, write.orgId, write.expectedScopes, write.orgId, write.callerUserId, ...managers)
    .run();
  if (res.meta.changes > 0) return null;
  const row = await db
    .prepare(
      `SELECT t.scopes, t.revoked_at, m.role AS user_role FROM studio_mcp_tokens t
       LEFT JOIN studio_org_members m ON m.org_id = t.org_id AND m.user_id = t.user_id
       WHERE t.id = ? AND t.org_id = ? LIMIT 1`,
    )
    .bind(write.tokenId, write.orgId)
    .first<{ scopes: string; revoked_at: string | null; user_role: StudioOrgRole | null }>();
  if (!row) return MCP_TOKEN_NOT_FOUND_MISS;
  if (row.revoked_at !== null) return { status: 409, code: "MCP_TOKEN_REVOKED", message: "This MCP token is revoked; its scopes can no longer change" };
  const changed: McpTokenWriteMiss = {
    status: 409,
    code: "MCP_TOKEN_CHANGED",
    message: "This MCP token's scopes changed while you were changing them; load them again",
  };
  if (row.scopes !== write.expectedScopes) return changed;
  const caller = await db
    .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
    .bind(write.orgId, write.callerUserId)
    .first<{ role: StudioOrgRole }>();
  if (!caller || !canManageOrg(caller.role)) {
    return {
      status: 403,
      code: "FORBIDDEN_ROLE",
      message: "Only owner or admin can change MCP token scopes",
      forbidden: { code: "FORBIDDEN_ROLE", callerRole: caller?.role ?? null, changedDuringRequest: true },
    };
  }
  if (ownerGuard && row.user_role === "owner") {
    return {
      status: 403,
      code: "FORBIDDEN_ROLE",
      message: "Only an owner can add scopes to an agent that acts for an owner; an admin may narrow or revoke it",
      forbidden: { code: "FORBIDDEN_ROLE", callerRole: caller.role, targetRole: "owner", changedDuringRequest: true },
    };
  }
  return changed;
}

/**
 * Story 11.13 review: a revoke that lands once. It sets revoked_at only on a live token and only while the caller is
 * still an owner or admin. A token already revoked answers with its stored time (no second revoke); one that does not
 * exist in this org is not found; a caller whose role changed under the request is refused.
 */
export async function revokeMcpTokenRow(
  db: D1Like,
  write: { orgId: string; tokenId: string; callerUserId: string; nowIso: string },
): Promise<{ revokedAt: string; already: boolean } | McpTokenWriteMiss> {
  const managers: StudioOrgRole[] = ["owner", "admin"];
  const res = await db
    .prepare(
      `UPDATE studio_mcp_tokens SET revoked_at = ?
       WHERE id = ? AND org_id = ? AND revoked_at IS NULL AND ${callerStillAllowedSql(managers)}`,
    )
    .bind(write.nowIso, write.tokenId, write.orgId, write.orgId, write.callerUserId, ...managers)
    .run();
  if (res.meta.changes > 0) return { revokedAt: write.nowIso, already: false };
  const row = await db
    .prepare("SELECT revoked_at FROM studio_mcp_tokens WHERE id = ? AND org_id = ? LIMIT 1")
    .bind(write.tokenId, write.orgId)
    .first<{ revoked_at: string | null }>();
  if (!row) return MCP_TOKEN_NOT_FOUND_MISS;
  if (row.revoked_at !== null) return { revokedAt: row.revoked_at, already: true };
  const caller = await db
    .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
    .bind(write.orgId, write.callerUserId)
    .first<{ role: StudioOrgRole }>();
  return {
    status: 403,
    code: "FORBIDDEN_ROLE",
    message: "Only owner or admin can revoke MCP tokens",
    forbidden: { code: "FORBIDDEN_ROLE", callerRole: caller?.role ?? null, changedDuringRequest: true },
  };
}

function mcpTokenSummary(row: McpTokenSummaryRow) {
  return {
    id: row.id,
    orgId: row.org_id,
    /** The agent's name, as the client gave it at issuance. */
    clientName: row.client_name,
    projectId: row.project_id,
    scopes: canonicalMcpScopes(parseTokenScopes(row.scopes)),
    /** The member the token acts for: its issuer, unless it was issued for another member. */
    userId: row.user_id,
    userName: row.user_name,
    /** Story 11.13: that member's role in the org now (null once they left it); a token never acts above it. */
    userRole: row.user_role,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

const CreateOrgProjectBodySchema = z.object({
  project: z.string().regex(PROJECT_SLUG_PATTERN).optional(),
  slug: z.string().regex(PROJECT_SLUG_PATTERN).optional(),
  name: z.string().min(1).max(120).optional(),
  templateId: z.string().min(1).max(64).optional(),
  source: z.enum(["template", "ai", "blank"]).optional(),
});

function copyAuthHeaders(from: Headers, to: (name: string, value: string) => void): void {
  const setCookie = from.get("set-cookie");
  if (setCookie) to("set-cookie", setCookie);
  const setAuthToken = from.get("set-auth-token");
  if (setAuthToken) to("set-auth-token", setAuthToken);
}

function slugifyOrgName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  const suffix = crypto.randomUUID().slice(0, 6);
  return `${base || "org"}-${suffix}`;
}

function generateMcpPlaintextToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `px_mcp_${hex}`;
}

/**
 * The id of the personal organization of the person bound to its one `?`. One that was deleted never comes back: the next has
 * a number behind its id, so nothing of the old one, its log or a write that was under way, is the new one's (story 16.8).
 */
const PERSONAL_ORG_ID = `(SELECT CASE COUNT(d.id) WHEN 0 THEN p.base ELSE p.base || '_' || COUNT(d.id) END
  FROM (SELECT 'org_personal_' || ? AS base) p LEFT JOIN studio_deletions d
    ON d.kind = 'organization' AND (d.id = p.base OR (d.id > p.base || '_' AND d.id < p.base || '\`')))`;

async function ensurePersonalDefaultOrg(db: D1Like, userId: string, label?: string | null): Promise<void> {
  // A suspended organization is none to work in; the personal one is made only once, suspended or not.
  const found = await db
    .prepare(
      `SELECT own.id, EXISTS (SELECT 1 FROM studio_org_members m WHERE m.user_id = ? AND (m.org_id = own.id OR NOT ${orgSuspendedSql("m.org_id")})) AS has_one
       FROM (SELECT ${PERSONAL_ORG_ID} AS id) own`,
    )
    .bind(userId, userId)
    .first<{ id: string; has_one: number }>();
  if (!found || found.has_one) return;
  const orgId = found.id;

  const cleanLabel = (label?.trim() || "Personal").split("@")[0] || "Personal";
  const orgName = `${cleanLabel}'s Org`;
  const slug = slugifyOrgName(`${cleanLabel}-org`);
  const nowIso = new Date().toISOString();

  await db.batch([
    db.prepare("INSERT OR IGNORE INTO studio_orgs (id, slug, name, created_at) VALUES (?, ?, ?, ?)").bind(orgId, slug, orgName, nowIso),
    db.prepare("INSERT OR IGNORE INTO studio_org_members (org_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)").bind(orgId, userId, nowIso),
  ]);

  await recordStudioOnboardingEvent(db, {
    orgId,
    actorId: userId,
    step: "signup_completed",
    createdAt: nowIso,
  }).catch(() => {});
}

/** Story 11.16: how long an invite stays open. */
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Story 11.16: the shape of an invite id; a path id outside it is a 404. */
const INVITE_ID_PATTERN = /^inv_[A-Za-z0-9-]{1,64}$/;

/** Story 11.16: emails are compared lowercased and trimmed. */
function normalizeInviteEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Who may make or change an invite with this role: only an owner invites an owner (the 11.15 rule). */
function inviteCallerRoles(role: StudioOrgRole): StudioOrgRole[] {
  return role === "owner" ? ["owner"] : ["owner", "admin"];
}

interface OrgInviteRow {
  id: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * Story 11.16: makes (or refreshes) the pending invite for an email, in guarded writes: each lands only while the caller
 * still holds a role allowed to invite with this role, and a pending invite for an owner is changed only by an owner.
 * At most one invite per org and email is pending (a unique partial index), so two invites at once leave one. Null when
 * the caller may no longer make it.
 */
async function writeOrgInvite(
  db: D1Like,
  write: { orgId: string; email: string; role: StudioOrgRole; callerUserId: string; nowIso: string; callerSessionId?: string },
  env: UsageLimitSettings,
): Promise<OrgInviteRow | LimitRefusal | null> {
  const roles = inviteCallerRoles(write.role);
  const owners: StudioOrgRole[] = ["owner"];
  const signedIn = stillSignedIn(write.callerSessionId);
  const expiresAt = new Date(Date.parse(write.nowIso) + INVITE_TTL_MS).toISOString();
  const refresh = () =>
    db
      .prepare(
        `UPDATE studio_org_invites SET role = ?, invited_by = ?, created_at = ?, expires_at = ?
         WHERE org_id = ? AND email = ? AND status = 'pending'
           AND ${callerStillAllowedSql(roles)}
           AND (role <> 'owner' OR ${callerStillAllowedSql(owners)}) ${signedIn.sql}
         RETURNING id`,
      )
      .bind(
        write.role,
        write.callerUserId,
        write.nowIso,
        expiresAt,
        write.orgId,
        write.email,
        write.orgId,
        write.callerUserId,
        ...roles,
        write.orgId,
        write.callerUserId,
        ...owners,
        ...signedIn.binds,
      )
      .first<{ id: string }>();
  const refreshed = await refresh();
  if (refreshed) return { id: refreshed.id, createdAt: write.nowIso, expiresAt };
  const id = `inv_${crypto.randomUUID()}`;
  const inserted = await insertWithinLimits(db, env, {
    taker: { person: write.callerUserId, org: write.orgId },
    names: ["invitationsPerPersonPerDay", "invitationsPerOrganizationPerDay"],
    insert: {
      sql: `INSERT OR IGNORE INTO studio_org_invites (id, org_id, email, role, invited_by, status, created_at, expires_at, issued_at)
            SELECT ?, ?, ?, ?, ?, 'pending', ?, ?, ? WHERE ${callerStillAllowedSql(roles)} ${signedIn.sql}`,
      binds: [
        id,
        write.orgId,
        write.email,
        write.role,
        write.callerUserId,
        write.nowIso,
        expiresAt,
        write.nowIso,
        write.orgId,
        write.callerUserId,
        ...roles,
        ...signedIn.binds,
      ],
    },
    uses: [{ kind: "invitation", ref: id, made: { sql: "EXISTS (SELECT 1 FROM studio_org_invites WHERE id = ?)", binds: [id] } }],
  });
  if (inserted.changes > 0) return { id, createdAt: write.nowIso, expiresAt };
  // A pending invite appeared meanwhile, or the caller lost the right: one more refresh decides.
  const again = await refresh();
  return again ? { id: again.id, createdAt: write.nowIso, expiresAt } : inserted.refusal;
}

type InviteAnswerMiss =
  | { status: 404; code: "INVITE_NOT_FOUND"; message: string }
  | { status: 403; code: "INVITE_NEEDS_VERIFIED_EMAIL"; message: string }
  | { status: 409; code: "INVITE_CLOSED" | "INVITE_EXPIRED" | "INVITE_WITHDRAWN" | "INVITE_CHANGED"; message: string };

const INVITE_NOT_FOUND: InviteAnswerMiss = { status: 404, code: "INVITE_NOT_FOUND", message: "No open invite with that id for you" };

/**
 * Why an invite could not be answered by this person: not theirs (or no such invite), no longer open, expired, or (for
 * an accept that names the role it saw) changed to another role meanwhile.
 */
async function explainInviteAnswerMiss(
  db: D1Like,
  inviteId: string,
  email: string,
  nowIso: string,
  expectedRole: StudioOrgRole | null = null,
): Promise<InviteAnswerMiss> {
  const row = await db
    .prepare("SELECT status, expires_at, role FROM studio_org_invites WHERE id = ? AND email = ? LIMIT 1")
    .bind(inviteId, email)
    .first<{ status: string; expires_at: string; role: StudioOrgRole }>();
  if (!row || row.status === "cancelled") return INVITE_NOT_FOUND;
  if (row.status !== "pending") return { status: 409, code: "INVITE_CLOSED", message: "You already answered this invite" };
  if (row.expires_at <= nowIso) return { status: 409, code: "INVITE_EXPIRED", message: "This invite expired; ask for a new one" };
  if (expectedRole !== null && row.role !== expectedRole) {
    return { status: 409, code: "INVITE_CHANGED", message: `This invite changed: it is now for the ${row.role} role; check it and answer again` };
  }
  return {
    status: 409,
    code: "INVITE_WITHDRAWN",
    message: "The person who invited you can no longer add members with this role; ask for a new invite",
  };
}

/**
 * Story 11.16: the invited person accepts, in one batch (one transaction). The invite closes only while it is pending,
 * theirs (by their signed-in email), unexpired, still for the role they saw (`expectedRole`), and its inviter still may
 * make it (an owner, or an admin for a role below owner). The membership is made only if that close happened in this
 * request (someone already a member keeps their role), and so is the cleanup of their personal org, which removes only
 * a truly empty one.
 *
 * Review fix: email ownership is not verified at sign-up, so an owner or admin invite is accepted only by an account
 * whose email is verified or that existed before the invite (someone who signs up for an invited address afterwards
 * cannot take an owner or admin seat with it).
 */
async function acceptOrgInvite(
  db: D1Like,
  answer: { inviteId: string; userId: string; email: string; nowIso: string; expectedRole: StudioOrgRole },
): Promise<{ orgId: string; role: StudioOrgRole; joined: boolean; emailVerified: boolean; accountAfterInvite: boolean | null } | InviteAnswerMiss> {
  const [invite, user] = await Promise.all([
    db
      .prepare("SELECT role, COALESCE(issued_at, created_at) AS issued_at FROM studio_org_invites WHERE id = ? AND email = ? AND status = 'pending' LIMIT 1")
      .bind(answer.inviteId, answer.email)
      .first<{ role: StudioOrgRole; issued_at: string }>(),
    db
      .prepare('SELECT "emailVerified" AS verified, "createdAt" AS created FROM "user" WHERE "id" = ? LIMIT 1')
      .bind(answer.userId)
      .first<{ verified: unknown; created: unknown }>(),
  ]);
  const emailVerified = user?.verified === 1 || user?.verified === true || user?.verified === "1" || user?.verified === "true";
  const createdMs = userCreatedMs(user?.created);
  // Against when the invite was first issued: a re-send or a raised role must not make a newer account "older".
  const inviteMs = invite ? Date.parse(invite.issued_at) : NaN;
  const accountAfterInvite = createdMs === null || Number.isNaN(inviteMs) ? null : createdMs > inviteMs;
  // Gate on the role being accepted: the batch below accepts only that role, and a refresh never moves issued_at, so an
  // account older than the invite as read here stays older.
  if ((answer.expectedRole === "owner" || answer.expectedRole === "admin") && !emailVerified && accountAfterInvite !== false) {
    if (!invite || invite.role !== answer.expectedRole) return explainInviteAnswerMiss(db, answer.inviteId, answer.email, answer.nowIso, answer.expectedRole);
    return {
      status: 403,
      code: "INVITE_NEEDS_VERIFIED_EMAIL",
      message: "An owner or admin invite needs a verified email, or an account that existed before the invite; ask for a new invite",
    };
  }
  const acceptedHere = "AND EXISTS (SELECT 1 FROM studio_org_invites WHERE id = ? AND status = 'accepted' AND responded_by = ? AND responded_at = ?)";
  const [closed, joined] = await db.batch([
    db
      .prepare(
        `UPDATE studio_org_invites SET status = 'accepted', responded_at = ?, responded_by = ?
         WHERE id = ? AND status = 'pending' AND email = ? AND expires_at > ? AND role = ?
           AND EXISTS (
             SELECT 1 FROM studio_org_members m
             WHERE m.org_id = studio_org_invites.org_id AND m.user_id = studio_org_invites.invited_by
               AND (m.role = 'owner' OR (m.role = 'admin' AND studio_org_invites.role <> 'owner'))
               AND NOT ${personSuspendedSql("m.user_id")} AND NOT ${orgSuspendedSql("m.org_id")}
           )`,
      )
      .bind(answer.nowIso, answer.userId, answer.inviteId, answer.email, answer.nowIso, answer.expectedRole),
    db
      .prepare(
        `INSERT INTO studio_org_members (org_id, user_id, role, created_at)
         SELECT org_id, ?, role, ? FROM studio_org_invites
         WHERE id = ? AND status = 'accepted' AND responded_by = ? AND responded_at = ?
         ON CONFLICT(org_id, user_id) DO NOTHING`,
      )
      .bind(answer.userId, answer.nowIso, answer.inviteId, answer.userId, answer.nowIso),
    ...personalOrgCleanupStatements(db, answer.userId, acceptedHere, [answer.inviteId, answer.userId, answer.nowIso]),
  ]);
  if ((closed?.meta.changes ?? 0) === 0) return explainInviteAnswerMiss(db, answer.inviteId, answer.email, answer.nowIso, answer.expectedRole);
  const row = await db
    .prepare("SELECT org_id, role FROM studio_org_invites WHERE id = ? LIMIT 1")
    .bind(answer.inviteId)
    .first<{ org_id: string; role: StudioOrgRole }>();
  return { orgId: row?.org_id ?? "", role: row?.role ?? "viewer", joined: (joined?.meta.changes ?? 0) > 0, emailVerified, accountAfterInvite };
}

/**
 * The statements that remove a user's personal org, but only one that is truly empty: nobody else in it, no pending
 * invite, no suspension (story 16.7), no project, agent token, vault secret, Cloudflare token, connection or connected project (story 11.16
 * review). The conditions are in the DELETE itself, so the check and the delete are one step; the members go only once
 * the org is gone. `extra` adds a further condition (bound by `extraBinds`), such as "the invite was accepted in this
 * request" inside the accept batch.
 */
function personalOrgCleanupStatements(db: D1Like, userId: string, extra = "", extraBinds: unknown[] = []) {
  const holds = (table: string) => `NOT EXISTS (SELECT 1 FROM ${table} WHERE org_id = studio_orgs.id)`;
  return [
    db
      .prepare(
        `DELETE FROM studio_orgs
         WHERE id = ${PERSONAL_ORG_ID}
           AND NOT EXISTS (SELECT 1 FROM studio_org_members WHERE org_id = studio_orgs.id AND user_id <> ?)
           AND NOT EXISTS (SELECT 1 FROM studio_org_invites WHERE org_id = studio_orgs.id AND status = 'pending')
           AND ${holds("projects")} AND ${holds("studio_mcp_tokens")} AND ${holds("studio_secret_vault")}
           AND ${holds("deploy_tokens")} AND ${holds("studio_connections_metadata")} AND ${holds("connected_projects")}
           AND ${holds("studio_oauth_clients")} AND NOT ${orgSuspendedSql("studio_orgs.id")}
           ${extra}`,
      )
      .bind(userId, userId, ...extraBinds),
    db
      .prepare(
        `DELETE FROM studio_org_members WHERE org_id = ${PERSONAL_ORG_ID} AND NOT EXISTS (SELECT 1 FROM studio_orgs WHERE id = studio_org_members.org_id)`,
      )
      .bind(userId),
  ];
}

/** A user row's createdAt as epoch ms, whatever form it was stored in (ISO text, SQLite datetime, or a number). */
function userCreatedMs(value: unknown): number | null {
  if (typeof value === "number") return value < 1e12 ? value * 1000 : value;
  if (typeof value !== "string" || value === "") return null;
  if (/^\d+$/.test(value)) return userCreatedMs(Number(value));
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(value) ? `${value.replace(" ", "T")}Z` : value);
  return Number.isNaN(ms) ? null : ms;
}

// Story 0.21 (threat model audit 18 / B16): the custom login and signup call auth.api.* directly, which skips Better
// Auth's own limiter, so they get the shared SDK limiter with the same buckets and numbers as the core-auth brick.
// Counters live in STUDIO_DB's px_rate_limits; the schema step runs first so a fresh database has the table. Auth rules
// fail closed: a limiter that cannot count answers 503. Operators tune the numbers with PX_RATE_LIMITS.
export const STUDIO_AUTH_RATE_LIMITS = {
  loginIp: { bucket: "auth-login-ip", limit: 20, windowSeconds: 600, key: "ip", failClosed: true },
  loginAccount: { bucket: "auth-login-account", limit: 10, windowSeconds: 600, key: "field:email", failClosed: true },
  signupIp: { bucket: "auth-signup-ip", limit: 5, windowSeconds: 3600, key: "ip", failClosed: true },
} satisfies Record<string, RateLimitRule>;
export const studioDb = {
  db: (env: Record<string, unknown>) => env.STUDIO_DB as D1Like | undefined,
  secret: (env: Record<string, unknown>) => env.BETTER_AUTH_SECRET as string | undefined,
};

type MemberOrgRow = { id: string; slug: string; name: string; role: StudioOrgRole; created_at: string; suspended: number };

/** A person's organizations as Studio lists them: those they can work in, and apart from them the suspended ones, if any. */
function memberOrgsAnswer(env: StudioApiEnv, rows: readonly MemberOrgRow[]) {
  const suspendedOrgs = rows.filter((r) => Number(r.suspended) === 1).map(({ id, name }) => ({ id, name }));
  const orgs = rows.filter((r) => Number(r.suspended) !== 1).map((r) => ({ id: r.id, slug: r.slug, name: r.name, role: r.role, createdAt: r.created_at }));
  return { orgs, ...(suspendedOrgs.length > 0 ? { suspendedOrgs, ...suspendedNote(env).suspended } : {}) };
}

export interface StudioAuthAndOrgRoutesOptions {
  /** The hosted sandbox platform of a project, whose sandboxes go when the project's state is purged. */
  sandboxPlatformFor?: (env: StudioApiEnv, project: string) => { destroySandbox(dispatchNamespace: string, sandboxId: string): unknown };
}

export function createStudioAuthAndOrgRoutes(routeOptions: StudioAuthAndOrgRoutesOptions = {}): Hono<{ Bindings: StudioApiEnv }> {
  const purgeOptionsFor = (env: StudioApiEnv): Omit<PurgeProjectStateOptions, "claimedByOrgId"> => {
    const platformFor = routeOptions.sandboxPlatformFor;
    return platformFor ? { sandboxPlatformFor: (project: string) => platformFor(env, project) } : {};
  };
  const router = new Hono<{ Bindings: StudioApiEnv }>();
  const ensureSchema = async (c: { env: StudioApiEnv }, next: () => Promise<void>) => {
    await ensureStudioD1Schema(c.env.STUDIO_DB);
    await next();
  };

  /** Whether a request is a suspended person's, where the read below found out. */
  const fromSuspended = new WeakMap<Request, boolean>();
  router.use(
    "/api/auth/*",
    closeSocketsOfEndedSessions(async (env, request) => {
      const { user, suspended } = await resolveStudioAuthSession(env, request);
      fromSuspended.set(request, Boolean(suspended));
      return user?.id ?? null;
    }),
  );
  // Story 16.7: a suspended person reads and changes nothing about their account either (sessions, password, linked sign-ins).
  // Studio's own pages read none of these with GET, so its requests make no read more.
  router.use("/api/auth/*", async (c, next) => {
    if (AUTH_WHILE_SUSPENDED.test(c.req.path)) return next();
    const suspended = fromSuspended.get(c.req.raw) ?? Boolean((await resolveStudioAuthSession(c.env, c.req.raw)).suspended);
    return suspended ? c.json({ error: accountSuspended(c.env) }, 401) : next();
  });

  router.post("/api/auth/signup", ensureSchema, rateLimit(STUDIO_AUTH_RATE_LIMITS.signupIp, studioDb), async (c) => {
    const parsed = SignupBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: { code: "INVALID_SIGNUP", issues: parsed.error.issues } }, 400);
    }

    const auth = createStudioBetterAuth(c.env, c.req.url);
    const displayName = parsed.data.displayName ?? parsed.data.name ?? parsed.data.email.split("@")[0] ?? "User";
    const res = await auth.api
      .signUpEmail({
        body: {
          email: parsed.data.email,
          password: parsed.data.password,
          name: displayName,
        },
        headers: c.req.raw.headers,
        asResponse: true,
      })
      .catch(signUpRefusal);

    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as {
        message?: string;
        code?: string;
      };
      const isDuplicate =
        res.status === 422 ||
        res.status === 409 ||
        errBody.code === "USER_ALREADY_EXISTS" ||
        errBody.code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL" ||
        (errBody.message ?? "").toLowerCase().includes("already exists");
      return c.json({ error: { code: errBody.code ?? "SIGNUP_FAILED", message: errBody.message ?? "sign-up failed" } }, isDuplicate ? 409 : 400);
    }

    copyAuthHeaders(res.headers, (k, v) => c.header(k, v));
    const data = (await res.json()) as {
      token: string;
      user: { id: string; email: string; name: string };
    };
    await ensurePersonalDefaultOrg(c.env.STUDIO_DB, data.user.id, data.user.name || data.user.email);
    const expiresAt = new Date(Date.now() + 86400 * 1000).toISOString();
    return c.json(
      {
        token: data.token,
        user: {
          id: data.user.id,
          email: data.user.email,
          name: data.user.name,
          displayName: data.user.name,
        },
        session: {
          token: data.token,
          expiresAt,
        },
      },
      201,
    );
  });

  router.post(
    "/api/auth/login",
    ensureSchema,
    rateLimit(STUDIO_AUTH_RATE_LIMITS.loginIp, studioDb),
    rateLimit(STUDIO_AUTH_RATE_LIMITS.loginAccount, studioDb),
    async (c) => {
      const parsed = LoginBodySchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: { code: "INVALID_LOGIN", issues: parsed.error.issues } }, 400);
      }

      const auth = createStudioBetterAuth(c.env, c.req.url);
      const res = await auth.api.signInEmail({
        body: {
          email: parsed.data.email,
          password: parsed.data.password,
        },
        headers: c.req.raw.headers,
        asResponse: true,
      });

      if (!res.ok) {
        return c.json({ error: { code: "INVALID_CREDENTIALS", message: "Invalid email or password" } }, 401);
      }

      copyAuthHeaders(res.headers, (k, v) => c.header(k, v));
      const data = (await res.json()) as {
        token: string;
        user: { id: string; email: string; name: string };
      };
      await ensurePersonalDefaultOrg(c.env.STUDIO_DB, data.user.id, data.user.name || data.user.email);
      const expiresAt = new Date(Date.now() + 86400 * 1000).toISOString();
      return c.json({
        token: data.token,
        user: {
          id: data.user.id,
          email: data.user.email,
          name: data.user.name,
          displayName: data.user.name,
        },
        session: {
          token: data.token,
          expiresAt,
        },
      });
    },
  );

  router.post("/api/auth/logout", async (c) => {
    await ensureStudioD1Schema(c.env.STUDIO_DB);
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok && !resolved.suspendedPerson) {
      return c.json({ error: resolved.error }, 401);
    }

    const { headers, presentedCredentials } = normalizeStudioAuthHeaders(c.req.raw.headers);
    if (presentedCredentials) {
      const auth = createStudioBetterAuth(c.env, c.req.url);
      const res = await auth.api.signOut({ headers, asResponse: true }).catch(() => null);
      if (res) {
        copyAuthHeaders(res.headers, (k, v) => c.header(k, v));
      }
    }
    return c.json({ ok: true });
  });

  // Public: which providers the sign-in page offers. Their names only.
  router.get("/api/auth/methods", (c) => c.json({ social: Object.keys(githubSignIn(c.env)), ...signUpNeeds(c.env), ...passwordHelp(c.env) }));

  router.get("/api/auth/me", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok && resolved.suspendedPerson) {
      const { userId: id, email, displayName, sessionId } = resolved.suspendedPerson;
      return c.json({ user: { id, email, name: displayName ?? email, displayName, ...suspendedNote(c.env) }, session: { id: sessionId }, orgs: [] });
    }
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }
    if (resolved.caller.kind === "mcp_token") {
      return c.json({
        user: {
          id: resolved.caller.userId,
          orgId: resolved.caller.orgId,
          role: resolved.caller.orgRole,
        },
        agent: {
          tokenId: resolved.caller.tokenId,
          clientName: resolved.caller.clientName,
          scopes: resolved.caller.scopes,
        },
      });
    }
    const { userId, displayName, email } = resolved.caller;
    const listOrgs = () =>
      c.env.STUDIO_DB.prepare(
        `SELECT o.id, o.slug, o.name, m.role, o.created_at, ${orgSuspendedSql("o.id")} AS suspended
         FROM studio_orgs o
         JOIN studio_org_members m ON m.org_id = o.id
         WHERE m.user_id = ?
         ORDER BY o.created_at ASC`,
      )
        .bind(userId)
        .all<MemberOrgRow>();
    let orgsResult = await listOrgs();
    if ((orgsResult.results ?? []).every((r) => Number(r.suspended) === 1)) {
      await ensurePersonalDefaultOrg(c.env.STUDIO_DB, userId, displayName ?? email);
      orgsResult = await listOrgs();
    }

    return c.json({
      user: {
        id: resolved.caller.userId,
        email: resolved.caller.email,
        name: resolved.caller.displayName ?? resolved.caller.email,
        displayName: resolved.caller.displayName,
        ...(await confirmEmailNote(c.env, userId)),
        ...(await termsNote(c.env, userId)),
      },
      session: {
        id: resolved.caller.sessionId,
      },
      ...memberOrgsAnswer(c.env, orgsResult.results ?? []),
    });
  });

  // Better Auth's own email sign-in and sign-up (served by the catch-all below) share the custom routes' buckets, so
  // both entry points count against the same email and IP. These only count; the request goes on to the catch-all.
  router.post(
    "/api/auth/sign-in/email",
    ensureSchema,
    rateLimit(STUDIO_AUTH_RATE_LIMITS.loginIp, studioDb),
    rateLimit(STUDIO_AUTH_RATE_LIMITS.loginAccount, studioDb),
  );
  router.post("/api/auth/sign-up/email", ensureSchema, rateLimit(STUDIO_AUTH_RATE_LIMITS.signupIp, studioDb));

  router.all("/api/auth/*", async (c) => {
    await ensureStudioD1Schema(c.env.STUDIO_DB);
    const auth = createStudioBetterAuth(c.env, c.req.url, 86400, c.req.raw.headers);
    const { headers } = normalizeStudioAuthHeaders(c.req.raw.headers);
    const rawBody = c.req.method === "GET" || c.req.method === "HEAD" ? undefined : await c.req.raw.arrayBuffer();
    const req = new Request(c.req.url, {
      method: c.req.method,
      headers,
      body: rawBody && rawBody.byteLength > 0 ? rawBody : undefined,
    });
    const res = await auth.handler(req);
    if (res.ok && c.req.path.includes("sign-up")) {
      const body = (await res
        .clone()
        .json()
        .catch(() => null)) as {
        user?: { id?: string; name?: string; email?: string };
      } | null;
      if (body?.user?.id) {
        await ensurePersonalDefaultOrg(c.env.STUDIO_DB, body.user.id, body.user.name || body.user.email);
      }
    }
    return res;
  });

  // --- Organization & Membership & Scoped MCP Token Routes (/api/orgs) ---

  router.post("/api/orgs", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }
    if (resolved.caller.kind !== "session") {
      return c.json({ error: { code: "FORBIDDEN_ROLE", message: "Only human sessions can create organizations" } }, 403);
    }

    const parsed = CreateOrgBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: { code: "INVALID_ORG", issues: parsed.error.issues } }, 400);
    }

    const db = c.env.STUDIO_DB;
    const orgId = `org_${crypto.randomUUID()}`;
    const slug = parsed.data.slug ?? slugifyOrgName(parsed.data.name);
    const nowIso = new Date().toISOString();

    const existingSlug = await db.prepare("SELECT id FROM studio_orgs WHERE slug = ? LIMIT 1").bind(slug).first<{ id: string }>();
    if (existingSlug) {
      return c.json({ error: { code: "ORG_SLUG_EXISTS", message: `Organization slug "${slug}" already exists` } }, 409);
    }

    // The new org and the cleanup of an empty personal org are one batch: if the insert fails (a slug race) or a usage
    // limit refuses it, nothing is removed.
    const { userId } = resolved.caller;
    const limited = await writeOrganization(c.env, { id: orgId, slug, name: parsed.data.name, ownerId: userId, nowIso }, (extra, binds) =>
      personalOrgCleanupStatements(db, userId, extra, binds),
    );
    if (limited) return c.json({ error: limited.error }, limited.status);

    await recordStudioAuditLog(db, {
      orgId,
      actorType: "human",
      actorId: resolved.caller.userId,
      action: "org.create",
      status: "succeeded",
      details: { slug, name: parsed.data.name },
    });

    const orgPayload = {
      id: orgId,
      slug,
      name: parsed.data.name,
      role: "owner" as const,
      createdAt: nowIso,
    };

    return c.json({ org: orgPayload, ...orgPayload }, 201);
  });

  router.get("/api/orgs", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const db = c.env.STUDIO_DB;
    if (resolved.caller.kind === "session") {
      await ensurePersonalDefaultOrg(db, resolved.caller.userId, resolved.caller.displayName ?? resolved.caller.email);
    }
    const rows = await db
      .prepare(
        `SELECT o.id, o.slug, o.name, m.role, o.created_at, ${orgSuspendedSql("o.id")} AS suspended
         FROM studio_orgs o
         JOIN studio_org_members m ON m.org_id = o.id
         WHERE m.user_id = ?
         ORDER BY o.created_at ASC`,
      )
      .bind(resolved.caller.userId)
      .all<MemberOrgRow>();

    // An MCP token sees only the org it is bound to, never its owner's other orgs.
    const tokenOrgId = resolved.caller.kind === "mcp_token" ? resolved.caller.orgId : null;
    return c.json(
      memberOrgsAnswer(
        c.env,
        (rows.results ?? []).filter((row) => tokenOrgId === null || row.id === tokenOrgId),
      ),
      200,
    );
  });

  router.get("/api/orgs/:orgId", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const tokenRefusal = refuseMcpTokenOnOrgRoute(resolved.caller);
    if (tokenRefusal) {
      return c.json({ error: tokenRefusal }, 403);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;

    const memberRow = await db
      .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
      .bind(orgId, resolved.caller.userId)
      .first<{ role: StudioOrgRole }>();

    if (!memberRow) {
      return c.json({ error: { code: "FORBIDDEN_ORG", message: "Caller is not a member of this organization" } }, 403);
    }

    const orgRow = await db
      .prepare("SELECT id, slug, name, created_at FROM studio_orgs WHERE id = ? LIMIT 1")
      .bind(orgId)
      .first<{ id: string; slug: string; name: string; created_at: string }>();

    if (!orgRow) {
      return c.json({ error: { code: "ORG_NOT_FOUND", message: "Organization not found" } }, 404);
    }

    const membersRes = await db
      .prepare("SELECT org_id, user_id, role, created_at FROM studio_org_members WHERE org_id = ? ORDER BY created_at ASC")
      .bind(orgId)
      .all<{ org_id: string; user_id: string; role: StudioOrgRole; created_at: string }>();

    const projectsRes = await db
      .prepare("SELECT project_id, org_id, current_revision, semantic_hash, updated_at, display_name FROM projects WHERE org_id = ? ORDER BY project_id ASC")
      .bind(orgId)
      .all<{
        project_id: string;
        org_id: string;
        current_revision: number;
        semantic_hash: string;
        updated_at: string;
        display_name: string | null;
      }>();

    return c.json({
      org: {
        id: orgRow.id,
        slug: orgRow.slug,
        name: orgRow.name,
        role: memberRow.role,
        createdAt: orgRow.created_at,
      },
      members: (membersRes.results ?? []).map((m) => ({
        orgId: m.org_id,
        userId: m.user_id,
        role: m.role,
        createdAt: m.created_at,
      })),
      projects: (projectsRes.results ?? []).map((p) => ({
        project: p.project_id,
        orgId: p.org_id,
        revision: Number(p.current_revision),
        semanticHash: p.semantic_hash,
        updatedAt: p.updated_at,
        displayName: p.display_name ?? null,
      })),
    });
  });

  // Story 11.15: the members routes refuse an MCP token whatever its scopes. The refusal is audited in the token's own org,
  // never in an org the caller named.
  const refuseTokenOnMembersRoute = async (
    db: D1Like,
    caller: StudioCaller,
    action: string,
    requestedOrgId: string,
    targetUserId: string | null,
    request: Request,
  ): Promise<{ code: string; message: string } | null> => {
    const refusal = refuseMcpTokenOnOrgRoute(caller);
    if (refusal && caller.kind === "mcp_token") {
      await recordStudioAuditLog(db, {
        orgId: caller.orgId,
        actorType: caller.author.type,
        actorId: caller.author.id,
        action,
        status: "forbidden",
        targetRef: targetUserId,
        details: {
          code: "FORBIDDEN_TOKEN_CALLER",
          tokenId: caller.tokenId,
          requestedOrgId: ORG_ID_PATTERN.test(requestedOrgId) ? requestedOrgId : null,
          targetUserId,
        },
        request,
      });
    }
    return refusal;
  };

  // Story 11.15: a refused member change, audited unless the member simply is not there (404).
  const auditMemberRefusal = async (
    db: D1Like,
    caller: StudioCaller,
    orgId: string,
    action: string,
    targetUserId: string,
    refusal: MemberChangeRefusal,
    details: Record<string, unknown>,
    request: Request,
  ): Promise<void> => {
    if (refusal.status === 404) return;
    await recordStudioAuditLog(db, {
      orgId,
      actorType: caller.author.type,
      actorId: caller.author.id,
      action,
      status: refusal.status === 403 ? "forbidden" : "refused",
      targetRef: targetUserId,
      details: { code: refusal.code, targetUserId, ...details },
      request,
    });
  };

  // Story 11.15: a members request whose body is not valid, audited without the body (it may hold an email).
  const auditMemberBodyRefusal = async (
    db: D1Like,
    caller: StudioCaller,
    orgId: string,
    action: string,
    code: string,
    targetUserId: string | null,
    request: Request,
  ): Promise<void> => {
    await recordStudioAuditLog(db, {
      orgId,
      actorType: caller.author.type,
      actorId: caller.author.id,
      action,
      status: "validation_failed",
      targetRef: targetUserId,
      details: { code, targetUserId },
      request,
    });
  };

  // Story 11.15 (R13): the org's members for Settings. Any member sees names and roles; only owners and admins see emails
  // (epic decision 2026-12-09: members list privacy).
  router.get("/api/orgs/:orgId/members", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;

    const tokenRefusal = await refuseTokenOnMembersRoute(db, resolved.caller, "org.member.list", orgId, null, c.req.raw);
    if (tokenRefusal) {
      return c.json({ error: tokenRefusal }, 403);
    }

    const orgIdValid = ORG_ID_PATTERN.test(orgId);
    const callerMember = orgIdValid
      ? await db
          .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
          .bind(orgId, resolved.caller.userId)
          .first<{ role: StudioOrgRole }>()
      : null;
    if (!callerMember) {
      if (orgIdValid) {
        await recordStudioAuditLog(db, {
          orgId,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "org.member.list",
          status: "forbidden",
          details: { code: "FORBIDDEN_ORG" },
          request: c.req.raw,
        });
      }
      return c.json({ error: { code: "FORBIDDEN_ORG", message: "Caller is not a member of this organization" } }, 403);
    }

    // The email column is read only for a caller who may see it.
    const showEmail = canManageOrg(callerMember.role);
    const rows = await db
      .prepare(
        `SELECT m.user_id, m.role, m.created_at, u."name" AS name, ${showEmail ? 'u."email"' : "NULL"} AS email
         FROM studio_org_members m
         LEFT JOIN "user" u ON u."id" = m.user_id
         WHERE m.org_id = ?
         ORDER BY m.created_at ASC, m.user_id ASC`,
      )
      .bind(orgId)
      .all<{ user_id: string; role: StudioOrgRole; created_at: string; name: string | null; email: string | null }>();

    const members = (rows.results ?? []).map((row) => ({
      userId: row.user_id,
      name: row.name,
      ...(showEmail ? { email: row.email } : {}),
      role: row.role,
      joinedAt: row.created_at,
    }));
    if (!showEmail) {
      return c.json({ members }, 200);
    }
    // Story 11.16: owners and admins also see the open invites, as the email that was typed (no account is looked up).
    const inviteRows = await db
      .prepare(
        `SELECT i.id, i.email, i.role, i.created_at, i.expires_at, i.invited_by, u."name" AS invited_by_name
         FROM studio_org_invites i
         LEFT JOIN "user" u ON u."id" = i.invited_by
         WHERE i.org_id = ? AND i.status = 'pending' AND i.expires_at > ?
         ORDER BY i.created_at ASC, i.id ASC`,
      )
      .bind(orgId, new Date().toISOString())
      .all<{ id: string; email: string; role: StudioOrgRole; created_at: string; expires_at: string; invited_by: string; invited_by_name: string | null }>();
    const invites = (inviteRows.results ?? []).map((row) => ({
      id: row.id,
      email: row.email,
      role: row.role,
      invitedBy: { userId: row.invited_by, name: row.invited_by_name },
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    }));
    return c.json({ members, invites }, 200);
  });

  router.post("/api/orgs/:orgId/members", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;

    const tokenRefusal = await refuseTokenOnMembersRoute(db, resolved.caller, "org.member.add", orgId, null, c.req.raw);
    if (tokenRefusal) {
      return c.json({ error: tokenRefusal }, 403);
    }

    const callerMember = await db
      .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
      .bind(orgId, resolved.caller.userId)
      .first<{ role: StudioOrgRole }>();

    // Read once; a refused caller's audit row names the target only by a well-formed user id (never an email).
    const rawBody: unknown = await c.req.json().catch(() => null);
    const bodyUserId = (rawBody as { userId?: unknown } | null)?.userId;
    const auditBodyUserId = typeof bodyUserId === "string" && MEMBER_USER_ID_PATTERN.test(bodyUserId) ? bodyUserId : null;

    if (!callerMember || !canManageOrg(callerMember.role)) {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.member.add",
        status: "forbidden",
        targetRef: auditBodyUserId,
        details: { code: "FORBIDDEN_ROLE", targetUserId: auditBodyUserId, callerRole: callerMember?.role ?? null },
        request: c.req.raw,
      });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_ROLE",
            message: "Only owner or admin can manage organization members",
          },
        },
        403,
      );
    }

    const parsed = UpsertMemberBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      await auditMemberBodyRefusal(db, resolved.caller, orgId, "org.member.add", "INVALID_MEMBER", auditBodyUserId, c.req.raw);
      return c.json({ error: { code: "INVALID_MEMBER", issues: parsed.error.issues } }, 400);
    }

    // Story 11.16: the target is a current member (by id, or by the email of a member, which owners and admins already
    // see in the list). Anyone else is invited by email and joins only by accepting, so the answer never says whether an
    // email is registered, and nobody's name or personal org is touched before they agree.
    const inviteEmail = parsed.data.email ? normalizeInviteEmail(parsed.data.email) : null;
    const existing = parsed.data.userId
      ? await db
          .prepare("SELECT user_id, role, created_at FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
          .bind(orgId, parsed.data.userId)
          .first<{ user_id: string; role: StudioOrgRole; created_at: string }>()
      : inviteEmail
        ? await db
            .prepare(
              `SELECT m.user_id, m.role, m.created_at FROM studio_org_members m
               JOIN "user" u ON u."id" = m.user_id
               WHERE m.org_id = ? AND lower(u."email") = ? LIMIT 1`,
            )
            .bind(orgId, inviteEmail)
            .first<{ user_id: string; role: StudioOrgRole; created_at: string }>()
        : null;
    if (!existing && !inviteEmail) {
      return c.json({ error: { code: "MEMBER_NOT_FOUND", message: "Target user is not a member of this organization; invite people by email" } }, 404);
    }
    const targetUserId = existing?.user_id ?? null;

    const normalizedRole = normalizeOrgRole(parsed.data.role);
    if (normalizedRole === "owner" && callerMember.role !== "owner") {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: existing ? "org.member.add" : "org.member.invite",
        status: "forbidden",
        targetRef: targetUserId,
        details: {
          code: "FORBIDDEN_ROLE",
          targetUserId,
          ...(existing ? {} : { email: inviteEmail }),
          requestedRole: normalizedRole,
          callerRole: callerMember.role,
        },
        request: c.req.raw,
      });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_ROLE",
            message: "Only an organization owner can assign the owner role",
          },
        },
        403,
      );
    }

    // Story 11.15: adding someone who is already a member changes their role, so it takes the role change's guards (only an
    // owner touches an owner; never the last owner).
    if (existing && targetUserId) {
      const refusal =
        (await memberChangeRefusal(db, orgId, callerMember.role, existing.role, normalizedRole)) ??
        (existing.role === normalizedRole
          ? null
          : (
              await writeMemberRole(db, {
                orgId,
                userId: targetUserId,
                expectedRole: existing.role,
                newRole: normalizedRole,
                callerUserId: resolved.caller.userId,
                ...sessionOf(resolved.caller),
              })
            ).refusal);
      if (refusal) {
        await auditMemberRefusal(
          db,
          resolved.caller,
          orgId,
          "org.member.add",
          targetUserId,
          refusal,
          { currentRole: existing.role, requestedRole: normalizedRole, callerRole: callerMember.role },
          c.req.raw,
        );
        return c.json({ error: { code: refusal.code, message: refusal.message } }, refusal.status);
      }
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.member.add",
        status: "succeeded",
        targetRef: targetUserId,
        details: { targetUserId, role: normalizedRole, previousRole: existing.role },
        request: c.req.raw,
      });
      const existingPayload = { orgId, userId: targetUserId, role: normalizedRole, createdAt: existing.created_at };
      return c.json({ member: existingPayload, ...existingPayload }, 201);
    }

    // Story 11.16: everyone else gets a pending invite, the same answer whether or not the email has an account. The
    // audit names the email typed, never a user it may belong to.
    const email = inviteEmail as string;
    const invite = await writeOrgInvite(
      db,
      { orgId, email, role: normalizedRole, callerUserId: resolved.caller.userId, nowIso: new Date().toISOString(), ...sessionOf(resolved.caller) },
      c.env,
    );
    if (invite && "error" in invite) return c.json({ error: invite.error }, invite.status);
    if (!invite) {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.member.invite",
        status: "forbidden",
        details: { code: "FORBIDDEN_ROLE", email, requestedRole: normalizedRole, callerRole: callerMember.role, changedDuringRequest: true },
        request: c.req.raw,
      });
      return c.json({ error: { code: "FORBIDDEN_ROLE", message: "Your role in this organization changed; you can no longer make this invite" } }, 403);
    }
    await recordStudioAuditLog(db, {
      orgId,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "org.member.invite",
      status: "succeeded",
      targetRef: invite.id,
      details: { inviteId: invite.id, email, role: normalizedRole },
      request: c.req.raw,
    });
    return c.json({ invite: { id: invite.id, email, role: normalizedRole, status: "pending", createdAt: invite.createdAt, expiresAt: invite.expiresAt } }, 202);
  });

  // Story 11.16: an owner or admin cancels an open invite (only an owner cancels an invite to be an owner). Cancelling one
  // already cancelled answers the same; one already answered is closed.
  router.delete("/api/orgs/:orgId/invites/:inviteId", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }
    const orgId = c.req.param("orgId");
    const inviteId = c.req.param("inviteId");
    const db = c.env.STUDIO_DB;
    const inviteIdValid = INVITE_ID_PATTERN.test(inviteId);
    const auditInviteId = inviteIdValid ? inviteId : null;

    const tokenRefusal = await refuseTokenOnMembersRoute(db, resolved.caller, "org.member.invite_cancel", orgId, null, c.req.raw);
    if (tokenRefusal) {
      return c.json({ error: tokenRefusal }, 403);
    }
    const callerMember = await db
      .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
      .bind(orgId, resolved.caller.userId)
      .first<{ role: StudioOrgRole }>();
    if (!callerMember || !canManageOrg(callerMember.role)) {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.member.invite_cancel",
        status: "forbidden",
        targetRef: auditInviteId,
        details: { code: "FORBIDDEN_ROLE", inviteId: auditInviteId, callerRole: callerMember?.role ?? null },
        request: c.req.raw,
      });
      return c.json({ error: { code: "FORBIDDEN_ROLE", message: "Only owner or admin can manage organization members" } }, 403);
    }
    const notFound = { error: { code: "INVITE_NOT_FOUND", message: "No invite with that id in this organization" } };
    if (!inviteIdValid) {
      return c.json(notFound, 404);
    }
    const invite = await db
      .prepare("SELECT role, email, status FROM studio_org_invites WHERE id = ? AND org_id = ? LIMIT 1")
      .bind(inviteId, orgId)
      .first<{ role: StudioOrgRole; email: string; status: string }>();
    if (!invite) {
      return c.json(notFound, 404);
    }
    const roles = inviteCallerRoles(invite.role);
    const nowIso = new Date().toISOString();
    const res = await db
      .prepare(
        `UPDATE studio_org_invites SET status = 'cancelled', responded_at = ?, responded_by = ?
         WHERE id = ? AND org_id = ? AND status = 'pending' AND role = ? AND ${callerStillAllowedSql(roles)}`,
      )
      .bind(nowIso, resolved.caller.userId, inviteId, orgId, invite.role, orgId, resolved.caller.userId, ...roles)
      .run();
    if (res.meta.changes === 0) {
      const now = await db
        .prepare("SELECT status, role FROM studio_org_invites WHERE id = ? AND org_id = ? LIMIT 1")
        .bind(inviteId, orgId)
        .first<{ status: string; role: StudioOrgRole }>();
      if (now?.status === "cancelled") {
        return c.json({ ok: true, id: inviteId, status: "cancelled" }, 200);
      }
      if (now && now.status !== "pending") {
        return c.json({ error: { code: "INVITE_CLOSED", message: "This invite was already answered" } }, 409);
      }
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.member.invite_cancel",
        status: "forbidden",
        targetRef: inviteId,
        details: { code: "FORBIDDEN_ROLE", inviteId, email: invite.email, inviteRole: now?.role ?? invite.role, callerRole: callerMember.role },
        request: c.req.raw,
      });
      return c.json({ error: { code: "FORBIDDEN_ROLE", message: "Only an organization owner can cancel an invite to be an owner" } }, 403);
    }
    await recordStudioAuditLog(db, {
      orgId,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "org.member.invite_cancel",
      status: "succeeded",
      targetRef: inviteId,
      details: { inviteId, email: invite.email, role: invite.role },
      request: c.req.raw,
    });
    return c.json({ ok: true, id: inviteId, status: "cancelled" }, 200);
  });

  // Story 11.16: the signed-in person's own open invites (by their account's email), with the org and who invited them.
  // Human sessions only: a token never answers an invite.
  const refuseTokenOnMyInvites = (caller: StudioCaller) =>
    caller.kind === "session" ? null : { code: "FORBIDDEN_TOKEN_CALLER", message: "MCP tokens cannot see or answer invites; sign in to Studio" };

  router.get("/api/me/invites", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }
    const refusal = refuseTokenOnMyInvites(resolved.caller);
    if (refusal || resolved.caller.kind !== "session") {
      return c.json({ error: refusal }, 403);
    }
    const db = c.env.STUDIO_DB;
    const rows = await db
      .prepare(
        `SELECT i.id, i.org_id, o.name AS org_name, i.role, i.created_at, i.expires_at, u."name" AS invited_by_name
         FROM studio_org_invites i
         JOIN studio_orgs o ON o.id = i.org_id
         LEFT JOIN "user" u ON u."id" = i.invited_by
         WHERE i.email = ? AND i.status = 'pending' AND i.expires_at > ?
           AND NOT ${personSuspendedSql("i.invited_by")} AND NOT ${orgSuspendedSql("i.org_id")}
           AND NOT EXISTS (SELECT 1 FROM studio_org_members m WHERE m.org_id = i.org_id AND m.user_id = ?)
         ORDER BY i.created_at ASC, i.id ASC`,
      )
      .bind(normalizeInviteEmail(resolved.caller.email), new Date().toISOString(), resolved.caller.userId)
      .all<{ id: string; org_id: string; org_name: string; role: StudioOrgRole; created_at: string; expires_at: string; invited_by_name: string | null }>();
    const invites = (rows.results ?? []).map((row) => ({
      id: row.id,
      orgId: row.org_id,
      orgName: row.org_name,
      role: row.role,
      invitedByName: row.invited_by_name,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    }));
    return c.json({ invites }, 200);
  });

  // Story 11.16: accept an invite. The membership is made with the invite's role, and only then is the person's unused
  // personal org cleaned up.
  router.post("/api/me/invites/:inviteId/accept", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }
    const refusal = refuseTokenOnMyInvites(resolved.caller);
    if (refusal || resolved.caller.kind !== "session") {
      return c.json({ error: refusal }, 403);
    }
    const inviteId = c.req.param("inviteId");
    if (!INVITE_ID_PATTERN.test(inviteId)) {
      return c.json({ error: { code: INVITE_NOT_FOUND.code, message: INVITE_NOT_FOUND.message } }, 404);
    }
    const parsed = AcceptInviteBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: { code: "INVALID_INVITE_ANSWER", message: "Say which role you are accepting (expectedRole)", issues: parsed.error.issues } }, 400);
    }
    const db = c.env.STUDIO_DB;
    const nowIso = new Date().toISOString();
    const result = await acceptOrgInvite(db, {
      inviteId,
      userId: resolved.caller.userId,
      email: normalizeInviteEmail(resolved.caller.email),
      nowIso,
      expectedRole: parsed.data.expectedRole,
    });
    if ("status" in result) {
      return c.json({ error: { code: result.code, message: result.message } }, result.status);
    }
    await recordStudioAuditLog(db, {
      orgId: result.orgId,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "org.member.invite_accept",
      status: "succeeded",
      targetRef: inviteId,
      details: {
        inviteId,
        userId: resolved.caller.userId,
        role: result.role,
        joined: result.joined,
        emailVerified: result.emailVerified,
        accountCreatedAfterInvite: result.accountAfterInvite,
      },
      request: c.req.raw,
    });
    const member = await db
      .prepare("SELECT role, created_at FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
      .bind(result.orgId, resolved.caller.userId)
      .first<{ role: StudioOrgRole; created_at: string }>();
    return c.json(
      { member: { orgId: result.orgId, userId: resolved.caller.userId, role: member?.role ?? result.role, joinedAt: member?.created_at ?? nowIso } },
      200,
    );
  });

  router.post("/api/me/invites/:inviteId/decline", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }
    const refusal = refuseTokenOnMyInvites(resolved.caller);
    if (refusal || resolved.caller.kind !== "session") {
      return c.json({ error: refusal }, 403);
    }
    const inviteId = c.req.param("inviteId");
    if (!INVITE_ID_PATTERN.test(inviteId)) {
      return c.json({ error: { code: INVITE_NOT_FOUND.code, message: INVITE_NOT_FOUND.message } }, 404);
    }
    const db = c.env.STUDIO_DB;
    const nowIso = new Date().toISOString();
    const email = normalizeInviteEmail(resolved.caller.email);
    const declined = await db
      .prepare(
        `UPDATE studio_org_invites SET status = 'declined', responded_at = ?, responded_by = ?
         WHERE id = ? AND email = ? AND status = 'pending'
         RETURNING org_id`,
      )
      .bind(nowIso, resolved.caller.userId, inviteId, email)
      .first<{ org_id: string }>();
    if (!declined) {
      const miss = await explainInviteAnswerMiss(db, inviteId, email, nowIso);
      return c.json({ error: { code: miss.code, message: miss.message } }, miss.status);
    }
    await recordStudioAuditLog(db, {
      orgId: declined.org_id,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "org.member.invite_decline",
      status: "succeeded",
      targetRef: inviteId,
      details: { inviteId, userId: resolved.caller.userId },
      request: c.req.raw,
    });
    return c.json({ ok: true, id: inviteId, status: "declined" }, 200);
  });

  router.patch("/api/orgs/:orgId/members/:userId", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const rawTargetUserId = c.req.param("userId");
    const db = c.env.STUDIO_DB;
    // Story 11.15: a path id outside the user id shape cannot be a member; it never reaches the audit log.
    const targetValid = MEMBER_USER_ID_PATTERN.test(rawTargetUserId);
    const auditTargetUserId = targetValid ? rawTargetUserId : null;

    const tokenRefusal = await refuseTokenOnMembersRoute(db, resolved.caller, "org.member.update_role", orgId, auditTargetUserId, c.req.raw);
    if (tokenRefusal) {
      return c.json({ error: tokenRefusal }, 403);
    }

    const callerMember = await db
      .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
      .bind(orgId, resolved.caller.userId)
      .first<{ role: StudioOrgRole }>();

    if (!callerMember || !canManageOrg(callerMember.role)) {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.member.update_role",
        status: "forbidden",
        targetRef: auditTargetUserId,
        details: { targetUserId: auditTargetUserId, callerRole: callerMember?.role ?? null },
        request: c.req.raw,
      });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_ROLE",
            message: "Only owner or admin can update member roles",
          },
        },
        403,
      );
    }

    const parsed = UpdateMemberRoleBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      await auditMemberBodyRefusal(db, resolved.caller, orgId, "org.member.update_role", "INVALID_ROLE", auditTargetUserId, c.req.raw);
      return c.json({ error: { code: "INVALID_ROLE", issues: parsed.error.issues } }, 400);
    }

    const normalizedRole = normalizeOrgRole(parsed.data.role);
    if (normalizedRole === "owner" && callerMember.role !== "owner") {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.member.update_role",
        status: "forbidden",
        targetRef: auditTargetUserId,
        details: {
          targetUserId: auditTargetUserId,
          requestedRole: normalizedRole,
          callerRole: callerMember.role,
        },
        request: c.req.raw,
      });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_ROLE",
            message: "Only an organization owner can escalate a member to owner",
          },
        },
        403,
      );
    }

    // Story 11.15: the target must be a member of this org (another org's member answers as a missing one), only an owner
    // changes an owner, and the last owner is never demoted.
    const target = targetValid
      ? await db
          .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
          .bind(orgId, rawTargetUserId)
          .first<{ role: StudioOrgRole }>()
      : null;
    if (!target) {
      return c.json({ error: { code: MEMBER_NOT_FOUND_REFUSAL.code, message: MEMBER_NOT_FOUND_REFUSAL.message } }, 404);
    }
    const targetUserId = rawTargetUserId;
    const refusal =
      (await memberChangeRefusal(db, orgId, callerMember.role, target.role, normalizedRole)) ??
      (target.role === normalizedRole
        ? null
        : (
            await writeMemberRole(db, {
              orgId,
              userId: targetUserId,
              expectedRole: target.role,
              newRole: normalizedRole,
              callerUserId: resolved.caller.userId,
              ...sessionOf(resolved.caller),
            })
          ).refusal);
    if (refusal) {
      await auditMemberRefusal(
        db,
        resolved.caller,
        orgId,
        "org.member.update_role",
        targetUserId,
        refusal,
        { currentRole: target.role, requestedRole: normalizedRole, callerRole: callerMember.role },
        c.req.raw,
      );
      return c.json({ error: { code: refusal.code, message: refusal.message } }, refusal.status);
    }

    await recordStudioAuditLog(db, {
      orgId,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "org.member.update_role",
      status: "succeeded",
      targetRef: targetUserId,
      details: { targetUserId, role: normalizedRole, previousRole: target.role },
      request: c.req.raw,
    });

    const memberPayload = {
      orgId,
      userId: targetUserId,
      role: normalizedRole,
    };

    return c.json({ member: memberPayload, ...memberPayload }, 200);
  });

  // Story 11.15 (R13): removes a member (owner or admin, signed in, audited). Only an owner removes an owner, and never the
  // last one. The member's sessions stay valid (a session is the person's, across their orgs), but every request checks
  // membership, so this org is gone for them at once. Their MCP tokens in this org, and the tokens they issued here for
  // anyone, are revoked in the same batch as the removal.
  router.delete("/api/orgs/:orgId/members/:userId", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const rawTargetUserId = c.req.param("userId");
    const db = c.env.STUDIO_DB;
    const targetValid = MEMBER_USER_ID_PATTERN.test(rawTargetUserId);
    const auditTargetUserId = targetValid ? rawTargetUserId : null;

    const tokenRefusal = await refuseTokenOnMembersRoute(db, resolved.caller, "org.member.remove", orgId, auditTargetUserId, c.req.raw);
    if (tokenRefusal) {
      return c.json({ error: tokenRefusal }, 403);
    }

    const orgIdValid = ORG_ID_PATTERN.test(orgId);
    const callerMember = orgIdValid
      ? await db
          .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
          .bind(orgId, resolved.caller.userId)
          .first<{ role: StudioOrgRole }>()
      : null;
    if (!callerMember || !canManageOrg(callerMember.role)) {
      const code = callerMember ? "FORBIDDEN_ROLE" : "FORBIDDEN_ORG";
      if (orgIdValid) {
        await recordStudioAuditLog(db, {
          orgId,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "org.member.remove",
          status: "forbidden",
          targetRef: auditTargetUserId,
          details: { code, targetUserId: auditTargetUserId, callerRole: callerMember?.role ?? null },
          request: c.req.raw,
        });
      }
      return callerMember
        ? c.json({ error: { code, message: "Only owner or admin can remove organization members" } }, 403)
        : c.json({ error: { code, message: "Caller is not a member of this organization" } }, 403);
    }

    const target = targetValid
      ? await db
          .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
          .bind(orgId, rawTargetUserId)
          .first<{ role: StudioOrgRole }>()
      : null;
    if (!target) {
      return c.json({ error: { code: MEMBER_NOT_FOUND_REFUSAL.code, message: MEMBER_NOT_FOUND_REFUSAL.message } }, 404);
    }
    const targetUserId = rawTargetUserId;
    const refusal = await memberChangeRefusal(db, orgId, callerMember.role, target.role, null);
    if (refusal) {
      await auditMemberRefusal(
        db,
        resolved.caller,
        orgId,
        "org.member.remove",
        targetUserId,
        refusal,
        { currentRole: target.role, callerRole: callerMember.role },
        c.req.raw,
      );
      return c.json({ error: { code: refusal.code, message: refusal.message } }, refusal.status);
    }

    const removal = await removeMember(db, { orgId, userId: targetUserId, expectedRole: target.role, callerUserId: resolved.caller.userId });
    if (removal.refusal) {
      await auditMemberRefusal(
        db,
        resolved.caller,
        orgId,
        "org.member.remove",
        targetUserId,
        removal.refusal,
        { currentRole: target.role, callerRole: callerMember.role },
        c.req.raw,
      );
      return c.json({ error: { code: removal.refusal.code, message: removal.refusal.message } }, removal.refusal.status);
    }

    // The removal has committed; now the member's open project sockets close (failures are logged, never fail this).
    // So do those of the tokens revoked with them, also the ones that act for someone else.
    const { revokedTokenIds } = removal;
    const sockets = await closeRemovedMemberSockets(c.env, orgId, targetUserId, revokedTokenIds);
    const closedSocketCount = sockets.closed;
    const socketsNotClosed = sockets.failed ? { socketsNotClosed: true } : {};
    await recordStudioAuditLog(db, {
      orgId,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "org.member.remove",
      status: "succeeded",
      targetRef: targetUserId,
      details: { targetUserId, role: target.role, self: targetUserId === resolved.caller.userId, revokedTokenIds, closedSocketCount, ...socketsNotClosed },
      request: c.req.raw,
    });

    return c.json({ ok: true, userId: targetUserId, role: target.role, revokedTokenIds, closedSocketCount, ...socketsNotClosed }, 200);
  });

  router.post("/api/orgs/:orgId/mcp-tokens", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;

    // Story 0.15: only a signed-in person issues tokens. An MCP token can never mint another token, whatever its
    // owner's role.
    if (resolved.caller.kind === "mcp_token") {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.mcp_token.create",
        status: "forbidden",
        details: { code: "FORBIDDEN_TOKEN_CALLER", tokenId: resolved.caller.tokenId },
      });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_TOKEN_CALLER",
            message: "MCP tokens cannot issue MCP tokens; sign in as an organization owner or admin",
          },
        },
        403,
      );
    }

    const callerMember = await db
      .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
      .bind(orgId, resolved.caller.userId)
      .first<{ role: StudioOrgRole }>();

    if (!callerMember || !canManageOrg(callerMember.role)) {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.mcp_token.create",
        status: "forbidden",
        details: { callerRole: callerMember?.role ?? null },
      });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_ROLE",
            message: "Only owner or admin can issue organization MCP tokens",
          },
        },
        403,
      );
    }

    const parsed = CreateMcpTokenBodySchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: { code: "INVALID_MCP_TOKEN_REQUEST", issues: parsed.error.issues } }, 400);
    }

    const targetUserId = parsed.data.userId ?? resolved.caller.userId;
    const targetMember = await db
      .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
      .bind(orgId, targetUserId)
      .first<{ role: StudioOrgRole }>();

    if (!targetMember) {
      return c.json({ error: { code: "MEMBER_NOT_FOUND", message: "Target user is not a member of this organization" } }, 404);
    }
    // Story 11.13 review (the 11.15 rule, "only an owner touches an owner"): a token acts for its member, so only an
    // owner issues one that acts for an owner. An admin issues for themselves, builders and viewers.
    if (targetMember.role === "owner" && callerMember.role !== "owner") {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.mcp_token.create",
        status: "forbidden",
        details: { code: "FORBIDDEN_ROLE", callerRole: callerMember.role, targetRole: "owner", targetUserId },
        request: c.req.raw,
      });
      return c.json({ error: { code: "FORBIDDEN_ROLE", message: "Only an owner can issue an MCP token that acts for an owner" } }, 403);
    }

    const clientName = parsed.data.clientName ?? parsed.data.client ?? parsed.data.name ?? "claude-code";
    const defaultScopes: StudioMcpScope[] = targetMember.role === "viewer" ? ["read"] : ["read", "edit"];
    const requestedScopes =
      parsed.data.scopes === undefined
        ? defaultScopes
        : Array.isArray(parsed.data.scopes)
          ? parsed.data.scopes.map((s) => s.trim())
          : parseTokenScopes(parsed.data.scopes);
    const invalidScopes = requestedScopes.filter((s) => !isStudioMcpScope(s));
    if (requestedScopes.length === 0 || invalidScopes.length > 0) {
      return c.json(
        {
          error: {
            code: "INVALID_MCP_TOKEN_SCOPE",
            message: `Scopes must be one or more of ${STUDIO_MCP_SCOPES.join(", ")}`,
            invalidScopes,
          },
        },
        400,
      );
    }
    const scopes = [...new Set(requestedScopes)] as StudioMcpScope[];

    // The token is bound to one project, and that project must belong to this organization.
    const projectId = parsed.data.projectId;
    const projectRow = await db.prepare("SELECT org_id FROM projects WHERE project_id = ? LIMIT 1").bind(projectId).first<{ org_id: string }>();
    if (!projectRow) {
      return c.json({ error: { code: "PROJECT_NOT_FOUND", message: "Project not found in this organization" } }, 404);
    }
    if (projectRow.org_id !== orgId) {
      await recordStudioAuditLog(db, {
        orgId,
        projectId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.mcp_token.create",
        status: "forbidden",
        details: { code: "FORBIDDEN_PROJECT" },
      });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_PROJECT",
            message: "Project belongs to another organization",
          },
        },
        403,
      );
    }

    const plaintextToken = generateMcpPlaintextToken();
    const tokenHash = await sha256Hex(plaintextToken);
    const tokenId = `mcp_${crypto.randomUUID()}`;
    const nowIso = new Date().toISOString();

    const { refusal: limited } = await insertWithinLimits(db, c.env, {
      taker: { person: targetUserId, org: orgId },
      names: ["agentTokensPerOrganization"],
      insert: {
        sql: `INSERT INTO studio_mcp_tokens (id, org_id, project_id, user_id, client_name, token_hash, scopes, revoked_at, created_at)
              SELECT ?, ?, ?, ?, ?, ?, ?, NULL, ? WHERE 1`,
        binds: [tokenId, orgId, projectId, targetUserId, clientName, tokenHash, scopes.join(","), nowIso],
      },
      uses: [],
    });
    if (limited) return c.json({ error: limited.error }, limited.status);

    const made = await studioAuditLogStatements(db, {
      orgId,
      projectId,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "org.mcp_token.create",
      status: "succeeded",
      details: { tokenId, targetUserId, clientName, projectId, scopes },
    });
    const written = await db.batch([
      ...made,
      suspendNewTokenStatement(db, tokenId, resolved.caller.author.id),
      // Story 16.8: whoever made it may have deleted their account meanwhile, which finds such a token by the entry above.
      db
        .prepare(
          `UPDATE studio_mcp_tokens SET revoked_at = ?1 WHERE id = ?2
             AND (NOT EXISTS (SELECT 1 FROM studio_org_members WHERE org_id = ?3 AND user_id = ?4) OR ${SESSION_OVER("?5")})`,
        )
        .bind(nowIso, tokenId, orgId, resolved.caller.userId, resolved.caller.sessionId),
    ]);
    if ((written.at(-1)?.meta.changes ?? 0) > 0)
      return c.json({ error: { code: "FORBIDDEN_ORG", message: "Your sign-in or your place in this organization ended meanwhile. No token was made." } }, 403);

    const tokenRecord = {
      id: tokenId,
      orgId,
      projectId,
      userId: targetUserId,
      clientName,
      scopes,
      revokedAt: null,
      createdAt: nowIso,
    };

    return c.json(
      {
        token: plaintextToken,
        mcpToken: tokenRecord,
        ...tokenRecord,
      },
      201,
    );
  });

  router.delete("/api/orgs/:orgId/mcp-tokens/:tokenId", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const tokenId = c.req.param("tokenId");
    const db = c.env.STUDIO_DB;
    // Story 11.13 review: as PATCH, an id that cannot exist never reaches the audit log and answers 404 once allowed.
    const tokenIdValid = MCP_TOKEN_ID_PATTERN.test(tokenId);
    const auditTokenId = tokenIdValid ? tokenId : null;

    if (resolved.caller.kind === "mcp_token") {
      await recordStudioAuditLog(db, {
        orgId: resolved.caller.orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.mcp_token.revoke",
        status: "forbidden",
        targetRef: auditTokenId,
        details: { code: "FORBIDDEN_TOKEN_CALLER", tokenId: auditTokenId, requestedOrgId: orgId },
        request: c.req.raw,
      });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_TOKEN_CALLER",
            message: "MCP tokens cannot revoke MCP tokens; sign in as an organization owner or admin",
          },
        },
        403,
      );
    }

    const callerMember = await db
      .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
      .bind(orgId, resolved.caller.userId)
      .first<{ role: StudioOrgRole }>();

    if (!callerMember || !canManageOrg(callerMember.role)) {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.mcp_token.revoke",
        status: "forbidden",
        targetRef: auditTokenId,
        details: { tokenId: auditTokenId, callerRole: callerMember?.role ?? null },
        request: c.req.raw,
      });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_ROLE",
            message: "Only owner or admin can revoke MCP tokens",
          },
        },
        403,
      );
    }

    if (!tokenIdValid) {
      return c.json({ error: MCP_TOKEN_NOT_FOUND_MISS_BODY }, 404);
    }
    const target = await db
      .prepare("SELECT project_id FROM studio_mcp_tokens WHERE id = ? AND org_id = ? LIMIT 1")
      .bind(tokenId, orgId)
      .first<{ project_id: string | null }>();
    if (!target) {
      return c.json({ error: MCP_TOKEN_NOT_FOUND_MISS_BODY }, 404);
    }

    const result = await revokeMcpTokenRow(db, { orgId, tokenId, callerUserId: resolved.caller.userId, nowIso: new Date().toISOString() });
    if ("status" in result) {
      if (result.forbidden) {
        await recordStudioAuditLog(db, {
          orgId,
          projectId: target.project_id,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "org.mcp_token.revoke",
          status: "forbidden",
          targetRef: tokenId,
          details: { ...result.forbidden, tokenId },
          request: c.req.raw,
        });
      }
      return c.json({ error: { code: result.code, message: result.message } }, result.status);
    }
    // The revoke has committed; now the token's open project sockets close. Also when it was revoked before, so that
    // sending the revoke again closes what a failed close left open.
    const sockets = await closeProjectSockets(c.env, target.project_id ? [target.project_id] : [], { tokenIds: [tokenId] });
    const socketResult = { closedSocketCount: sockets.closed, ...(sockets.failedProjects > 0 ? { socketsNotClosed: true } : {}) };
    // Already revoked: the stored time, and no second "succeeded" entry.
    if (!result.already) {
      await recordStudioAuditLog(db, {
        orgId,
        projectId: target.project_id,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.mcp_token.revoke",
        status: "succeeded",
        targetRef: tokenId,
        details: { tokenId, revokedAt: result.revokedAt, ...socketResult },
        request: c.req.raw,
      });
    }

    return c.json({ ok: true, id: tokenId, revokedAt: result.revokedAt, ...socketResult }, 200);
  });

  // Story 11.12: the org's MCP tokens for the Agents page (owner or admin, signed in). Never the token or its hash.
  router.get("/api/orgs/:orgId/mcp-tokens", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;

    const tokenRefusal = refuseMcpTokenOnOrgRoute(resolved.caller);
    if (tokenRefusal) {
      // Audited in the token's own org, never in an org the caller named.
      if (resolved.caller.kind === "mcp_token") {
        await recordStudioAuditLog(db, {
          orgId: resolved.caller.orgId,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "org.mcp_token.list",
          status: "forbidden",
          details: { code: "FORBIDDEN_TOKEN_CALLER", tokenId: resolved.caller.tokenId, requestedOrgId: orgId },
          request: c.req.raw,
        });
      }
      return c.json({ error: tokenRefusal }, 403);
    }

    const callerMember = await db
      .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
      .bind(orgId, resolved.caller.userId)
      .first<{ role: StudioOrgRole }>();

    if (!callerMember || !canManageOrg(callerMember.role)) {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.mcp_token.list",
        status: "forbidden",
        details: { code: callerMember ? "FORBIDDEN_ROLE" : "FORBIDDEN_ORG", callerRole: callerMember?.role ?? null },
        request: c.req.raw,
      });
      return callerMember
        ? c.json({ error: { code: "FORBIDDEN_ROLE", message: "Only owner or admin can list MCP tokens" } }, 403)
        : c.json({ error: { code: "FORBIDDEN_ORG", message: "Caller is not a member of this organization" } }, 403);
    }

    const projectFilter = c.req.query("projectId")?.trim();
    const rows = projectFilter
      ? await db
          .prepare(`${MCP_TOKEN_SUMMARY_SELECT} WHERE t.org_id = ? AND t.project_id = ? ORDER BY t.created_at DESC, t.id ASC`)
          .bind(orgId, projectFilter)
          .all<McpTokenSummaryRow>()
      : await db.prepare(`${MCP_TOKEN_SUMMARY_SELECT} WHERE t.org_id = ? ORDER BY t.created_at DESC, t.id ASC`).bind(orgId).all<McpTokenSummaryRow>();

    return c.json({ tokens: (rows.results ?? []).map(mcpTokenSummary) }, 200);
  });

  // Story 11.12: changes a token's scopes in place (owner or admin, signed in, audited). The token's next call uses the new
  // scopes: resolveStudioCaller reads them on every request. AD-V8 is unaffected: it gates every MCP token by its kind, so
  // a wider scope never lets an agent deploy, promote, roll back or revert without a human approval, and the token's owner
  // role still caps what any scope allows.
  router.patch("/api/orgs/:orgId/mcp-tokens/:tokenId", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const tokenId = c.req.param("tokenId");
    const db = c.env.STUDIO_DB;

    // A token id is `mcp_` and a short id. Anything else cannot exist: it never reaches the audit log, and once the
    // caller is allowed it answers 404 (the caller checks come first, so a refused caller learns nothing from the id).
    const tokenIdValid = MCP_TOKEN_ID_PATTERN.test(tokenId);
    const auditTokenId = tokenIdValid ? tokenId : null;

    if (resolved.caller.kind === "mcp_token") {
      await recordStudioAuditLog(db, {
        orgId: resolved.caller.orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.mcp_token.update",
        status: "forbidden",
        targetRef: auditTokenId,
        details: { code: "FORBIDDEN_TOKEN_CALLER", tokenId: auditTokenId, requestedOrgId: orgId },
        request: c.req.raw,
      });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_TOKEN_CALLER",
            message: "MCP tokens cannot change MCP token scopes; sign in as an organization owner or admin",
          },
        },
        403,
      );
    }

    const callerMember = await db
      .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
      .bind(orgId, resolved.caller.userId)
      .first<{ role: StudioOrgRole }>();

    if (!callerMember) {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.mcp_token.update",
        status: "forbidden",
        targetRef: auditTokenId,
        details: { code: "FORBIDDEN_ORG", tokenId: auditTokenId },
        request: c.req.raw,
      });
      return c.json({ error: { code: "FORBIDDEN_ORG", message: "Caller is not a member of this organization" } }, 403);
    }
    if (!canManageOrg(callerMember.role)) {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.mcp_token.update",
        status: "forbidden",
        targetRef: auditTokenId,
        details: { code: "FORBIDDEN_ROLE", tokenId: auditTokenId, callerRole: callerMember.role },
        request: c.req.raw,
      });
      return c.json({ error: { code: "FORBIDDEN_ROLE", message: "Only owner or admin can change MCP token scopes" } }, 403);
    }

    if (!tokenIdValid) {
      return c.json({ error: { code: "MCP_TOKEN_NOT_FOUND", message: "No MCP token with that id in this organization" } }, 404);
    }

    const parsed = UpdateMcpTokenBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: { code: "INVALID_MCP_TOKEN_REQUEST", issues: parsed.error.issues } }, 400);
    }
    const requested = parsed.data.scopes.map((s) => s.trim());
    const invalidScopes = requested.filter((s) => !isStudioMcpScope(s));
    if (invalidScopes.length > 0) {
      return c.json(
        {
          error: {
            code: "INVALID_MCP_TOKEN_SCOPE",
            message: `Scopes must be one or more of ${STUDIO_MCP_SCOPES.join(", ")}`,
            invalidScopes,
          },
        },
        400,
      );
    }
    const scopes = canonicalMcpScopes(requested);

    // Another org's token answers exactly as a missing one does.
    const current = await db.prepare(`${MCP_TOKEN_SUMMARY_SELECT} WHERE t.id = ? AND t.org_id = ? LIMIT 1`).bind(tokenId, orgId).first<McpTokenSummaryRow>();
    if (!current) {
      return c.json({ error: { code: "MCP_TOKEN_NOT_FOUND", message: "No MCP token with that id in this organization" } }, 404);
    }
    if (current.revoked_at !== null) {
      return c.json({ error: { code: "MCP_TOKEN_REVOKED", message: "This MCP token is revoked; its scopes can no longer change" } }, 409);
    }

    const before = canonicalMcpScopes(parseTokenScopes(current.scopes));
    // Story 11.13 (the 11.15 rule, "only an owner touches an owner"): a token acts for its member, so an agent that acts
    // for an owner gains scopes only from an owner. An admin may still narrow it or revoke it.
    const added = scopes.filter((scope) => !before.includes(scope));
    if (current.user_role === "owner" && callerMember.role !== "owner" && added.length > 0) {
      await recordStudioAuditLog(db, {
        orgId,
        projectId: current.project_id,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "org.mcp_token.update",
        status: "forbidden",
        targetRef: tokenId,
        details: { code: "FORBIDDEN_ROLE", tokenId, callerRole: callerMember.role, targetRole: "owner", added },
        request: c.req.raw,
      });
      return c.json(
        { error: { code: "FORBIDDEN_ROLE", message: "Only an owner can add scopes to an agent that acts for an owner; an admin may narrow or revoke it" } },
        403,
      );
    }
    // One compare-and-swap (story 11.13 review): the token as read, the caller still a manager, and an owner's agent
    // still gaining scopes only from an owner. A revoke that lands in between is never undone or hidden.
    const miss = await writeMcpTokenScopes(db, {
      orgId,
      tokenId,
      callerUserId: resolved.caller.userId,
      callerRole: callerMember.role,
      expectedScopes: current.scopes,
      scopes,
      adds: added.length > 0,
    });
    if (miss) {
      if (miss.forbidden) {
        await recordStudioAuditLog(db, {
          orgId,
          projectId: current.project_id,
          actorType: resolved.caller.author.type,
          actorId: resolved.caller.author.id,
          action: "org.mcp_token.update",
          status: "forbidden",
          targetRef: tokenId,
          details: { ...miss.forbidden, tokenId, added },
          request: c.req.raw,
        });
      }
      return c.json({ error: { code: miss.code, message: miss.message } }, miss.status);
    }

    await recordStudioAuditLog(db, {
      orgId,
      projectId: current.project_id,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "org.mcp_token.update",
      status: "succeeded",
      targetRef: tokenId,
      details: { tokenId, clientName: current.client_name, projectId: current.project_id, before, after: scopes },
      request: c.req.raw,
    });

    return c.json({ mcpToken: mcpTokenSummary({ ...current, scopes: scopes.join(",") }) }, 200);
  });

  router.post("/api/orgs/:orgId/projects", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;

    // Story 0.15: an MCP token is bound to one project and cannot create others.
    if (resolved.caller.kind === "mcp_token") {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.create",
        status: "forbidden",
        details: { code: "FORBIDDEN_TOKEN_CALLER", tokenId: resolved.caller.tokenId },
      });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_TOKEN_CALLER",
            message: "MCP tokens are bound to one project and cannot create projects; sign in to create one",
          },
        },
        403,
      );
    }

    const callerMember = await db
      .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
      .bind(orgId, resolved.caller.userId)
      .first<{ role: StudioOrgRole }>();

    if (!callerMember) {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.create",
        status: "forbidden",
        details: { code: "FORBIDDEN_ORG" },
      });
      return c.json({ error: { code: "FORBIDDEN_ORG", message: "Caller is not a member of this organization" } }, 403);
    }

    if (!canMutateProject(callerMember.role)) {
      await recordStudioAuditLog(db, {
        orgId,
        actorType: resolved.caller.author.type,
        actorId: resolved.caller.author.id,
        action: "project.create",
        status: "forbidden",
        details: { code: "FORBIDDEN_ROLE", role: callerMember.role },
      });
      return c.json(
        {
          error: {
            code: "FORBIDDEN_ROLE",
            message: "Viewer role cannot mutate project",
          },
        },
        403,
      );
    }

    const parsed = CreateOrgProjectBodySchema.safeParse(await c.req.json().catch(() => null));
    const requestedTemplateId = parsed.success ? parsed.data.templateId?.trim() : undefined;
    const projectSlug = parsed.success ? (parsed.data.project ?? parsed.data.slug ?? requestedTemplateId) : undefined;
    if (!projectSlug || !PROJECT_SLUG_PATTERN.test(projectSlug)) {
      return c.json(
        {
          error: {
            code: "INVALID_PROJECT_SLUG",
            message: "Provide a valid project slug matching ^[a-z][a-z0-9-]{0,39}$",
          },
        },
        400,
      );
    }

    if (RESERVED_PROJECT_SLUGS.has(projectSlug)) {
      return c.json({ error: reservedProjectSlugError(projectSlug) }, 400);
    }

    const templateInst = requestedTemplateId ? instantiateStarterTemplateForProject(requestedTemplateId, projectSlug) : null;
    if (requestedTemplateId && !templateInst) {
      return c.json(
        {
          error: {
            code: "UNKNOWN_TEMPLATE",
            message: `Unknown starter template "${requestedTemplateId}"`,
          },
        },
        400,
      );
    }

    const existing = await db
      .prepare("SELECT project_id, org_id FROM projects WHERE project_id = ? LIMIT 1")
      .bind(projectSlug)
      .first<{ project_id: string; org_id: string }>();

    if (existing && existing.org_id !== orgId) {
      return c.json(
        {
          error: {
            code: "PROJECT_ALREADY_EXISTS",
            message: `Project "${projectSlug}" belongs to another organization`,
          },
        },
        409,
      );
    }

    const emptyState = createEmptyBlueprint(projectSlug);
    const initialState = templateInst ? templateInst.state : emptyState;
    const initialHash = templateInst ? templateInst.semanticHash : semanticHash(emptyState);
    const initialRevision = templateInst ? 1 : 0;
    const nowIso = new Date().toISOString();

    // A new project (no row for the slug): the org claims the slug first, then everything a deleted project with the
    // same slug left behind is purged (Blueprint DO, sandboxes, per-project rows), and only then is the project set up.
    // A purge that fails gives the claim back, so nothing of the old project is ever read as this one's.
    if (!existing) {
      const claim = await writeProject(db, c.env, {
        project: projectSlug,
        orgId,
        person: resolved.caller.userId,
        semanticHash: semanticHash(emptyState),
        nowIso,
      });
      // Only the request whose insert made the row purges: another create that got there first (another org's, or a
      // double submit of this org's) keeps its project untouched, and this one is refused.
      if (claim.changes !== 1) {
        const holder = await db.prepare("SELECT org_id FROM projects WHERE project_id = ? LIMIT 1").bind(projectSlug).first<{ org_id: string }>();
        if (!holder && claim.refusal) return c.json({ error: claim.refusal.error }, claim.refusal.status);
        const sameOrg = holder?.org_id === orgId;
        return c.json(
          {
            error: {
              code: "PROJECT_ALREADY_EXISTS",
              message: sameOrg ? `Project "${projectSlug}" is already being created` : `Project "${projectSlug}" belongs to another organization`,
            },
          },
          409,
        );
      }
      try {
        await purgeProjectState(c.env, projectSlug, { ...purgeOptionsFor(c.env), claimedByOrgId: orgId });
        await db.prepare("DELETE FROM studio_project_purges WHERE project_id = ?").bind(projectSlug).run();
      } catch (error) {
        console.error(`purge of slug ${projectSlug} before create failed:`, error instanceof Error ? error.message : error);
        // The marker stays (or is written) so a write cannot claim the slug meanwhile; then the claim is given back, but
        // only the row this request made.
        await recordProjectPurgeFailure(db, projectSlug, orgId, error).catch(() => {});
        await db.prepare("DELETE FROM projects WHERE project_id = ? AND org_id = ? AND updated_at = ?").bind(projectSlug, orgId, nowIso).run();
        return c.json({ error: { code: "PROJECT_PURGE_FAILED", message: `The earlier data under "${projectSlug}" could not be removed yet; try again` } }, 503);
      }
    }

    // The row is there (found above, or claimed by this request). Only this organization's own is set up.
    const setUp = await db
      .prepare("UPDATE projects SET current_revision = ?, semantic_hash = ?, updated_at = ? WHERE project_id = ? AND org_id = ?")
      .bind(initialRevision, initialHash, nowIso, projectSlug, orgId)
      .run();
    const nameLost = async () => {
      const holder = await db.prepare("SELECT org_id FROM projects WHERE project_id = ? LIMIT 1").bind(projectSlug).first<{ org_id: string }>();
      const error = holder
        ? {
            code: "PROJECT_ALREADY_EXISTS",
            message: `Project "${projectSlug}" ${holder.org_id === orgId ? "was removed and created again meanwhile" : "belongs to another organization"}`,
          }
        : { code: "PROJECT_NOT_CREATED", message: `Project "${projectSlug}" was removed while it was being created; create it again` };
      return c.json({ error }, 409);
    };
    if (setUp.meta?.changes !== 1) return nameLost();

    let templateImport: Response | null = null;
    let placed: Response | null = null;
    if (c.env.BLUEPRINT_DO) {
      const doId = c.env.BLUEPRINT_DO.idFromName(projectSlug);
      const stub = c.env.BLUEPRINT_DO.get(doId);
      if (templateInst) {
        placed = templateImport = await stub.fetch("http://blueprint-do/import", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            project: projectSlug,
            orgId,
            callerRole: callerMember.role,
            mode: "replace",
            bundle: templateInst.bundle,
            author: resolved.caller.author,
          }),
        });
      } else {
        placed = await stub.fetch("http://blueprint-do/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ project: projectSlug, orgId }),
        });
      }
    }

    // The Blueprint object asks who holds the project before it writes: it was removed, or is another organization's by now.
    if (placed?.status === 403 || placed?.status === 404) return nameLost();

    // Story 8.12: a project made from a template gets the template's sample rows on its first sandbox deploy, recorded
    // only when the Blueprint DO took the template's import (at the revision it answered); a blank project is no
    // template project, whatever an earlier project of this name was.
    let recordedTemplate: { id: string; revision: number | null } | null = null;
    if (templateInst && templateImport?.ok) {
      const imported = (await templateImport.json().catch(() => null)) as { revision?: unknown } | null;
      recordedTemplate = { id: templateInst.templateId, revision: typeof imported?.revision === "number" ? imported.revision : null };
    }
    await recordProjectTemplate(db, projectSlug, orgId, recordedTemplate?.id ?? null, recordedTemplate?.revision ?? null, nowIso).catch((error: unknown) =>
      console.error("project template not recorded:", error instanceof Error ? error.message : error),
    );

    const effectiveSource = templateInst ? "template" : parsed.success && parsed.data.source ? parsed.data.source : "blank";

    await recordStudioOnboardingEvent(db, {
      orgId,
      projectId: projectSlug,
      actorId: resolved.caller.userId,
      step: "project_created",
      metadata: {
        source: effectiveSource,
        ...(templateInst ? { templateId: templateInst.templateId } : {}),
      },
      createdAt: nowIso,
    }).catch(() => {});

    await recordStudioAuditLog(db, {
      orgId,
      projectId: projectSlug,
      actorType: resolved.caller.author.type,
      actorId: resolved.caller.author.id,
      action: "project.create",
      status: "succeeded",
      details: {
        project: projectSlug,
        orgId,
        source: effectiveSource,
        ...(templateInst ? { templateId: templateInst.templateId } : {}),
      },
    });

    const projectPayload = {
      project: projectSlug,
      orgId,
      revision: initialRevision,
      semanticHash: initialHash,
      state: initialState,
      readiness: templateInst ? templateInst.readiness : { ready: false, needs: [] },
      templateId: templateInst ? templateInst.templateId : null,
      seededFromTemplate: Boolean(templateInst),
      source: effectiveSource,
      updatedAt: nowIso,
    };

    return c.json(projectPayload, 201);
  });

  router.delete("/api/orgs/:orgId", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const tokenRefusal = refuseMcpTokenOnOrgRoute(resolved.caller);
    if (tokenRefusal) {
      return c.json({ error: tokenRefusal }, 403);
    }

    await ensureStudioD1Schema(c.env.STUDIO_DB);
    const { status, body } = await deleteOrganization({
      env: c.env,
      request: c.req.raw,
      caller: resolved.caller,
      orgId: c.req.param("orgId"),
      options: purgeOptionsFor(c.env),
    });
    return c.json(body, status);
  });

  const handleGetOrgAuditLogs = async (c: {
    env: StudioApiEnv;
    req: {
      raw: Request;
      param: (name: string) => string;
      query: (name: string) => string | undefined;
    };
    json: (body: unknown, status?: number) => Response;
  }) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) {
      return c.json({ error: resolved.error }, 401);
    }

    const tokenRefusal = refuseMcpTokenOnOrgRoute(resolved.caller);
    if (tokenRefusal) {
      return c.json({ error: tokenRefusal }, 403);
    }

    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;

    const callerMember = await db
      .prepare("SELECT role FROM studio_org_members WHERE org_id = ? AND user_id = ? LIMIT 1")
      .bind(orgId, resolved.caller.userId)
      .first<{ role: StudioOrgRole }>();

    if (!callerMember) {
      return c.json({ error: { code: "FORBIDDEN_ORG", message: "Caller is not a member of this organization" } }, 403);
    }

    const projectFilter = c.req.query("projectId") ?? c.req.query("project") ?? undefined;
    const actionFilter = c.req.query("action") ?? undefined;
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Number(limitRaw) : undefined;

    const entries = await queryStudioAuditLogs(db, {
      orgId,
      privateDetails: seesPrivateDetails(resolved.caller, callerMember.role),
      ...(projectFilter ? { projectId: projectFilter } : {}),
      ...(actionFilter ? { action: actionFilter } : {}),
      ...(limit && Number.isFinite(limit) ? { limit } : {}),
    });

    return c.json({
      orgId,
      entries,
      logs: entries,
      auditLogs: entries,
    });
  };

  router.get("/api/orgs/:orgId/audit-log", (c) => handleGetOrgAuditLogs(c as never));
  router.get("/api/orgs/:orgId/audit-logs", (c) => handleGetOrgAuditLogs(c as never));

  return router;
}

const DEFAULT_TEST_SESSION_TOKEN = "studio-cp1-test-owner-token-0123456789";
/** The one project the seeded test MCP token is bound to. */
const DEFAULT_TEST_PROJECT_ID = "default-project";

/**
 * Seeds a default test user, organization (`org_default`), and MCP/session token in `STUDIO_DB`
 * for test suites that exercise Studio API endpoints.
 */
export async function ensureDefaultTestAuth(env: StudioApiEnv): Promise<{
  token: string;
  userId: string;
  orgId: string;
  headers: Record<string, string>;
}> {
  const db = env.STUDIO_DB;
  await ensureStudioD1Schema(db);

  const userId = "user_cp1_default_owner";
  const orgId = "org_default";
  const tokenId = "mcp_cp1_default_owner"; // gitleaks:allow (a row id, not a secret)
  const tokenHash = await sha256Hex(DEFAULT_TEST_SESSION_TOKEN);
  const nowIso = new Date().toISOString();

  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         VALUES (?, 'CP1 Test Owner', 'cp1-owner@example.test', 1, ?, ?)`,
      )
      .bind(userId, nowIso, nowIso),
    db
      .prepare(
        `INSERT OR IGNORE INTO studio_orgs (id, slug, name, created_at)
         VALUES (?, 'org-default', 'Default Organization', ?)`,
      )
      .bind(orgId, nowIso),
    db
      .prepare(
        `INSERT OR IGNORE INTO studio_org_members (org_id, user_id, role, created_at)
         VALUES (?, ?, 'owner', ?)`,
      )
      .bind(orgId, userId, nowIso),
    db
      .prepare(
        `INSERT OR IGNORE INTO studio_mcp_tokens (
          id, org_id, project_id, user_id, client_name, token_hash, scopes, revoked_at, created_at
        ) VALUES (?, ?, ?, ?, 'studio-test', ?, 'read,edit,deploy,connect', NULL, ?)`,
      )
      .bind(tokenId, orgId, DEFAULT_TEST_PROJECT_ID, userId, tokenHash, nowIso),
    // A token is only ever issued for a project that has a row (story 16), so the seed token's project has one too.
    db
      .prepare(
        `INSERT OR IGNORE INTO projects (project_id, org_id, current_revision, semantic_hash, updated_at, unique_id)
         VALUES (?, ?, 0, ?, ?, lower(hex(randomblob(16))))`,
      )
      .bind(DEFAULT_TEST_PROJECT_ID, orgId, semanticHash(createEmptyBlueprint(DEFAULT_TEST_PROJECT_ID)), nowIso),
  ]);
  // A row seeded before story 0.15 has no project; bind it so the seed token stays usable.
  await db
    .prepare("UPDATE studio_mcp_tokens SET project_id = ?, scopes = 'read,edit,deploy,connect' WHERE id = ? AND project_id IS NULL")
    .bind(DEFAULT_TEST_PROJECT_ID, tokenId)
    .run();

  return {
    token: DEFAULT_TEST_SESSION_TOKEN,
    userId,
    orgId,
    headers: {
      authorization: `Bearer ${DEFAULT_TEST_SESSION_TOKEN}`,
    },
  };
}
