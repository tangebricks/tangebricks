import { readWithTwoFactorRule, systemScope, twoFactorRuleCovers } from "@tangebricks/sdk";
import type { D1Like, D1Statement } from "@tangebricks/sdk";
import { base64url, hex, mac, macMatches, randomToken, sha256, sha256Hex } from "./crypto.ts";
import type { EndReason, EndedGrant } from "./endings.ts";

export const CODE_TTL_MS = 60_000;
export const ACCESS_TTL_MS = 60 * 60_000;
export const REFRESH_TTL_MS = 30 * 86_400_000;
export const GRANT_TTL_MS = 90 * 86_400_000;
export const MAX_GRANTS_PER_USER = 50;
export const ACCESS_TOKEN_PREFIX = "mcpat_";

export type GrantScope = "read" | "read write";
type GrantRole = "member" | "admin";

interface GrantRow {
  id: string;
  workspace_id: string;
  user_id: string;
  client_hash: string;
  client_name: string;
  redirect_uri: string;
  scope: GrantScope;
  role_cap: GrantRole;
  resource: string;
  security_stamp: string;
  code_challenge: string;
  code_hash: string | null;
  code_expires_at: number;
  access_expires_at: number | null;
  refresh_hash: string | null;
  refresh_expires_at: number | null;
  expires_at: number;
  created_at: number;
  last_used_at: number | null;
}

/** What the database says now about a person in a workspace; every use of a grant is judged on it. */
export interface Standing {
  email: string | null;
  email_verified: number | null;
  password: string | null;
  two_factor_at: string | null;
  two_factor_secret: string | null;
  role: string | null;
  joined_at: string | null;
  workspace: string | null;
  suspended: number | null;
  two_factor_rule?: string | null;
}

const sys = (db: D1Like) => systemScope(db, "mcp-oauth: a connection is found by its own token or its own user, and judged on the current membership");

const STANDING = (rule: boolean) => `
  u."email" AS email, u."emailVerified" AS email_verified,
  (SELECT a."password" FROM "account" a WHERE a."userId" = u."id" AND a."providerId" = 'credential' LIMIT 1) AS password,
  tf."enabledAt" AS two_factor_at, CASE WHEN tf."enabledAt" IS NULL THEN NULL ELSE tf."secret" END AS two_factor_secret,
  m.role AS role, m.joined_at AS joined_at, w.id AS workspace, w.suspended AS suspended${rule ? ", w.two_factor_rule AS two_factor_rule" : ""}`;
const JOINS = (user: string, workspace: string) => `
  LEFT JOIN "user" u ON u."id" = ${user} LEFT JOIN "two_factor" tf ON tf."userId" = u."id"
  LEFT JOIN mw_members m ON m.user_id = ${user} AND m.workspace_id = ${workspace} LEFT JOIN mw_workspaces w ON w.id = m.workspace_id`;

/** SQL that holds while everything in the stamp is as it was read into `s`, so a write can rest on it in its own statement. */
const UNCHANGED = (user: string, workspace: string) => `EXISTS (
  SELECT 1 FROM "user" u JOIN mw_members m ON m.user_id = u."id" LEFT JOIN "two_factor" tf ON tf."userId" = u."id"
  WHERE u."id" = ${user} AND m.workspace_id = ${workspace} AND m.joined_at IS ? AND u."email" IS ? AND u."emailVerified" IS ?
    AND (SELECT a."password" FROM "account" a WHERE a."userId" = u."id" AND a."providerId" = 'credential' LIMIT 1) IS ?
    AND tf."enabledAt" IS ? AND CASE WHEN tf."enabledAt" IS NULL THEN NULL ELSE tf."secret" END IS ?)`;
const unchangedValues = (s: Standing) => [s.joined_at, s.email, s.email_verified, s.password, s.two_factor_at, s.two_factor_secret];

async function findGrant(db: D1Like, column: "id" | "access_hash", value: string): Promise<(GrantRow & Standing) | null> {
  return readWithTwoFactorRule((rule) =>
    // tenant-lint: allow a connection is found by its id from a signed token or by its token's hash; the row says which workspace it belongs to
    sys(db)
      .raw(`SELECT g.*, ${STANDING(rule)} FROM mcpo_grants g ${JOINS("g.user_id", "g.workspace_id")} WHERE g.${column} = ?`, [value])
      .first<GrantRow & Standing>(),
  );
}

export async function readStanding(db: D1Like, userId: string, workspaceId: string): Promise<Standing | null> {
  return readWithTwoFactorRule((rule) =>
    sys(db)
      .raw(`SELECT ${STANDING(rule)} FROM (SELECT ? AS uid, ? AS wid) q ${JOINS("q.uid", "q.wid")}`, [userId, workspaceId])
      .first<Standing>(),
  );
}

/**
 * What of a stored password says that it is another one: its salt, which every newly set password gets and which core-auth
 * keeps when it only renews the format of the hash. A hash of a format not known here counts whole.
 */
export function passwordMark(hash: string | null): string | null {
  if (hash === null) return null;
  const known = /^(?:([0-9a-f]{32}):[0-9a-f]+|v2\$scrypt\$[a-z0-9=,]+\$([0-9a-f]{32})\$[0-9a-f]+)$/.exec(hash);
  return known ? `salt:${known[1] ?? known[2]}` : hash;
}

/**
 * One value over everything that must end a connection when it changes: the email and whether it is proven, the password,
 * two-factor (on, off, set up again) and when the person joined the workspace. Keyed, so it says nothing to a reader.
 */
export async function securityStamp(secret: string, s: Standing): Promise<string> {
  const parts = [s.email, Boolean(s.email_verified), passwordMark(s.password), s.two_factor_at, s.two_factor_secret, s.joined_at];
  return hex(await mac(secret, "stamp", parts));
}

export type Judgement = { ok: true; role: GrantRole } | { ok: false; ends: boolean; code: string; message: string };

const cappedRole = (role: string | null): GrantRole => (role === "owner" || role === "admin" ? "admin" : "member");

/**
 * Whether this person may be acted for in this workspace now. `ends` says the connection is over for good; a suspended
 * workspace or an unmet two-factor rule only pauses it. The rule is judged with the current role, not the capped one.
 */
export function judgeStanding(s: Standing): Judgement {
  const member = s.role === "owner" || s.role === "admin" || s.role === "member";
  if (s.email === null || !member || s.workspace === null) return { ok: false, ends: true, code: "NOT_A_MEMBER", message: "This connection has ended" };
  if (s.suspended !== 0) return { ok: false, ends: false, code: "WORKSPACE_SUSPENDED", message: "Workspace suspended" };
  if (twoFactorRuleCovers(s.two_factor_rule, s.role!) && !s.two_factor_at)
    return { ok: false, ends: false, code: "TWO_FACTOR_SETUP_REQUIRED", message: "This workspace requires two-factor sign-in: turn it on, then connect again" };
  return { ok: true, role: cappedRole(s.role) };
}

async function judgeGrant(secret: string, row: GrantRow & Standing): Promise<Judgement> {
  const standing = judgeStanding(row);
  if (!standing.ok && standing.ends) return standing;
  if ((await securityStamp(secret, row)) !== row.security_stamp)
    return { ok: false, ends: true, code: "CONNECTION_ENDED", message: "This connection has ended: connect the app again" };
  if (!standing.ok) return standing;
  return { ok: true, role: standing.role === "admin" && row.role_cap === "admin" ? "admin" : "member" };
}

/** Ends a connection; null when something else ended it first, so that an ending is recorded once. */
async function endGrant(db: D1Like, { id, workspace_id }: GrantRow, reason: EndReason): Promise<EndedGrant | null> {
  const row = await sys(db)
    .raw("DELETE FROM mcpo_grants WHERE id = ? AND workspace_id = ? RETURNING workspace_id, user_id", [id, workspace_id])
    .first<{ workspace_id: string; user_id: string }>();
  return row ? { id, workspaceId: row.workspace_id, userId: row.user_id, reason } : null;
}

/** Ends one of the person's own connections; null when they have none with this id. */
export async function endOwnGrant(db: D1Like, userId: string, id: string): Promise<{ workspace_id: string } | null> {
  // tenant-lint: allow a person ends their own connection, whichever workspace it is in; bound to their user_id
  return sys(db).raw("DELETE FROM mcpo_grants WHERE id = ? AND user_id = ? RETURNING workspace_id", [id, userId]).first<{ workspace_id: string }>();
}

export type TokenKind = "code" | "refresh" | "access";
const PREFIX: Record<TokenKind, string> = { code: "mcpac_", refresh: "mcprt_", access: ACCESS_TOKEN_PREFIX };

/** A code or token: grant id, 256 random bits and a MAC, so a spent genuine one is told from a made-up one without a lookup. */
async function mint(secret: string, kind: TokenKind, grantId: string): Promise<{ value: string; hash: string }> {
  const random = randomToken();
  const value = `${PREFIX[kind]}${grantId}.${random}.${base64url(await mac(secret, kind, [grantId, random]))}`;
  return { value, hash: await sha256Hex(value) };
}

/** The grant id of a genuine code or token of this app, live or not; null for anything else. */
export async function grantIdOf(secret: string, kind: TokenKind, value: string): Promise<string | null> {
  if (!value.startsWith(PREFIX[kind])) return null;
  const parts = /^mcp(?:ac|rt|at)_(mcpg_[0-9a-f]{32})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!parts) return null;
  return (await macMatches(secret, kind, [parts[1], parts[2]], parts[3]!)) ? parts[1]! : null;
}

export interface NewGrant {
  id: string;
  workspaceId: string;
  userId: string;
  sessionId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  scope: GrantScope;
  role: GrantRole;
  resource: string;
  /** What the person was judged on; the grant is stored only while it still holds. */
  standing: Standing;
  challenge: string;
}

export const newGrantId = () => `mcpg_${hex(crypto.getRandomValues(new Uint8Array(16)))}`;

/**
 * Stores the grant and answers its code. One statement: it writes only while the approving session still exists, the
 * person's account and membership are as they were judged, and they have fewer than MAX_GRANTS_PER_USER connections. Null otherwise.
 */
export async function createGrant(db: D1Like, secret: string, g: NewGrant, now: number): Promise<string | null> {
  // tenant-lint: allow clears the person's own ended connections in every workspace, as the limit counts them all; bound to their user_id
  await sys(db)
    .raw(
      "DELETE FROM mcpo_grants WHERE user_id = ? AND (expires_at <= ? OR (refresh_hash IS NULL AND code_expires_at <= ?) OR (refresh_hash IS NOT NULL AND refresh_expires_at <= ?))",
      [g.userId, now, now, now],
    )
    .run();
  const code = await mint(secret, "code", g.id);
  // tenant-lint: allow the row is made for the named workspace and member; only the count of the limit looks at all of the person's own connections
  const made = await sys(db)
    .raw(
      `INSERT INTO mcpo_grants (id, workspace_id, user_id, session_id, client_hash, client_name, redirect_uri, scope, role_cap, resource,
         security_stamp, code_challenge, code_hash, code_expires_at, expires_at, created_at)
       SELECT ?, m.workspace_id, m.user_id, s."id", ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       FROM mw_members m JOIN "session" s ON s."userId" = m.user_id
       WHERE m.workspace_id = ? AND m.user_id = ? AND s."id" = ? AND s."expiresAt" > ? AND ${UNCHANGED("m.user_id", "m.workspace_id")}
         AND (SELECT COUNT(*) FROM mcpo_grants WHERE user_id = m.user_id) < ?
       RETURNING id`,
      [
        g.id,
        await sha256Hex(g.clientId),
        g.clientName,
        g.redirectUri,
        g.scope,
        g.role,
        g.resource,
        await securityStamp(secret, g.standing),
        g.challenge,
        code.hash,
        now + CODE_TTL_MS,
        now + GRANT_TTL_MS,
        now,
        g.workspaceId,
        g.userId,
        g.sessionId,
        new Date(now).toISOString(),
        ...unchangedValues(g.standing),
        MAX_GRANTS_PER_USER,
      ],
    )
    .first<{ id: string }>();
  return made ? code.value : null;
}

interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: GrantScope;
}
export type ExchangeResult =
  { ok: true; tokens: IssuedTokens } | { ok: false; error: string; description: string; ended?: EndedGrant | null; unknown?: boolean };

/** `unknown`: the value is of no connection of this client, so the request is counted by its address as well. */
const invalidGrant = (ended?: EndedGrant | null, unknown = false): ExchangeResult => ({
  ok: false,
  error: "invalid_grant",
  description: "This code or token is not valid: connect the app again",
  ...(ended ? { ended } : {}),
  ...(unknown ? { unknown } : {}),
});

/**
 * Exchanges a genuine code or refresh token. The exchange itself is one UPDATE that names the presented hash, so of two
 * racing requests exactly one gets tokens. A genuine refresh token that is not the current one was used before: somebody
 * has a copy, and the whole connection ends (RFC 9700). A spent code ends it only when the client and the PKCE verifier are
 * right too: codes pass through addresses and logs, and whoever merely found one must not be able to end the connection.
 * The same UPDATE holds only while the person's account and membership are as they were judged. When it finds nothing, all is
 * read and judged once more: a password whose stored format was renewed in between ends nothing.
 */
export async function exchange(
  db: D1Like,
  secret: string,
  input:
    | { kind: "code"; value: string; clientId: string; verifier: string; redirectUri?: string }
    | { kind: "refresh"; value: string; clientId: string; scope?: string },
  resource: string,
  now: number,
  again = false,
): Promise<ExchangeResult> {
  const id = await grantIdOf(secret, input.kind, input.value);
  const row = id ? await findGrant(db, "id", id) : null;
  if (!id || !row || row.resource !== resource) return invalidGrant(null, true);
  const presented = await sha256Hex(input.value);
  const clientHash = await sha256Hex(input.clientId);
  const foreign = clientHash !== row.client_hash;
  const challenge = input.kind === "code" ? base64url(await sha256(input.verifier)) : "";
  if (input.kind === "code" && presented !== row.code_hash)
    return invalidGrant(!foreign && challenge === row.code_challenge ? await endGrant(db, row, "code_used_again") : null, foreign);
  if (input.kind === "refresh" && presented !== row.refresh_hash) return invalidGrant(await endGrant(db, row, "refresh_token_used_again"), foreign);
  if (input.kind === "refresh") {
    if (foreign) return invalidGrant(null, true);
    const asked = (input.scope ?? row.scope).split(" ").filter(Boolean);
    if (asked.length === 0 || asked.some((s) => !row.scope.split(" ").includes(s)))
      return { ok: false, error: "invalid_scope", description: "A refresh cannot widen the scope: connect the app again" };
  }
  const judged = await judgeGrant(secret, row);
  if (!judged.ok) {
    // Paused, not over. The token endpoint has no code for that (RFC 6749 section 5.2). `invalid_grant` would make a client
    // throw its tokens away, and `unauthorized_client` its registration too, so the general one is used, with the reason in words.
    if (!judged.ends) return { ok: false, error: "invalid_request", description: judged.message, unknown: foreign };
    return invalidGrant(await endGrant(db, row, "no_longer_allowed"), foreign);
  }

  const access = await mint(secret, "access", id);
  const refresh = await mint(secret, "refresh", id);
  const set = "access_hash = ?, access_expires_at = MIN(?, expires_at), refresh_hash = ?, refresh_expires_at = MIN(?, expires_at), last_used_at = ?";
  const values = [access.hash, now + ACCESS_TTL_MS, refresh.hash, now + REFRESH_TTL_MS, now];
  const where = `client_hash = ? AND resource = ? AND security_stamp = ? AND expires_at > ? AND ${UNCHANGED("mcpo_grants.user_id", "mcpo_grants.workspace_id")}`;
  const bound = [id, row.workspace_id, clientHash, resource, row.security_stamp, now, ...unchangedValues(row)];
  const returning = "RETURNING scope, access_expires_at";
  const done =
    input.kind === "code"
      ? await sys(db)
          .raw(
            `UPDATE mcpo_grants SET ${set}, code_hash = NULL WHERE id = ? AND workspace_id = ? AND ${where} AND code_hash = ? AND code_expires_at > ? AND code_challenge = ? AND redirect_uri = COALESCE(?, redirect_uri) ${returning}`,
            [...values, ...bound, presented, now, challenge, input.redirectUri ?? null],
          )
          .first<{ scope: GrantScope; access_expires_at: number }>()
      : await sys(db)
          .raw(`UPDATE mcpo_grants SET ${set} WHERE id = ? AND workspace_id = ? AND ${where} AND refresh_hash = ? AND refresh_expires_at > ? ${returning}`, [
            ...values,
            ...bound,
            presented,
            now,
          ])
          .first<{ scope: GrantScope; access_expires_at: number }>();
  if (!done) {
    if (!again) return exchange(db, secret, input, resource, now, true);
    // Expired, lost a race for the same value, or a genuine code with a wrong verifier, client or address: all end it.
    const until = Math.min(row.expires_at, input.kind === "code" ? row.code_expires_at : Number(row.refresh_expires_at));
    return invalidGrant(await endGrant(db, row, until <= now ? "expired" : "failed_exchange"), foreign);
  }
  const expiresIn = Math.max(1, Math.floor((done.access_expires_at - now) / 1000));
  return { ok: true, tokens: { accessToken: access.value, refreshToken: refresh.value, expiresIn, scope: done.scope } };
}

export type AccessResult =
  { ok: true; grant: GrantRow; role: GrantRole } | { ok: false; status: 401 | 403; code: string; message: string; ended?: EndedGrant | null };

const invalidToken = { ok: false, status: 401, code: "INVALID_TOKEN", message: "Invalid, expired or ended access token" } as const;

/** Judges an access token for this app's `/mcp`: the grant, the person, their role, the workspace and its rules, as they are now. */
export async function authenticateAccessToken(db: D1Like, secret: string, token: string, resource: string, now: number): Promise<AccessResult> {
  const id = await grantIdOf(secret, "access", token);
  if (!id) return invalidToken;
  const row = await findGrant(db, "access_hash", await sha256Hex(token));
  if (!row || row.resource !== resource || !(Number(row.access_expires_at) > now) || !(row.expires_at > now)) return invalidToken;
  const judged = await judgeGrant(secret, row);
  if (judged.ok) return { ok: true, grant: row, role: judged.role };
  if (!judged.ends) return { ok: false, status: 403, code: judged.code, message: judged.message };
  return { ...invalidToken, ended: await endGrant(db, row, "no_longer_allowed") };
}

/** Records the use, at most once a minute. Best effort. */
export async function touchGrant(db: D1Like, grant: GrantRow, now: number): Promise<void> {
  await sys(db)
    .raw("UPDATE mcpo_grants SET last_used_at = ? WHERE id = ? AND workspace_id = ? AND COALESCE(last_used_at, 0) < ?", [
      now,
      grant.id,
      grant.workspace_id,
      now - 60_000,
    ])
    .run();
}

/**
 * RFC 7009: ends the connection a refresh or access token belongs to. A token of another client changes nothing, and neither
 * does an access token that has been replaced.
 */
export async function revokeByToken(db: D1Like, kind: "refresh" | "access", id: string, token: string, clientId: string): Promise<EndedGrant | null> {
  // tenant-lint: allow a client ends its connection by a signed token, before a workspace is known; bound to the id in it and to the client
  const row = await sys(db)
    .raw(`DELETE FROM mcpo_grants WHERE id = ? AND client_hash = ?${kind === "access" ? " AND access_hash = ?" : ""} RETURNING workspace_id, user_id`, [
      id,
      await sha256Hex(clientId),
      ...(kind === "access" ? [await sha256Hex(token)] : []),
    ])
    .first<{ workspace_id: string; user_id: string }>();
  return row ? { id, workspaceId: row.workspace_id, userId: row.user_id, reason: "ended_by_client" } : null;
}

export interface Connection {
  id: string;
  name: string;
  workspace: { id: string; name: string | null };
  scope: GrantScope;
  sentTo: string;
  connectedAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
}

/** The person's own live connections, newest first. */
export async function listConnections(db: D1Like, userId: string, now: number): Promise<Connection[]> {
  // tenant-lint: allow lists the person's own connections across their workspaces; bound to their user_id
  const rows = await sys(db)
    .raw(
      `SELECT g.*, w.name AS workspace_name FROM mcpo_grants g LEFT JOIN mw_workspaces w ON w.id = g.workspace_id
       WHERE g.user_id = ? AND g.expires_at > ? AND (g.refresh_expires_at > ? OR (g.refresh_hash IS NULL AND g.code_expires_at > ?)) ORDER BY g.created_at DESC, g.id LIMIT ?`,
      [userId, now, now, now, MAX_GRANTS_PER_USER],
    )
    .all<GrantRow & { workspace_name: string | null }>();
  return (rows.results ?? []).map((g) => ({
    id: g.id,
    name: g.client_name,
    workspace: { id: g.workspace_id, name: g.workspace_name },
    scope: g.scope,
    sentTo: new URL(g.redirect_uri).host,
    connectedAt: new Date(g.created_at).toISOString(),
    lastUsedAt: g.last_used_at === null ? null : new Date(g.last_used_at).toISOString(),
    expiresAt: new Date(g.expires_at).toISOString(),
  }));
}

/** The workspaces a person may connect an app to, by name. */
export async function listWorkspacesOf(db: D1Like, userId: string): Promise<Array<{ id: string; name: string; role: string }>> {
  // tenant-lint: allow lists the person's own memberships before a workspace is chosen; bound to their user_id
  const rows = await sys(db)
    .raw(
      "SELECT w.id AS id, w.name AS name, m.role AS role FROM mw_members m JOIN mw_workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? AND w.suspended = 0 ORDER BY w.name, w.id LIMIT 200",
      [userId],
    )
    .all<{ id: string; name: string; role: string }>();
  return rows.results ?? [];
}

/** core-auth runs these in its own batch when it ends sessions (capability `connected-apps`). */
export function endGrantsStatements(
  db: D1Like,
  userId: string,
  session: { only: string } | { allBut: string },
  onlyIf = { sql: "1", values: [] as unknown[] },
): D1Statement[] {
  const [op, id] = "only" in session ? ["=", session.only] : ["<>", session.allBut];
  // tenant-lint: allow ends the connections made in the person's revoked sessions, in every workspace; bound to their user_id
  return [db.prepare(`DELETE FROM mcpo_grants WHERE user_id = ? AND session_id ${op} ? AND ${onlyIf.sql}`).bind(userId, id, ...onlyIf.values)];
}
