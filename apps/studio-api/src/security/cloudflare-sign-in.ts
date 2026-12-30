// Story 16.6: a Cloudflare account connected by signing in there (OAuth), instead of with a pasted API token.
//
// A sign-in is a row of deploy_tokens with auth_kind 'oauth'. What is sealed in it is the access and the refresh token, so
// everything that lists, seals, re-wraps or removes a deploy token works on it unchanged. The access token is used in one
// place only: `cloudflareFetch`, which puts it into a request at the moment it is sent. Cloudflare gives a new refresh token
// with each renewal and may end the old access token then, so a deploy that is running never keeps one of its own.
import type { D1Like } from "@tangebricks/sdk";
import { API_BASE, RequestGuardError } from "../../../../packages/deploy/src/provisioner/cloudflare.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { exchangeSignInCode } from "../connection-oauth.ts";
import { ENVIRONMENT_OF_PROJECT_ORG } from "../project-org.ts";
import { looksLikeSignInStandIn, tokenRefOfStandIn } from "./cloudflare-stand-in.ts";
import { changedRows, openTokenText, revokeDeployToken, sealTokenText } from "./token-vault.ts";
import type { RevokeDeployTokenResult, SealedTokenText } from "./token-vault.ts";

export const CLOUDFLARE_AUTHORIZE_URL = "https://dash.cloudflare.com/oauth2/auth";
const TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const REVOKE_URL = "https://dash.cloudflare.com/oauth2/revoke";

/** What Studio asks for: the same four rights as the pasted token, and a refresh token (docs/connect-cloudflare-sign-in.md). */
export const CLOUDFLARE_SIGN_IN_SCOPES = ["account-settings.read", "workers-scripts.write", "d1.write", "queues.write", "offline_access"] as const;

/** An access token is renewed when it has less than this left as a piece of work starts to use it. */
const RENEW_BEFORE_MS = 5 * 60 * 1000;
/** A renewal that cannot be made now is not needed yet while the access token has this much left. */
const STILL_USABLE_MS = 30 * 1000;
const DASH_TIMEOUT_MS = 15_000;
/** Longer than a renewal can take, so a lock is taken over only from a Studio that stopped. */
const LOCK_MS = 40_000;
const LOCK_WAIT_MS = 60_000;

export type CloudflareSignInErrorCode = "CLOUDFLARE_ACCESS_ENDED" | "CLOUDFLARE_SIGN_IN_OFF" | "CLOUDFLARE_SIGN_IN_UNAVAILABLE" | "CLOUDFLARE_OTHER_ACCOUNT";

const SENTENCES: Readonly<Record<CloudflareSignInErrorCode, string>> = {
  CLOUDFLARE_ACCESS_ENDED: "Studio no longer has access to this Cloudflare account. Connect Cloudflare again.",
  CLOUDFLARE_SIGN_IN_OFF: "This Studio's Cloudflare sign-in was turned off or changed, so its access cannot be renewed. Connect Cloudflare again.",
  CLOUDFLARE_SIGN_IN_UNAVAILABLE: "Cloudflare did not renew Studio's access. Try again in a few minutes.",
  CLOUDFLARE_OTHER_ACCOUNT: "This Cloudflare sign-in was connected for another account.",
};

const { waitUntil } = (await import("cloudflare:workers").catch(() => ({}))) as { waitUntil?: (promise: Promise<unknown>) => void };

/**
 * Work that must end once it began: Cloudflare gives new tokens once, so they are saved or given back also when the page
 * that asked is closed. (The Worker would otherwise stop with it.)
 */
export function toTheEnd<T>(work: Promise<T>): Promise<T> {
  try {
    waitUntil?.(work.catch(() => undefined));
  } catch {
    // Not in a request (a test, Node): nothing stops the work there.
  }
  return work;
}

/** Why a request was not sent, or not sent again. The Cloudflare client passes it on as it is (see RequestGuardError). */
export class CloudflareSignInError extends RequestGuardError {
  override readonly code: CloudflareSignInErrorCode;
  /** The sign-in itself is good, but Cloudflare does not let it into its account: the person may have been removed from it. */
  accountRefused = false;
  constructor(code: CloudflareSignInErrorCode) {
    super(SENTENCES[code]);
    this.name = "CloudflareSignInError";
    this.code = code;
  }
}

export const signInRefusalAnswer = (error: CloudflareSignInError) => ({ ok: false, error: { code: error.code, message: error.message } });

/** This Studio's OAuth client at Cloudflare, or null when the operator set none: then only a pasted token connects. */
export function cloudflareSignInClient(env: StudioApiEnv): { clientId: string; clientSecret: string } | null {
  const clientId = env.PX_CLOUDFLARE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.PX_CLOUDFLARE_OAUTH_CLIENT_SECRET?.trim();
  // In the explicit test mode the real Cloudflare is never asked: without an injected sender there is no sign-in.
  if (env.PX_DEPLOY_CLIENT?.trim().toLowerCase() === "fake" && !env.__OAUTH_FETCHER) return null;
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export interface CloudflareTokens {
  accessToken: string;
  refreshToken: string;
}

/** Cloudflare's token endpoint, for a code or a refresh token. The answer's texts are never passed on. */
export async function askCloudflareForTokens(env: StudioApiEnv, form: Record<string, string>) {
  const client = cloudflareSignInClient(env);
  if (!client) return { ok: false as const, ended: false, clientRefused: true };
  const send = env.__OAUTH_FETCHER ?? globalThis.fetch;
  const answer = await exchangeSignInCode(
    ((input: string, init: RequestInit) => send(input, { ...init, signal: AbortSignal.timeout(DASH_TIMEOUT_MS) })) as typeof fetch,
    TOKEN_URL,
    new URLSearchParams({ ...form, client_id: client.clientId, client_secret: client.clientSecret }),
  );
  if (!answer.ok) return { ok: false as const, ended: answer.providerCode === "invalid_grant", clientRefused: answer.clientRefused };
  const { access_token, refresh_token, expires_in, scope } = answer.tokens;
  if (typeof access_token !== "string" || !access_token) return { ok: false as const, ended: false, clientRefused: false };
  const seconds = typeof expires_in === "number" && expires_in > 0 && expires_in < 366 * 24 * 3600 ? expires_in : 3600;
  return {
    ok: true as const,
    accessToken: access_token,
    refreshToken: typeof refresh_token === "string" ? refresh_token : "",
    expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
    scopes: typeof scope === "string" ? scope.split(/\s+/).filter(Boolean) : null,
  };
}

/** Takes Studio's access away at Cloudflare. False when that is not certain; it never throws. */
export async function revokeAtCloudflare(env: StudioApiEnv, tokens: CloudflareTokens): Promise<boolean> {
  const client = cloudflareSignInClient(env);
  if (!client) return false;
  try {
    const res = await (env.__OAUTH_FETCHER ?? globalThis.fetch)(REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      // The refresh token stands for the whole sign-in; its access tokens end with it.
      body: new URLSearchParams({
        token: tokens.refreshToken || tokens.accessToken,
        client_id: client.clientId,
        client_secret: client.clientSecret,
      }).toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(DASH_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

interface SignInRow {
  org_id: string;
  account_id: string;
  status: string;
  ciphertext: string | null;
  iv: string | null;
  wrapped_dek: string | null;
  dek_iv: string | null;
  kek_version: number;
  oauth_client_id: string | null;
  oauth_lock: string | null;
  oauth_expires_at: string | null;
}
const SIGN_IN_COLUMNS = "org_id, account_id, status, ciphertext, iv, wrapped_dek, dek_iv, kek_version, oauth_client_id, oauth_lock, oauth_expires_at";

async function openTokens(env: StudioApiEnv, tokenRef: string, row: SignInRow): Promise<CloudflareTokens | null> {
  if (row.ciphertext === null || row.iv === null || row.wrapped_dek === null || row.dek_iv === null) return null;
  const sealed: SealedTokenText = {
    ciphertext: row.ciphertext,
    iv: row.iv,
    wrappedDek: row.wrapped_dek,
    dekIv: row.dek_iv,
    kekVersion: Number(row.kek_version),
  };
  return JSON.parse(await openTokenText(sealed, tokenRef, env)) as CloudflareTokens;
}

/** Ends a sign-in Cloudflare no longer honours: its tokens go, and its projects' environments say so. */
async function endHere(db: D1Like, tokenRef: string, orgId: string, lock: string): Promise<void> {
  const nowIso = new Date().toISOString();
  const ended = await db
    .prepare(
      `UPDATE deploy_tokens SET status = 'revoked', revoked_at = ?, ciphertext = NULL, iv = NULL, wrapped_dek = NULL, dek_iv = NULL
       WHERE token_ref = ? AND oauth_lock = ? AND status = 'active'`,
    )
    .bind(nowIso, tokenRef, lock)
    .run();
  if (changedRows(ended) === 0) return;
  await db
    .prepare(`UPDATE project_environments SET status = 'token_revoked', updated_at = ? WHERE org_id = ? AND token_ref = ? AND ${ENVIRONMENT_OF_PROJECT_ORG}`)
    .bind(nowIso, orgId, tokenRef)
    .run();
}

export interface CurrentAccess {
  accessToken: string;
  expiresAt: number;
  accountId: string;
}

/**
 * The sign-in's access token, renewed first when it is about to end or when it is `refused` (one Cloudflare just turned
 * down). One request at a time renews: a refresh token works once, and using it twice ends the whole sign-in. The others
 * wait and take what the first one saved.
 */
export async function currentAccess(env: StudioApiEnv, tokenRef: string, refused?: string): Promise<CurrentAccess> {
  const db = env.STUDIO_DB;
  const giveUpAt = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const row = await db.prepare(`SELECT ${SIGN_IN_COLUMNS} FROM deploy_tokens WHERE token_ref = ? AND auth_kind = 'oauth'`).bind(tokenRef).first<SignInRow>();
    const tokens = row && row.status === "active" ? await openTokens(env, tokenRef, row) : null;
    if (!row || !tokens) throw new CloudflareSignInError("CLOUDFLARE_ACCESS_ENDED");
    const now = Date.now();
    const expiresAt = Date.parse(row.oauth_expires_at ?? "") || 0;
    const current = { accessToken: tokens.accessToken, expiresAt, accountId: row.account_id };
    const accepted = tokens.accessToken !== refused;
    if (accepted && expiresAt - now > RENEW_BEFORE_MS) return current;
    const stillUsable = accepted && expiresAt - now > STILL_USABLE_MS;

    const client = cloudflareSignInClient(env);
    if (!client || client.clientId !== row.oauth_client_id || !tokens.refreshToken) {
      if (stillUsable) return current;
      throw new CloudflareSignInError(client?.clientId === row.oauth_client_id ? "CLOUDFLARE_ACCESS_ENDED" : "CLOUDFLARE_SIGN_IN_OFF");
    }

    // The sealed text the renewal starts from is part of the lock's condition, so an old refresh token is never sent.
    const lock = crypto.randomUUID();
    const locked = await db
      .prepare(
        `UPDATE deploy_tokens SET oauth_lock = ?, oauth_lock_until = ?
         WHERE token_ref = ? AND status = 'active' AND ciphertext = ? AND (oauth_lock_until IS NULL OR oauth_lock_until < ?)`,
      )
      .bind(lock, new Date(now + LOCK_MS).toISOString(), tokenRef, row.ciphertext, new Date(now).toISOString())
      .run();
    if (changedRows(locked) === 0) {
      if (stillUsable) return current;
      if (now > giveUpAt) throw new CloudflareSignInError("CLOUDFLARE_SIGN_IN_UNAVAILABLE");
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }

    const renewed = await toTheEnd(renew(env, tokenRef, row, tokens.refreshToken, lock));
    if (!renewed.ok) {
      if (renewed.ended) throw new CloudflareSignInError("CLOUDFLARE_ACCESS_ENDED");
      if (stillUsable) return current;
      throw new CloudflareSignInError(renewed.clientRefused ? "CLOUDFLARE_SIGN_IN_OFF" : "CLOUDFLARE_SIGN_IN_UNAVAILABLE");
    }

    return { accessToken: renewed.accessToken, expiresAt: renewed.expiresAt, accountId: row.account_id };
  }
}

/** A renewal's lock when Cloudflare gave no clear answer: it may have made new tokens that Studio never got. */
const UNSURE = "unsure";

/** One renewal under its lock, from the question to Cloudflare to the saved row. */
async function renew(env: StudioApiEnv, tokenRef: string, row: SignInRow, refreshToken: string, lock: string) {
  const db = env.STUDIO_DB;
  const renewed = await askCloudflareForTokens(env, { grant_type: "refresh_token", refresh_token: refreshToken });
  if (!renewed.ok) {
    if (renewed.ended) await endHere(db, tokenRef, row.org_id, lock);
    else {
      await db
        .prepare("UPDATE deploy_tokens SET oauth_lock = ?, oauth_lock_until = NULL WHERE token_ref = ? AND oauth_lock = ?")
        .bind(renewed.clientRefused ? (row.oauth_lock === UNSURE ? UNSURE : null) : UNSURE, tokenRef, lock)
        .run();
    }
    return renewed;
  }
  const next: CloudflareTokens = { accessToken: renewed.accessToken, refreshToken: renewed.refreshToken || refreshToken };
  const sealed = await sealTokenText(JSON.stringify(next), env);
  const save = async () =>
    db
      .prepare(
        `UPDATE deploy_tokens SET ciphertext = ?, iv = ?, wrapped_dek = ?, dek_iv = ?, kek_version = ?, oauth_expires_at = ?, oauth_lock = NULL, oauth_lock_until = NULL
           WHERE token_ref = ? AND oauth_lock = ? AND status = 'active'`,
      )
      .bind(sealed.ciphertext, sealed.iv, sealed.wrappedDek, sealed.dekIv, sealed.kekVersion, renewed.expiresAt, tokenRef, lock)
      .run();
  // The old refresh token is spent: a write that fails once is tried again before the sign-in is lost.
  const saved = await save()
    .catch(save)
    .catch(() => null);
  const isSaved = async () => {
    if (saved !== null && changedRows(saved) > 0) return true;
    // The first write may have been made and only its answer lost.
    const now = await db
      .prepare("SELECT status, ciphertext FROM deploy_tokens WHERE token_ref = ?")
      .bind(tokenRef)
      .first<{ status: string; ciphertext: string | null }>();
    return now?.status === "active" && now.ciphertext === sealed.ciphertext;
  };
  if (!(await isSaved().catch(() => false))) {
    // Disconnected while Cloudflare answered, or it could not be saved: what it just gave must not stay alive. In the
    // second case the next use finds the old refresh token spent and ends the sign-in here too.
    await revokeAtCloudflare(env, next);
    return { ok: false as const, ended: true, clientRefused: false };
  }
  return { ok: true as const, accessToken: next.accessToken, expiresAt: Date.parse(renewed.expiresAt) };
}

type SendRequest = (request: Request) => Promise<Response>;

/** Whether Cloudflare's answer may mean the access token itself is no longer good. A missing right answers 403 too. */
async function mayBeRefusedToken(response: Response): Promise<boolean> {
  if (response.status === 401 || response.status === 403) return true;
  if (response.status !== 400) return false;
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { errors?: Array<{ code?: unknown }> } | null;
  return (body?.errors ?? []).some((error) => error.code === 6003 || error.code === 6111);
}

/**
 * Sends requests to Cloudflare. A request that carries a sign-in's stand-in is sent with the current access token, only to
 * Cloudflare's API and only for the account the person chose. When Cloudflare refuses the token (a renewal elsewhere ended
 * it), nothing was done, so the request is sent once more with the new one. Every other request passes unchanged.
 */
export function cloudflareFetch(env: StudioApiEnv | undefined, send: SendRequest): SendRequest {
  const known = new Map<string, CurrentAccess>();
  /** Sign-ins whose new access token was refused as well: renewing again would not help. */
  const hopeless = new Set<string>();
  const access = async (tokenRef: string, refused?: string) => {
    const held = known.get(tokenRef);
    if (held && refused === undefined && held.expiresAt - Date.now() > STILL_USABLE_MS) return held;
    const fresh = await currentAccess(env!, tokenRef, refused);
    known.set(tokenRef, fresh);
    return fresh;
  };
  return async (request) => {
    const bearer = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!bearer || !looksLikeSignInStandIn(bearer)) return send(request);
    const tokenRef = env?.STUDIO_DB ? await tokenRefOfStandIn(bearer, env.PX_TOKEN_KEK) : null;
    if (!tokenRef) throw new CloudflareSignInError("CLOUDFLARE_ACCESS_ENDED");

    let used = await access(tokenRef);
    const accountUrl = `${API_BASE}/accounts/${used.accountId}`.toLowerCase();
    const url = request.url.toLowerCase();
    if (!used.accountId || !(url === accountUrl || url.startsWith(`${accountUrl}/`) || url.startsWith(`${accountUrl}?`))) {
      throw new CloudflareSignInError("CLOUDFLARE_OTHER_ACCOUNT");
    }

    const body = request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer();
    const sendAs = (accessToken: string) => {
      const headers = new Headers(request.headers);
      headers.set("authorization", `Bearer ${accessToken}`);
      return send(new Request(request.url, { method: request.method, headers, body, redirect: "manual" }));
    };
    let response = await sendAs(used.accessToken);
    if (await mayBeRefusedToken(response)) {
      known.delete(tokenRef);
      const latest = await access(tokenRef);
      const unchanged = latest.accessToken === used.accessToken;
      const accountRefused = async () => {
        const headers = { authorization: `Bearer ${used.accessToken}`, accept: "application/json" };
        const probe = await send(new Request(accountUrl, { headers })).catch(() => null);
        return probe !== null && !probe.ok && (await mayBeRefusedToken(probe));
      };
      // The token still opens the account itself: this one right is missing, and a renewal would not add it.
      if (unchanged && response.status !== 401 && !(await accountRefused())) return withoutToken(response, used.accessToken);
      if (!hopeless.has(tokenRef)) {
        used = unchanged ? await access(tokenRef, used.accessToken) : latest;
        response = await sendAs(used.accessToken);
      }
      if ((await mayBeRefusedToken(response)) && (await accountRefused())) {
        hopeless.add(tokenRef);
        const error = new CloudflareSignInError("CLOUDFLARE_ACCESS_ENDED");
        error.accountRefused = true;
        throw error;
      }
    }
    return withoutToken(response, used.accessToken);
  };
}

/** A refusal's text goes into messages and logs, where nothing else would know the access token to hide it. */
async function withoutToken(response: Response, accessToken: string): Promise<Response> {
  if (response.ok) return response;
  const text = (await response.text()).split(accessToken).join("[access-token]");
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(text, { status: response.status, headers });
}

export interface DisconnectedDeployToken extends RevokeDeployTokenResult {
  /** For a sign-in: whether Cloudflare confirmed that Studio's access ended there too. */
  revokedAtCloudflare?: boolean;
}

/**
 * Disconnects a deploy token of either kind: a sign-in also ends at Cloudflare. It always ends here first; when it is not
 * certain that it ended at Cloudflare, the answer says so. Its tokens are deleted last, so what stopped halfway can be done
 * again. Null with `onlyPending` when the token is no longer pending.
 */
export async function disconnectDeployToken(
  env: StudioApiEnv,
  meta: { tokenRef: string; signedIn?: true },
  options: { orgId: string; actor: string; deployId?: string; onlyPending?: boolean },
): Promise<DisconnectedDeployToken | null> {
  const db = env.STUDIO_DB;
  const { onlyPending, ...revoke } = options;
  if (!meta.signedIn) return revokeDeployToken(db, meta.tokenRef, revoke);
  return toTheEnd(disconnectSignIn(env, meta.tokenRef, revoke, onlyPending === true));
}

/**
 * Ends a sign-in at Cloudflare; its row stays, for the caller to end or delete. Null when there is none with tokens. `told`:
 * whether Cloudflare confirmed it, for all tokens it may have given.
 */
export async function endSignInAtCloudflare(env: StudioApiEnv, tokenRef: string, orgId: string, onlyPending = false): Promise<{ told: boolean } | null> {
  // Marked before it is read: a renewal in flight can then no longer save, and ends what it got itself.
  const row = await env.STUDIO_DB.prepare(
    `UPDATE deploy_tokens SET status = 'revoked' WHERE token_ref = ? AND org_id = ? AND auth_kind = 'oauth' AND ciphertext IS NOT NULL
       ${onlyPending ? "AND pending_at IS NOT NULL" : ""} RETURNING ${SIGN_IN_COLUMNS}`,
  )
    .bind(tokenRef, orgId)
    .first<SignInRow>();
  if (!row) return null;
  const tokens = await openTokens(env, tokenRef, row).catch(() => null);
  const told = tokens !== null && (await revokeAtCloudflare(env, tokens));
  // With a lock, Cloudflare may have made tokens that are not in the row: a renewal runs now, or its answer was lost.
  return { told: told && row.oauth_lock === null };
}

async function disconnectSignIn(
  env: StudioApiEnv,
  tokenRef: string,
  options: { orgId: string; actor: string; deployId?: string },
  onlyPending: boolean,
): Promise<DisconnectedDeployToken | null> {
  const ended = await endSignInAtCloudflare(env, tokenRef, options.orgId, onlyPending);
  if (!ended && onlyPending) return null;
  const end = () => revokeDeployToken(env.STUDIO_DB, tokenRef, options);
  const revoked = await end().catch(end);
  // Without a row its tokens were gone already: Cloudflare ended the sign-in, or it was disconnected before.
  return { ...revoked, ...(ended ? { revokedAtCloudflare: ended.told } : {}) };
}

/**
 * Ends the sign-ins of an organization that nobody finished within an hour, here and at Cloudflare: the oldest `limit`, or all.
 * `unconfirmed`: how many Cloudflare did not say it ended.
 */
export async function endUnfinishedSignIns(env: StudioApiEnv, orgId: string, nowMs = Date.now(), limit = -1): Promise<{ ended: number; unconfirmed: number }> {
  const rows = await env.STUDIO_DB.prepare(
    "SELECT token_ref FROM deploy_tokens WHERE org_id = ? AND auth_kind = 'oauth' AND pending_at IS NOT NULL AND pending_at <= ? AND ciphertext IS NOT NULL ORDER BY pending_at LIMIT ?",
  )
    .bind(orgId, new Date(nowMs - 60 * 60 * 1000).toISOString(), limit)
    .all<{ token_ref: string }>();
  const count = { ended: 0, unconfirmed: 0 };
  for (const { token_ref } of rows.results ?? []) {
    const done = await disconnectDeployToken(
      env,
      { tokenRef: token_ref, signedIn: true },
      { orgId, actor: "system", deployId: "pending_expired", onlyPending: true },
    );
    if (!done) continue;
    count.ended += 1;
    if (!done.revokedAtCloudflare) count.unconfirmed += 1;
  }
  return count;
}
