// Story 16.6: connecting a Cloudflare account by signing in there: start, Cloudflare's answer, and the choice of the account.
// Nothing deploys with a sign-in until the person who made it chose an account. Without this Studio's own OAuth client
// (cloudflareSignInClient) there is no sign-in at all. The pasted token's routes: cloudflare-token-connect.ts.
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { D1Like } from "@tangebricks/sdk";
import { API_BASE } from "../../../../packages/deploy/src/provisioner/cloudflare.ts";
import type { CloudflarePermissionScope } from "../../../../packages/deploy/src/target.ts";
import { recordStudioAuditLog, resolveStudioCaller } from "../auth.ts";
import type { StudioCaller } from "../auth.ts";
import { ensureStudioD1Schema } from "../blueprint-do.ts";
import type { StudioApiEnv } from "../blueprint-do.ts";
import { computePkceS256Challenge, generateRandomBase64Url, studioOriginOf } from "../connection-oauth.ts";
import { studioDeployClientMode } from "../deploy-client.ts";
import type { StudioDeployOptions } from "../deploy-client.ts";
import { verifySignInForRoute } from "../deploy-token-verification.ts";
import { authorizeOrgTokenCustody } from "../org-token-custody.ts";
import { refuseConnectingProject } from "../project-org.ts";
import {
  CLOUDFLARE_AUTHORIZE_URL,
  CLOUDFLARE_SIGN_IN_SCOPES,
  askCloudflareForTokens,
  cloudflareSignInClient,
  endUnfinishedSignIns,
  revokeAtCloudflare,
  toTheEnd,
} from "../security/cloudflare-sign-in.ts";
import { decryptToken, getDeployTokenMetadata, markDeployTokenVerificationStatus, sealDeployToken, changedRows } from "../security/token-vault.ts";
import { completeTokenConnection } from "./cloudflare-token-connect.ts";

type Refusal = { error: { code: string; message: string } };
type SessionCaller = Extract<StudioCaller, { kind: "session" }>;

const CALLBACK_PATH = "/api/cloudflare/sign-in/callback";
const STATE_MS = 10 * 60 * 1000;
const MAX_ACCOUNTS = 200;
/** For the whole list: what follows it must still be done when the page was closed meanwhile. */
const LIST_TIMEOUT_MS = 8_000;

const StartBody = z.object({ projectId: z.string().max(128).optional(), replaceTokenRef: z.string().max(128).optional() });
const ChooseBody = z.object({ accountId: z.string().regex(/^[0-9a-f]{32}$/i) });

/** The right each scope gives, by the name the rest of Studio has for it. */
const RIGHT_OF_SCOPE: Readonly<Record<string, CloudflarePermissionScope>> = {
  "account-settings.read": "Account Settings: Read",
  "workers-scripts.write": "Workers Scripts: Edit",
  "d1.write": "D1: Edit",
  "queues.write": "Queues: Edit",
};

interface AccountChoice {
  accounts: Array<{ id: string; name: string }>;
  projectId: string | null;
  replaceTokenRef: string | null;
  /** The session the sign-in was begun in: only it goes on with it. */
  sessionId: string;
}
/** How long one check of an account may take before another choice is taken. */
const CHECK_MS = 5 * 60 * 1000;

const NOT_FOUND: Refusal = { error: { code: "CLOUDFLARE_SIGN_IN_NOT_FOUND", message: "There is no such unfinished Cloudflare sign-in of yours" } };
const BEING_CHECKED: Refusal = { error: { code: "CLOUDFLARE_ACCOUNT_BEING_CHECKED", message: "An account is being checked for this sign-in already" } };
const NOT_SET_UP: Refusal = { error: { code: "CLOUDFLARE_SIGN_IN_NOT_SET_UP", message: "This Studio has no Cloudflare sign-in. Connect with an API token." } };

async function hashOf(state: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The accounts the person let Studio into, or null when Cloudflare did not list them. */
async function listAccounts(send: (request: Request) => Promise<Response>, accessToken: string): Promise<AccountChoice["accounts"] | null> {
  const accounts: AccountChoice["accounts"] = [];
  const signal = AbortSignal.timeout(LIST_TIMEOUT_MS);
  try {
    for (let page = 1; accounts.length < MAX_ACCOUNTS; page += 1) {
      const res = await send(
        new Request(`${API_BASE}/accounts?page=${page}&per_page=50`, {
          signal,
          headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
        }),
      );
      const body = (await res.json()) as { result?: unknown; result_info?: { total_pages?: number } };
      if (!res.ok || !Array.isArray(body.result)) return null;
      for (const item of body.result as Array<{ id?: unknown; name?: unknown }>) {
        if (typeof item?.id !== "string" || !/^[0-9a-f]{32}$/i.test(item.id) || accounts.some((a) => a.id === item.id)) continue;
        accounts.push({ id: item.id, name: typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 120) : item.id });
      }
      if (body.result.length === 0 || page >= (body.result_info?.total_pages ?? 1)) break;
    }
    return accounts;
  } catch {
    return null;
  }
}

/** The unfinished sign-in with its choice, for the person who made it only, in the same session. */
async function unfinishedSignIn(db: D1Like, tokenRef: string, caller: StudioCaller) {
  if (caller.kind !== "session") return null;
  const row = await db
    .prepare(
      `SELECT org_id, scopes, oauth_choice_json FROM deploy_tokens
       WHERE token_ref = ? AND created_by = ? AND auth_kind = 'oauth' AND pending_at IS NOT NULL AND pending_at > ? AND status = 'active'`,
    )
    .bind(tokenRef, caller.author.id, new Date(Date.now() - 60 * 60 * 1000).toISOString())
    .first<{ org_id: string; scopes: string; oauth_choice_json: string | null }>();
  if (!row?.oauth_choice_json) return null;
  const { sessionId, accounts, projectId, replaceTokenRef } = JSON.parse(row.oauth_choice_json) as AccountChoice;
  if (sessionId !== caller.sessionId) return null;
  return { orgId: row.org_id, scopes: JSON.parse(row.scopes) as string[], choice: { accounts, projectId, replaceTokenRef } };
}

export function createCloudflareSignInRoutes(appOptions: { readonly deploy?: StudioDeployOptions }) {
  const router = new Hono<{ Bindings: StudioApiEnv }>();
  const send = appOptions.deploy?.fetch ?? ((request: Request) => fetch(request));

  const auditSignIn = (c: Context<{ Bindings: StudioApiEnv }>, caller: StudioCaller, orgId: string, status: string, details: Record<string, unknown>) =>
    recordStudioAuditLog(c.env.STUDIO_DB, {
      request: c.req.raw,
      orgId,
      actorType: caller.author.type,
      actorId: caller.author.id,
      action: "cloudflare_token.sign_in",
      status,
      details,
    });

  /** Why this caller may not connect Cloudflare for the organization now; the same people as may save a deploy token. */
  const cloudflareConnectRefusal = async (db: D1Like, caller: StudioCaller, orgId: string, projectId: string | null) => {
    if (caller.kind !== "session" || caller.author.type === "agent") {
      const message = "Connecting a Cloudflare deploy target requires interactive human consent in Tangebricks Studio.";
      return { error: { code: "HUMAN_CONSENT_REQUIRED", message }, status: 403 as const };
    }
    const authz = await authorizeOrgTokenCustody(db, caller, orgId, "connect");
    if (!authz.ok) return { error: authz.error, status: authz.status };
    return projectId ? await refuseConnectingProject(db, orgId, projectId) : null;
  };

  /** The same, asked again after Cloudflare took its time: the session, the role or the organization may be gone meanwhile. */
  const refusedMeanwhile = async (c: Context<{ Bindings: StudioApiEnv }>, orgId: string, projectId: string | null) => {
    const now = await resolveStudioCaller(c.env, c.req.raw);
    if (!now.ok) return { error: now.error, status: 401 as const };
    return cloudflareConnectRefusal(c.env.STUDIO_DB, now.caller, orgId, projectId);
  };

  router.post("/api/orgs/:orgId/cloudflare-sign-in/start", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    const orgId = c.req.param("orgId");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);
    const parsed = StartBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: { code: "INVALID_CLOUDFLARE_SIGN_IN_BODY", issues: parsed.error.issues } }, 400);
    const projectId = parsed.data.projectId?.trim() || null;
    const refused = await cloudflareConnectRefusal(db, resolved.caller, orgId, projectId);
    if (refused) {
      await auditSignIn(c, resolved.caller, orgId, "forbidden", { code: refused.error.code });
      return c.json({ error: refused.error }, refused.status);
    }
    const caller = resolved.caller as SessionCaller;
    const client = cloudflareSignInClient(c.env);
    if (!client) return c.json(NOT_SET_UP, 404);

    await endUnfinishedSignIns(c.env, orgId);
    const state = generateRandomBase64Url(32);
    const codeVerifier = generateRandomBase64Url(32);
    const redirectUri = `${studioOriginOf(c.req.raw, c.env)}${CALLBACK_PATH}`;
    const now = Date.now();
    await db.batch([
      db.prepare("DELETE FROM cloudflare_sign_ins WHERE expires_at < ?").bind(new Date(now).toISOString()),
      db
        .prepare(
          `INSERT INTO cloudflare_sign_ins (state_hash, org_id, user_id, session_id, project_id, replace_token_ref, code_verifier, redirect_uri, client_id, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          await hashOf(state),
          orgId,
          caller.userId,
          caller.sessionId,
          projectId,
          parsed.data.replaceTokenRef?.trim() || null,
          codeVerifier,
          redirectUri,
          client.clientId,
          new Date(now + STATE_MS).toISOString(),
        ),
    ]);
    const url = new URL(CLOUDFLARE_AUTHORIZE_URL);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: redirectUri,
      scope: CLOUDFLARE_SIGN_IN_SCOPES.join(" "),
      state,
      code_challenge: await computePkceS256Challenge(codeVerifier),
      code_challenge_method: "S256",
    }).toString();
    return c.json({ authorizeUrl: url.toString() }, 200, { "cache-control": "no-store" });
  });

  // Cloudflare sends the browser here. The answer is always Studio's own page, with the sign-in to finish or a code it knows.
  router.get("/api/cloudflare/sign-in/callback", async (c) => {
    const back = (params: Record<string, string>) => {
      const query = new URLSearchParams({ nav: "connections", wizard: "connect-cloudflare", ...params });
      return new Response(null, {
        status: 303,
        headers: { location: `/?${query.toString()}`, "cache-control": "no-store", "referrer-policy": "no-referrer" },
      });
    };
    const failed = (code: string) => back({ signInError: code });
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);
    const state = c.req.query("state") ?? "";
    // The state ends here, however the sign-in goes on.
    const signIn = state
      ? await db
          .prepare(
            `DELETE FROM cloudflare_sign_ins WHERE state_hash = ?
             RETURNING org_id, user_id, session_id, project_id, replace_token_ref, code_verifier, redirect_uri, client_id, expires_at`,
          )
          .bind(await hashOf(state))
          .first<{
            org_id: string;
            user_id: string;
            session_id: string;
            project_id: string | null;
            replace_token_ref: string | null;
            code_verifier: string;
            redirect_uri: string;
            client_id: string;
            expires_at: string;
          }>()
      : null;
    if (!signIn) return failed("CLOUDFLARE_SIGN_IN_USED");
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return failed(resolved.suspendedPerson ? resolved.error.code : "CLOUDFLARE_SIGN_IN_OTHER_SESSION");
    const { caller } = resolved;
    const orgId = signIn.org_id;
    const refuse = async (code: string) => {
      await auditSignIn(c, caller, orgId, "forbidden", { code });
      return failed(code);
    };
    if (caller.kind !== "session" || caller.userId !== signIn.user_id || caller.sessionId !== signIn.session_id)
      return refuse("CLOUDFLARE_SIGN_IN_OTHER_SESSION");
    if (!(Date.parse(signIn.expires_at) >= Date.now())) return failed("CLOUDFLARE_SIGN_IN_USED");
    const refused = await cloudflareConnectRefusal(db, caller, orgId, signIn.project_id);
    if (refused) return refuse(refused.error.code);
    if (cloudflareSignInClient(c.env)?.clientId !== signIn.client_id) return failed("CLOUDFLARE_SIGN_IN_NOT_SET_UP");
    const code = c.req.query("code") ?? "";
    if (!code) return failed(c.req.query("error") === "access_denied" ? "CLOUDFLARE_SIGN_IN_CANCELLED" : "CLOUDFLARE_SIGN_IN_FAILED");

    // From here to the saved row (or the access given back) it goes on also when the person closes the page.
    const finish = async () => {
      const tokens = await askCloudflareForTokens(c.env, {
        grant_type: "authorization_code",
        code,
        redirect_uri: signIn.redirect_uri,
        code_verifier: signIn.code_verifier,
      });
      if (!tokens.ok) {
        const why = tokens.clientRefused ? "CLOUDFLARE_SIGN_IN_CLIENT_REFUSED" : "CLOUDFLARE_SIGN_IN_FAILED";
        await auditSignIn(c, caller, orgId, "failed", { code: why });
        // Without a clear refusal, Cloudflare may have given access that never arrived.
        return back({ signInError: why, ...(tokens.ended || tokens.clientRefused ? {} : { accessLeft: "1" }) });
      }
      // From here on Studio holds access: whatever stops the sign-in gives it back.
      const giveUp = async (why: string) => {
        const revokedAtCloudflare = await revokeAtCloudflare(c.env, tokens);
        await auditSignIn(c, caller, orgId, "failed", { code: why, revokedAtCloudflare });
        // The page then says how to take the access away at Cloudflare.
        return back({ signInError: why, ...(revokedAtCloudflare ? {} : { accessLeft: "1" }) });
      };
      try {
        if (!tokens.refreshToken) return await giveUp("CLOUDFLARE_SIGN_IN_CLIENT_REFUSED");
        // In the explicit test mode, Cloudflare is reachable only through an injected fetch: never the real API by default.
        const reachable = studioDeployClientMode(c.env) !== "fake" || appOptions.deploy?.fetch !== undefined;
        const accounts = reachable ? await listAccounts(send, tokens.accessToken) : null;
        if (!accounts) return await giveUp("CLOUDFLARE_SIGN_IN_FAILED");
        if (accounts.length === 0) return await giveUp("CLOUDFLARE_SIGN_IN_NO_ACCOUNT");
        const refusedNow = await refusedMeanwhile(c, orgId, signIn.project_id);
        if (refusedNow) return await giveUp(refusedNow.error.code);
        const choice: AccountChoice = { accounts, projectId: signIn.project_id, replaceTokenRef: signIn.replace_token_ref, sessionId: signIn.session_id };
        const saved = await sealDeployToken(
          db,
          {
            orgId,
            createdBy: caller.author.id,
            plaintextToken: JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken }),
            scopes: (tokens.scopes ?? [...CLOUDFLARE_SIGN_IN_SCOPES]).flatMap((scope) => RIGHT_OF_SCOPE[scope] ?? []),
            pending: true,
            signIn: { clientId: signIn.client_id, expiresAt: tokens.expiresAt, choiceJson: JSON.stringify(choice) },
          },
          c.env,
        );
        return back({ signIn: saved.tokenRef });
      } catch (error) {
        console.error("saving a Cloudflare sign-in failed:", error instanceof Error ? error.name : "unknown");
        return await giveUp("CLOUDFLARE_SIGN_IN_FAILED");
      }
    };
    return toTheEnd(finish());
  });

  router.get("/api/cloudflare/sign-in/:tokenRef", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);
    const pending = await unfinishedSignIn(db, c.req.param("tokenRef"), resolved.caller);
    if (!pending) return c.json(NOT_FOUND, 404);
    const refused = await cloudflareConnectRefusal(db, resolved.caller, pending.orgId, pending.choice.projectId);
    if (refused) return c.json({ error: refused.error }, refused.status);
    return c.json({ tokenRef: c.req.param("tokenRef"), orgId: pending.orgId, ...pending.choice }, 200, { "cache-control": "no-store" });
  });

  router.post("/api/cloudflare/sign-in/:tokenRef/account", async (c) => {
    const resolved = await resolveStudioCaller(c.env, c.req.raw);
    if (!resolved.ok) return c.json({ error: resolved.error }, 401);
    const { caller } = resolved;
    const tokenRef = c.req.param("tokenRef");
    const db = c.env.STUDIO_DB;
    await ensureStudioD1Schema(db);
    const pending = await unfinishedSignIn(db, tokenRef, caller);
    if (!pending) return c.json(NOT_FOUND, 404);
    const { orgId, choice } = pending;
    const refused = await cloudflareConnectRefusal(db, caller, orgId, choice.projectId);
    if (refused) {
      await auditSignIn(c, caller, orgId, "forbidden", { tokenRef, code: refused.error.code });
      return c.json({ error: refused.error }, refused.status);
    }
    const parsed = ChooseBody.safeParse(await c.req.json().catch(() => null));
    const account = parsed.success ? choice.accounts.find((a) => a.id.toLowerCase() === parsed.data.accountId.toLowerCase()) : undefined;
    if (!account) {
      return c.json({ error: { code: "CLOUDFLARE_ACCOUNT_NOT_OFFERED", message: "Choose one of the accounts you let Studio into at Cloudflare" } }, 400);
    }
    // One choice at a time: the account a sign-in is checked for is the one it is connected with.
    const now = Date.now();
    let checkedUntil = now + CHECK_MS;
    const taken = await db
      .prepare(
        `UPDATE deploy_tokens SET account_id = ?, account_name = ?, oauth_choice_json = json_set(oauth_choice_json, '$.checkedUntil', ?)
         WHERE token_ref = ? AND org_id = ? AND pending_at IS NOT NULL AND COALESCE(json_extract(oauth_choice_json, '$.checkedUntil'), 0) < ?`,
      )
      .bind(account.id, account.name, checkedUntil, tokenRef, orgId, now)
      .run();
    if (changedRows(taken) === 0) {
      return c.json(BEING_CHECKED, 409);
    }
    const chooseAgain = () =>
      db
        .prepare(
          `UPDATE deploy_tokens SET account_id = '', oauth_choice_json = json_remove(oauth_choice_json, '$.checkedUntil')
           WHERE token_ref = ? AND org_id = ? AND pending_at IS NOT NULL AND json_extract(oauth_choice_json, '$.checkedUntil') = ?`,
        )
        .bind(tokenRef, orgId, checkedUntil)
        .run();
    try {
      const standIn = await decryptToken(db, tokenRef, { actor: caller.author.id, deployId: "sign_in", action: "verify" }, c.env, { allowPending: true });
      const verified = await verifySignInForRoute(c.env, standIn, { ...account, rights: pending.scopes }, appOptions.deploy);
      if (!verified.ok) return verified.response;
      const verification = verified.report;
      if (!verification.ok) {
        await auditSignIn(c, caller, orgId, "failed", { tokenRef, code: "MISSING_REQUIRED_PERMISSIONS", accountId: account.id });
        return c.json(
          {
            verification,
            error: {
              code: "MISSING_REQUIRED_PERMISSIONS",
              message: verification.summaryMessage,
              missingPermissionIds: verification.missingPermissionIds,
              missingPermissionLabels: verification.missingPermissionLabels,
              permissions: verification.permissions,
            },
          },
          422,
        );
      }
      const refusedNow = await refusedMeanwhile(c, orgId, choice.projectId);
      if (refusedNow) return c.json({ error: refusedNow.error }, refusedNow.status);
      // A check that took too long is not the one that counts any more: another account may have been chosen.
      const until = Date.now() + CHECK_MS;
      const stillTaken = await db
        .prepare(
          `UPDATE deploy_tokens SET oauth_choice_json = json_set(oauth_choice_json, '$.checkedUntil', ?)
           WHERE token_ref = ? AND org_id = ? AND pending_at IS NOT NULL AND json_extract(oauth_choice_json, '$.checkedUntil') = ?`,
        )
        .bind(until, tokenRef, orgId, checkedUntil)
        .run();
      if (changedRows(stillTaken) === 0) return c.json(BEING_CHECKED, 409);
      checkedUntil = until;
      await markDeployTokenVerificationStatus(db, tokenRef, "active", undefined, { ok: true, status: "active", isGlobalApiKey: false, missingPermissions: [] });
      const metadata = await getDeployTokenMetadata(db, tokenRef, orgId);
      const connected = metadata
        ? await completeTokenConnection(c.env, {
            orgId,
            actor: caller.author,
            metadata,
            requestedProject: choice.projectId,
            replaceTokenRef: choice.replaceTokenRef ?? undefined,
          })
        : null;
      if (!connected) return c.json(NOT_FOUND, 404);
      await db.prepare("UPDATE deploy_tokens SET oauth_choice_json = NULL WHERE token_ref = ?").bind(tokenRef).run();
      const token = await getDeployTokenMetadata(db, tokenRef, orgId);
      return c.json({ ok: true, token, tokenRef, orgId, accountId: account.id, accountName: account.name, verification, ...connected }, 201);
    } finally {
      // Still pending: nothing was connected, so another account can be chosen.
      await chooseAgain();
    }
  });

  return router;
}
