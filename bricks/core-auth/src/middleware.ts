import type { MiddlewareHandler } from "hono";
import type { AuthUser } from "@tangebricks/sdk";
import { resolveAuthSession } from "./auth.ts";
import type { AuthEnv } from "./auth.ts";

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
    c.set("user", {
      uid: user.id,
      email: user.email,
      displayName: user.displayName ?? undefined,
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
    c.set("user", {
      uid: user.id,
      email: user.email,
      displayName: user.displayName ?? undefined,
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
