import type { Context, MiddlewareHandler } from "hono";
import { SECOND_FACTOR_VAR } from "@tangebricks/sdk";
import type { AuthUser, SecondFactorState } from "@tangebricks/sdk";
import { resolveAuthSession } from "./auth.ts";
import type { AuthEnv, AuthSession } from "./auth.ts";
import { STEP_UP_SECONDS } from "./step-up.ts";
import { secondFactorTime, twoFactorOn } from "./two-factor.ts";

declare module "hono" {
  interface ContextVariableMap {
    authSession?: {
      id: string;
      userId: string;
      email: string;
      displayName: string | null;
      expiresAt: string;
      /** Story 14.7: read by the step-up; absent (another identity set the session) means refused. */
      signedInAt?: string;
      emailVerified?: boolean;
    };
  }
}

/** What the core-auth middleware and routes read and write on the request context. */
export type AuthAppEnv = { Bindings: AuthEnv; Variables: { user?: AuthUser } };

/** Sets the signed-in user, their session and (story 14.8) how to ask about their second factor. */
function setIdentity(c: Context<AuthAppEnv>, user: AuthUser, session: AuthSession): void {
  c.set("user", {
    uid: user.id,
    email: user.email,
    displayName: user.displayName ?? undefined,
    // Story 14.49: always said, so that a brick never has to guess about an address nobody has proven.
    emailVerified: user.emailVerified === true,
  });
  c.set("authSession", {
    id: session.id,
    userId: session.userId,
    email: session.email,
    displayName: session.displayName,
    expiresAt: session.expiresAt,
    signedInAt: session.signedInAt,
    emailVerified: user.emailVerified === true,
  });
  const db = c.env.DB;
  const secondFactor: SecondFactorState = {
    userId: session.userId,
    enabled: () => twoFactorOn(db, session.userId),
    provenRecently: async () => {
      const at = await secondFactorTime(db, session.userId, session.id);
      return typeof at === "number" && Date.now() - at <= STEP_UP_SECONDS * 1000;
    },
  };
  c.set(SECOND_FACTOR_VAR as never, secondFactor as never);
}

/**
 * Story 15.12: a page can say which user it shows. A browser has one session for all its tabs, so another tab can have
 * signed in somebody else since; the request is then refused before any route runs, instead of acting for that person.
 */
const EXPECTED_USER_HEADER = "x-expected-user";

/** core-auth's own endpoints, as the assembled app mounts them (`/api/auth/...`). */
const AUTH_ENDPOINT = /^\/api\/auth\//;

/**
 * Identity middleware mounted on `/api/*` when a blueprint selects `"identity": "core-auth"`.
 * Resolves Better Auth sessions from Bearer tokens or session cookies and populates `c.set("user", ...)`.
 * Forged, modified, or expired credentials presented on any request outside core-auth's own `/api/auth/*` endpoints are
 * rejected with 401.
 */
export const sessionMiddleware: MiddlewareHandler<AuthAppEnv> = async (c, next) => {
  const { user, session, presentedCredentials } = await resolveAuthSession(c.env, c.req.raw);
  if (user && session) {
    const expected = c.req.header(EXPECTED_USER_HEADER);
    if (expected !== undefined && expected !== user.id)
      return c.json({ error: { code: "OTHER_USER", message: "another user is signed in than the one this request is for" } }, 409);
    setIdentity(c, user, session);
    await next();
    return;
  }

  // Story 3.3: on core-auth's own endpoints a stale credential (a session a password reset revoked, or one signed out
  // elsewhere) is ignored, so that browser can still sign in, sign out, ask for a reset or open a link. The endpoints
  // that need a session check it themselves (`requireAuth` on /auth/me and /auth/logout, Better Auth on its own).
  if (presentedCredentials && !AUTH_ENDPOINT.test(c.req.path)) {
    return c.json({ error: { code: "INVALID_SESSION", message: "invalid or expired session" } }, 401);
  }

  await next();
};

/**
 * Route-level auth guard for endpoints that always require an authenticated user.
 */
export const requireAuth: MiddlewareHandler<AuthAppEnv> = async (c, next) => {
  const { user, session, presentedCredentials } = await resolveAuthSession(c.env, c.req.raw);
  if (user && session) {
    setIdentity(c, user, session);
    await next();
    return;
  }

  if (presentedCredentials) {
    return c.json({ error: { code: "INVALID_SESSION", message: "invalid or expired session" } }, 401);
  }

  const existing = c.get("user") as { uid?: string; email?: string; displayName?: string } | undefined;
  if (existing && typeof existing.uid === "string" && existing.uid.length > 0) {
    await next();
    return;
  }

  return c.json({ error: { code: "UNAUTHENTICATED", message: "unauthenticated" } }, 401);
};
