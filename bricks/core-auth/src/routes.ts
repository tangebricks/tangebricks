import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { allowedOriginsFromEnv, createHttpGuard, isOriginAllowed, withD1Retry } from "@tangebricks/sdk";
import type { AccountDeletionGuard, ConnectedAppsEnder, TransactionalEmailSender } from "@tangebricks/sdk";
import { PASSKEY_MANAGE_PATHS, createBetterAuth, normalizeAuthHeaders, passkeyRelyingParty } from "./auth.ts";
import type { AuthEnv } from "./auth.ts";
import { registerNativeRevocation, revokingOf } from "./connected-apps.ts";
import { passkey as passkeyPlugin } from "@better-auth/passkey";
import { authSubpath, blockedAuthPath, passwordsDisabledBody, resolveAuthProfile } from "./profile.ts";
import { requireAuth, type AuthAppEnv } from "./middleware.ts";
import { copyAuthHeaders, crossSiteRefusal } from "./sign-in-http.ts";
import { appleFormToVisit, appleNameCookie, configuredSocialProviders, reportSocialSetup, sameRefusal, withAppleName } from "./social-sign-in.ts";
import { registerAccountRoutes } from "./account-routes.ts";
import { endAccessStatements } from "./end-access.ts";
import { registerTwoFactorRoutes, secondFactorCodeRefusal, twoFactorAnswer } from "./two-factor-routes.ts";
import { mayUnlink, returnAddressRefusal } from "./provider-links.ts";
import type { ProviderTokenOptions } from "./provider-tokens.ts";
import { twoFactorOn } from "./two-factor.ts";
import type { PendingSecondFactor } from "./two-factor.ts";
import { STEP_UP_CHECKS, emailProven, stepUpRefusal } from "./step-up.ts";

export interface AuthRoutesOptions {
  sessionDuration?: number;
  /**
   * Story 3.3: the `transactional-email` capability (`$capability: transactional-email.transactionalEmail`, wired when an
   * enabled brick provides it). With it, password reset (`/auth/request-password-reset`, `/auth/reset-password`) and
   * email sign-in links (`/auth/sign-in/magic-link`, `/auth/magic-link/confirm`) work; without it they are off.
   */
  mailer?: TransactionalEmailSender;
  /**
   * Story 6.17: the auth profile (setting `authProfile`). `"free"` (the default, and what any other value means: fail
   * closed): passwordless only, password routes answer 403 PASSWORDS_DISABLED. `"paid"`: passwords too.
   */
  authProfile?: string;
  /** Story 6.17: Turnstile's site key (public), for the app's page; listed by GET /auth/methods. */
  turnstileSiteKey?: string;
  /**
   * Story 6.17: the setting `passwords`: true states that the app needs passwords. With the free profile that is a
   * contradiction, refused when the routes are built (the assembler refuses it earlier, from the manifest's settingRules).
   */
  passwords?: boolean;
  /**
   * Story 14.7: the `account-deletion-guard` capability (multi-workspace provides it): refuses the deletion of an account
   * that is the last owner of a workspace, and removes the user's memberships with the account.
   */
  accountDeletionGuard?: AccountDeletionGuard;
  /** Story 14.10: the `connected-apps` capability (mcp-oauth provides it): revoking sessions also ends the apps they connected. */
  connectedApps?: ConnectedAppsEnder;
  /**
   * Story 14.21: only for an app that calls GitHub's or Google's API for its users: which of the two, with which scopes. Its
   * tokens are then stored, encrypted; read one on the server with `providerAccessToken`. Left out, no token is stored.
   */
  providerTokens?: ProviderTokenOptions;
}

/** Story 6.18: how many expired verification rows one sign-in-options request removes (a bounded sweep). */
export const VERIFICATION_SWEEP_LIMIT = 50;

/**
 * Story 6.18 (security review): asking for passkey sign-in options writes a challenge row to the verification table for
 * anyone. Each such request also removes up to VERIFICATION_SWEEP_LIMIT expired rows (of any kind; expired rows are dead),
 * so the table does not grow without bound. Never throws: a failed sweep only logs.
 */
export async function sweepExpiredVerifications(db: AuthEnv["DB"], now: Date = new Date()): Promise<void> {
  try {
    await db
      .prepare('DELETE FROM "verification" WHERE "id" IN (SELECT "id" FROM "verification" WHERE "expiresAt" < ? LIMIT ?)')
      .bind(now.toISOString(), VERIFICATION_SWEEP_LIMIT)
      .run();
  } catch {
    console.error("core-auth: verification sweep skipped: SWEEP_FAILED");
  }
}

/** The Worker's waitUntil, when the request has an execution context (a deployed Worker); undefined in a bare fetch. */
function waitUntilOf(c: Context<AuthAppEnv>): ((task: Promise<unknown>) => void) | undefined {
  try {
    const ctx = c.executionCtx;
    return typeof ctx?.waitUntil === "function" ? (task) => ctx.waitUntil(task) : undefined;
  } catch {
    return undefined;
  }
}

// The bodies of the routes, exported for the manifest (`httpRoutes`, body.from).
export { DeleteAccountBody, EmailChangeConfirmBody, EmailChangeRequestBody } from "./account-routes.ts";
export { CodeBody, VerifyBody } from "./two-factor-routes.ts";

export const SignupBody = z.object({
  email: z.string().email().max(255),
  password: z.string().min(8).max(256),
  displayName: z.string().min(1).max(120).optional(),
  name: z.string().min(1).max(120).optional(),
});

export const LoginBody = z.object({
  email: z.string().email().max(255),
  password: z.string().min(1).max(256),
});

export const ConfirmBody = z.object({ token: z.string().min(1).max(256) });

/** The caller's session as Better Auth reads it: null without one, "failed" when it could not be read (never "no session"). */
async function readSession(auth: ReturnType<typeof createBetterAuth>, c: Context<AuthAppEnv>) {
  const { headers } = normalizeAuthHeaders(c.req.raw.headers);
  const current = await withD1Retry(() => auth.api.getSession({ headers })).catch(() => "failed" as const);
  return current === "failed" || (current?.session && current.user) ? current : null;
}

const sessionUnavailable = (c: Context<AuthAppEnv>) => c.json({ error: { code: "SESSION_UNAVAILABLE", message: "try again later" } }, 503);

/** Story 6.18: whether a passkey ceremony can work for a request: the relying party is known and is this request's host. */
function passkeysWorkHere(env: AuthEnv, requestUrl: string): boolean {
  const url = new URL(requestUrl);
  const rp = passkeyRelyingParty(env, url.origin);
  return !("error" in rp) && rp.rpID === url.hostname;
}

export function createAuthRoutes(options: AuthRoutesOptions = {}): Hono<AuthAppEnv> {
  const sessionDuration = options.sessionDuration ?? 86400;
  const profile = resolveAuthProfile(options.authProfile);
  if (options.passwords === true && profile !== "paid") {
    throw new Error('core-auth: passwords: true needs authProfile "paid" (no OWASP password hash fits the Workers Free CPU limit)');
  }
  const passwords = profile === "paid";
  const router = new Hono<AuthAppEnv>();

  // CSRF (Origin check on cookie-authenticated writes) and the CORS allow-list (PX_ALLOWED_ORIGINS) for the auth
  // routes. The assembled entry mounts the same guard on all of /api.
  router.use("/auth/*", createHttpGuard());

  // Story 6.17: the auth profile. On "free" every password route answers 403 PASSWORDS_DISABLED (pointing at the
  // passwordless methods) before Better Auth is reached; on any profile the email-code password reset and email change
  // are not offered, and an email code can be asked for only to sign in.
  router.use("/auth/*", async (c, next) => {
    const blocked = blockedAuthPath(c.req.path, passwords);
    if (blocked === "passwords") return c.json(passwordsDisabledBody(), 403);
    if (blocked === "not-offered") return c.json({ error: { code: "NOT_FOUND", message: "this auth endpoint is not offered" } }, 404);
    if (c.req.method === "POST" && authSubpath(c.req.path) === "/email-otp/send-verification-otp") {
      const body = (await c.req.raw
        .clone()
        .json()
        .catch(() => null)) as { type?: unknown } | null;
      if (!body || body.type !== "sign-in") {
        return c.json({ error: { code: "OTP_TYPE_REFUSED", message: 'type must be "sign-in"' } }, 400);
      }
    }
    await next();
  });

  // Story 14.9: a return address has one reading, and the last way in stays (Better Auth's own answer for that). A
  // callback names none: its address was checked when the sign-in started.
  router.use("/auth/*", async (c, next) => {
    const sub = authSubpath(c.req.path);
    if (sub?.startsWith("/callback/")) return next();
    const refused = await returnAddressRefusal(c.req.raw);
    if (refused) return c.json({ error: { code: "VALIDATION_ERROR", message: refused.message } }, refused.status);
    if (sub !== "/unlink-account" || c.req.method !== "POST") return next();
    const current = await readSession(createBetterAuth(c.env, c.req.url, sessionDuration), c);
    if (current === "failed") return sessionUnavailable(c);
    const body = (await c.req.raw
      .clone()
      .json()
      .catch(() => null)) as { accountId?: unknown } | null;
    if (current && !(await mayUnlink(c.env, current.user, body?.accountId, { mailer: options.mailer, passwords }))) {
      return c.json({ code: "FAILED_TO_UNLINK_LAST_ACCOUNT", message: "You can't unlink your last account" }, 400);
    }
    return next();
  });

  // Story 6.17: what this app offers for signing in, for its page (no secret in it: the Turnstile site key is public).
  router.get("/auth/methods", (c) => {
    reportSocialSetup(c.env);
    return c.json({
      profile,
      passwords,
      emailOtp: Boolean(options.mailer),
      magicLink: Boolean(options.mailer),
      // Story 6.18: on whenever the app's origin is known (PX_APP_BASE_URL, or a trusted request origin) and this request is
      // on its host (a passkey is bound to that host: on another one, a custom domain for example, it cannot work).
      passkeys: passkeysWorkHere(c.env, c.req.url),
      social: Object.keys(configuredSocialProviders(c.env)).sort(),
      turnstileSiteKey: options.turnstileSiteKey && options.turnstileSiteKey.length > 0 ? options.turnstileSiteKey : null,
    });
  });

  // Story 14.9: a provider that is not configured has no callback, and Apple's form post becomes a visit (see there).
  router.use("/auth/callback/:provider", async (c, next) => {
    const provider = c.req.param("provider") as string;
    if (!Object.hasOwn(configuredSocialProviders(c.env), provider)) return c.json({ error: { code: "NOT_FOUND", message: "this sign-in is not set up" } }, 404);
    if (provider === "apple" && c.req.method === "POST") return appleFormToVisit(c.req.raw);
    if (provider !== "apple" && provider !== "microsoft") return next();
    if (provider === "apple") c.req.raw = withAppleName(c.req.raw);
    await next();
    if (provider === "apple") c.header("set-cookie", appleNameCookie(c.req.path, ""), { append: true });
    const location = c.res.headers.get("location");
    if (location) c.header("location", sameRefusal(location, c.req.url));
  });

  router.post("/auth/signup", async (c) => {
    const parsed = SignupBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: { code: "VALIDATION_ERROR", message: "invalid signup body" }, issues: parsed.error.issues }, 400);
    }

    const auth = createBetterAuth(c.env, c.req.url, sessionDuration, undefined, { passwords });
    const displayName = parsed.data.displayName ?? parsed.data.name ?? parsed.data.email.split("@")[0] ?? "User";
    const res = await auth.api.signUpEmail({
      body: {
        email: parsed.data.email,
        password: parsed.data.password,
        name: displayName,
      },
      headers: c.req.raw.headers,
      asResponse: true,
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { message?: string; code?: string };
      const isDuplicate =
        res.status === 422 ||
        res.status === 409 ||
        errBody.code === "USER_ALREADY_EXISTS" ||
        errBody.code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL" ||
        (errBody.message ?? "").toLowerCase().includes("already exists");
      return c.json(
        { error: { code: isDuplicate ? "USER_ALREADY_EXISTS" : (errBody.code ?? "SIGNUP_FAILED"), message: errBody.message ?? "sign-up failed" } },
        isDuplicate ? 409 : 400,
      );
    }

    copyAuthHeaders(res.headers, c);
    const data = (await res.json()) as {
      token: string;
      user: { id: string; email: string; name: string; emailVerified?: boolean; createdAt?: string };
    };
    const expiresAt = new Date(Date.now() + sessionDuration * 1000).toISOString();
    return c.json(
      {
        token: data.token,
        user: {
          id: data.user.id,
          email: data.user.email,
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

  router.post("/auth/login", async (c) => {
    const parsed = LoginBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json({ error: { code: "VALIDATION_ERROR", message: "invalid login body" }, issues: parsed.error.issues }, 400);
    }

    // Story 6.10: a rehash of a legacy password hash runs after the answer (waitUntil) where the Worker has one.
    const background = waitUntilOf(c);
    let pending: PendingSecondFactor | undefined;
    const auth = createBetterAuth(c.env, c.req.url, sessionDuration, undefined, {
      passwords,
      ...(background ? { background } : {}),
      onSecondFactorRequired: (p) => (pending = p),
    });
    const res = await auth.api.signInEmail({
      body: {
        email: parsed.data.email,
        password: parsed.data.password,
      },
      headers: c.req.raw.headers,
      asResponse: true,
    });

    if (pending) return twoFactorAnswer(c, pending);
    if (!res.ok) {
      return c.json({ error: { code: "INVALID_CREDENTIALS", message: "invalid email or password" } }, 401);
    }

    copyAuthHeaders(res.headers, c);
    const data = (await res.json()) as {
      token: string;
      user: { id: string; email: string; name: string };
    };
    const expiresAt = new Date(Date.now() + sessionDuration * 1000).toISOString();
    return c.json({
      token: data.token,
      user: {
        id: data.user.id,
        email: data.user.email,
        displayName: data.user.name,
      },
      session: {
        token: data.token,
        expiresAt,
      },
    });
  });

  router.post("/auth/logout", requireAuth, async (c) => {
    const { headers, presentedCredentials } = normalizeAuthHeaders(c.req.raw.headers);
    if (presentedCredentials) {
      const auth = createBetterAuth(c.env, c.req.url, sessionDuration);
      const res = await auth.api.signOut({ headers, asResponse: true }).catch(() => null);
      if (res) {
        copyAuthHeaders(res.headers, c);
      }
    }
    return c.json({ ok: true });
  });

  router.get("/auth/me", requireAuth, async (c) => {
    const user = c.get("user") as { uid: string; email?: string; displayName?: string };
    const authSession = c.get("authSession");
    return c.json({
      user: {
        id: user.uid,
        email: authSession?.email ?? user.email ?? null,
        displayName: authSession?.displayName ?? user.displayName ?? null,
      },
      session: authSession
        ? {
            id: authSession.id,
            expiresAt: authSession.expiresAt,
          }
        : null,
    });
  });

  // Story 3.3: Better Auth's GET sign-in link endpoint stays, behind the cross-site rule.
  router.use("/auth/magic-link/verify", async (c, next) => {
    const refused = crossSiteRefusal(c);
    if (refused) return refused;
    await next();
  });

  // Story 3.3: completes an emailed sign-in link. The link opens the app's page with the token in the fragment; the user
  // confirms there, and the page posts the token here from the app's own origin. The token is checked (single use) by
  // Better Auth's verify, called inside this Worker, so it never appears in a request URL. 400 INVALID_TOKEN for a bad,
  // expired or used token.
  router.post("/auth/magic-link/confirm", async (c) => {
    if (!options.mailer) return c.notFound();
    const refused = crossSiteRefusal(c);
    if (refused) return refused;
    if (!isOriginAllowed(c.req.header("origin"), c.req.url, allowedOriginsFromEnv(c.env))) {
      return c.json({ error: { code: "ORIGIN_REFUSED", message: "sign-in links are completed from the app's own origin only" } }, 403);
    }
    const parsed = ConfirmBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: "VALIDATION_ERROR", message: "token is required" } }, 400);
    let pending: PendingSecondFactor | undefined;
    const auth = createBetterAuth(c.env, c.req.url, sessionDuration, c.req.raw.headers, {
      mailer: options.mailer,
      passwords,
      onSecondFactorRequired: (p) => (pending = p),
    });
    const verify = new URL("/api/auth/magic-link/verify", c.req.url);
    verify.searchParams.set("token", parsed.data.token);
    const { headers } = normalizeAuthHeaders(c.req.raw.headers);
    headers.delete("content-type");
    headers.delete("content-length");
    const res = await auth.handler(new Request(verify, { method: "GET", headers }));
    if (pending) return twoFactorAnswer(c, pending);
    if (res.status !== 200) {
      return c.json({ error: { code: "INVALID_TOKEN", message: "the sign-in link is invalid, expired or already used" } }, 400);
    }
    copyAuthHeaders(res.headers, c);
    const data = (await res.json()) as { user: { id: string; email: string; name?: string | null } };
    return c.json({ ok: true, user: { id: data.user.id, email: data.user.email, displayName: data.user.name ?? null } });
  });

  // Story 6.18 (security review): changing a user's passkeys (adding, renaming, removing) needs a verified email and a
  // session signed in within STEP_UP_SECONDS: a stolen older session cannot add a backdoor passkey or remove the
  // owner's, and an account whose email was never proven (a password sign-up on paid, a provider that did not verify it)
  // cannot add one that would outlive the mailbox owner's first code sign-in. Without a session that this guard itself has
  // read, nothing goes on to Better Auth, which could see one where the guard saw none.
  router.use("/auth/passkey/*", async (c, next) => {
    const sub = authSubpath(c.req.path);
    if (!sub || !PASSKEY_MANAGE_PATHS.has(sub)) return next();
    const auth = createBetterAuth(c.env, c.req.url, sessionDuration);
    const current = await readSession(auth, c);
    if (current === "failed") return sessionUnavailable(c);
    if (!current) return c.json({ error: { code: "UNAUTHENTICATED", message: "unauthenticated" } }, 401);
    const refusal = await stepUpRefusal(
      c,
      {
        userId: current.user.id,
        sessionId: current.session.id,
        emailVerified: Boolean(current.user.emailVerified),
        signedInAt: current.session.createdAt,
      },
      "changing passkeys",
      [emailProven, ...STEP_UP_CHECKS],
    );
    if (refusal) return c.json({ error: refusal }, 403);
    // Story 14.8: a passkey signs in without the second step, so with two-factor on, adding one needs a code in the request
    // itself. Better Auth's `createSession` is refused: it stores the passkey first, then fails for want of a second factor.
    if (sub === "/passkey/verify-registration" && (await twoFactorOn(c.env.DB, current.user.id))) {
      const body = (await c.req.raw
        .clone()
        .json()
        .catch(() => null)) as { createSession?: unknown } | null;
      if (body?.createSession) return c.json({ error: { code: "VALIDATION_ERROR", message: "createSession is not offered with two-factor sign-in on" } }, 400);
      const refused = await secondFactorCodeRefusal(c, { mailer: options.mailer, backgroundOf: waitUntilOf }, current.user, body, "adding a passkey");
      if (refused) return refused;
    }
    return next();
  });

  // Story 14.8: Better Auth's password change with `revokeOtherSessions` ends every session and makes a new one, which a user
  // with two-factor on may not get that way. For them the password changes and every session but this one ends.
  router.use("/auth/change-password", async (c, next) => {
    if (c.req.method !== "POST") return next();
    const body = (await c.req.raw
      .clone()
      .json()
      .catch(() => null)) as Record<string, unknown> | null;
    if (!body?.revokeOtherSessions) return next();
    const auth = createBetterAuth(c.env, c.req.url, sessionDuration, c.req.raw.headers, { passwords });
    const current = await readSession(auth, c);
    if (current === "failed") return sessionUnavailable(c);
    if (!current || !(await twoFactorOn(c.env.DB, current.user.id))) return next();
    const { headers } = normalizeAuthHeaders(c.req.raw.headers);
    headers.delete("content-length");
    const res = await auth.handler(new Request(c.req.url, { method: "POST", headers, body: JSON.stringify({ ...body, revokeOtherSessions: false }) }));
    if (!res.ok) return res;
    try {
      await withD1Retry(() =>
        c.env.DB.batch([
          ...endAccessStatements(c.env.DB, current.user.id, current.session.id),
          ...(options.connectedApps?.allButStatements(c.env.DB, current.user.id, "") ?? []),
        ]),
      );
    } catch {
      // The password did change, so this is not an error; the caller has to sign the others out again.
      console.error("core-auth: password changed, but the other sessions were not revoked: REVOKE_FAILED");
      return c.json({ ...((await res.json()) as Record<string, unknown>), otherSessionsRevoked: false });
    }
    return res;
  });

  // Story 14.7: the caller's own sessions, email change and account deletion.
  registerAccountRoutes(router, {
    sessionDuration,
    passwords,
    backgroundOf: waitUntilOf,
    ...(options.mailer ? { mailer: options.mailer } : {}),
    ...(options.accountDeletionGuard ? { accountDeletionGuard: options.accountDeletionGuard } : {}),
    ...(options.connectedApps ? { connectedApps: options.connectedApps } : {}),
  });

  // Story 14.8: the second step of a sign-in, and a user's own two-factor settings.
  registerTwoFactorRoutes(router, {
    sessionDuration,
    passwords,
    backgroundOf: waitUntilOf,
    ...(options.mailer ? { mailer: options.mailer } : {}),
    ...(options.connectedApps ? { connectedApps: options.connectedApps } : {}),
  });

  if (options.connectedApps)
    registerNativeRevocation(router, options.connectedApps, authSubpath, (c) => readSession(createBetterAuth(c.env, c.req.url, sessionDuration), c));

  // Better Auth's own endpoints (sign-in/up, OAuth, password reset, session management). Their answers, errors included,
  // keep Better Auth's shape (`{ code, message }`), which its client library reads; the routes above are this brick's.
  router.all("/auth/*", async (c) => {
    // Story 3.3: mail goes after the answer; story 6.10: so does the rehash of a legacy password hash on sign-in.
    const background = waitUntilOf(c);
    // Story 6.18: the passkey plugin only for the passkey endpoints (and only where a ceremony can work).
    const sub = authSubpath(c.req.path);
    const passkey = sub?.startsWith("/passkey/") && passkeysWorkHere(c.env, c.req.url) ? passkeyPlugin : undefined;
    let pending: PendingSecondFactor | undefined;
    const revoking = revokingOf(c.req.raw);
    const auth = createBetterAuth(c.env, c.req.url, sessionDuration, c.req.raw.headers, {
      passwords,
      onSecondFactorRequired: (p) => (pending = p),
      ...(revoking ? { revoking } : {}),
      ...(options.mailer ? { mailer: options.mailer } : {}),
      ...(background ? { background } : {}),
      ...(passkey ? { passkey } : {}),
      ...(options.connectedApps ? { connectedApps: options.connectedApps } : {}),
      providerTokens: options.providerTokens,
    });
    if (sub === "/passkey/generate-authenticate-options" && c.req.method === "GET") {
      const sweep = sweepExpiredVerifications(c.env.DB);
      if (background) background(sweep);
      else await sweep;
    }
    const { headers } = normalizeAuthHeaders(c.req.raw.headers);
    const req = new Request(c.req.url, {
      method: c.req.method,
      headers,
      body: c.req.method === "GET" || c.req.method === "HEAD" ? undefined : c.req.raw.body,
    });
    const res = await auth.handler(req);
    // Story 14.8: the first step succeeded for a user with two-factor on: no session was made, whatever the endpoint.
    if (pending) return twoFactorAnswer(c, pending);
    // Story 14.21: Better Auth keeps the status of the error that became a redirect to the app's page.
    if (res.status === 409 && res.headers.has("location")) return new Response(null, { status: 302, headers: res.headers });
    return res;
  });

  return router;
}
