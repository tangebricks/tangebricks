import { PROVIDER_TOKEN_PATHS } from "./provider-tokens.ts";

/**
 * Story 6.17: auth profiles. No password hash that meets OWASP's minimum fits the Workers Free plan's 10 ms of CPU per
 * request (story 6.10's scrypt takes about 155 ms), so the default profile, "free", has no passwords: people sign up and
 * sign in with an emailed code (or a sign-in link, or GitHub/Google when configured). "paid" adds story 6.10's passwords,
 * which needs Workers Paid (the plan's default of 30 s of CPU per request covers the hash).
 */
export type AuthProfile = "free" | "paid";

/** The profile a route option names: exactly "paid" is paid; anything else (unset, a typo) is "free" (fail closed). */
export function resolveAuthProfile(value: unknown): AuthProfile {
  return value === "paid" ? "paid" : "free";
}

/**
 * The endpoints (after `/auth`) that take, check or set a password: core-auth's own JSON routes and Better Auth's. On the
 * free profile they answer 403 PASSWORDS_DISABLED, whatever the method.
 */
export const PASSWORD_PATHS: ReadonlySet<string> = new Set([
  "/signup",
  "/login",
  "/sign-up/email",
  "/sign-in/email",
  "/request-password-reset",
  "/forget-password",
  "/reset-password",
  "/change-password",
  "/set-password",
  "/verify-password",
]);

/**
 * Endpoints of Better Auth's email-code plugin that no profile offers: a password reset by code (one reset path is
 * enough, and on the paid profile the emailed link is it), an email change by code, and email verification by code.
 * Answered 404.
 */
const NOT_OFFERED_PATHS: ReadonlySet<string> = new Set([
  "/email-otp/request-password-reset",
  "/forget-password/email-otp",
  "/email-otp/reset-password",
  "/email-otp/request-email-change",
  "/email-otp/change-email",
  // Story 6.17 review: email verification by code is not offered (no code of that kind is ever mailed).
  "/email-otp/verify-email",
  // Story 14.21: no provider token reaches a browser.
  ...PROVIDER_TOKEN_PATHS,
]);

/**
 * The part of a request path after its first `/auth/` segment (for example `/sign-in/email` of `/api/auth/sign-in/email`),
 * with repeated slashes collapsed and no trailing slash; null when the path has no `/auth/` segment.
 */
export function authSubpath(path: string): string | null {
  const at = path.indexOf("/auth/");
  if (at < 0) return null;
  const sub = path.slice(at + "/auth".length).replace(/\/{2,}/g, "/");
  return sub.length > 1 && sub.endsWith("/") ? sub.slice(0, -1) : sub;
}

/** Why a request path under the auth routes is refused, or null. `path` is the full request path. */
export function blockedAuthPath(path: string, passwords: boolean): "passwords" | "not-offered" | null {
  const sub = authSubpath(path);
  if (sub === null) return null;
  if (NOT_OFFERED_PATHS.has(sub)) return "not-offered";
  if (passwords) return null;
  if (PASSWORD_PATHS.has(sub) || sub.startsWith("/reset-password/")) return "passwords";
  return null;
}

/** The 403 a password route answers on the free profile: what to use instead. */
export function passwordsDisabledBody(): { error: { code: "PASSWORDS_DISABLED"; message: string; methods: string } } {
  return {
    error: {
      code: "PASSWORDS_DISABLED",
      message:
        'Passwords are off for this app (auth profile "free"). Sign up or sign in with an emailed code: POST /api/auth/email-otp/send-verification-otp ' +
        '{ "email", "type": "sign-in" }, then POST /api/auth/sign-in/email-otp { "email", "otp" }.',
      methods: "/api/auth/methods",
    },
  };
}
