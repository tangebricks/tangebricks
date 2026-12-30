import type { passkey as PasskeyPluginFactory } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware, getOAuthState } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { getAdapter } from "better-auth/db/adapter";
import { bearer } from "better-auth/plugins/bearer";
import { captcha } from "better-auth/plugins/captcha";
import { emailOTP } from "better-auth/plugins/email-otp";
import { magicLink } from "better-auth/plugins/magic-link";
import { allowedOriginsFromEnv, hardenedBetterAuthOptions, hashedSessionDatabase, readSessionCookie, sessionCookieSecure, withD1Retry } from "@tangebricks/sdk";
import type { AuthUser, ConnectedAppsEnder, D1Like, TransactionalEmail, TransactionalEmailSender } from "@tangebricks/sdk";
import type { Revoking } from "./connected-apps.ts";
import { printDevSignInCode } from "./dev-sign-in-code.ts";
import { hashPassword, verifyPasswordHash } from "./password.ts";
import { checkedProvidersPlugin, configuredSocialProviders, linkRefusal, refuseUnverifiedEmail } from "./social-sign-in.ts";
import type { SocialEnv } from "./social-sign-in.ts";
import { linkedOnce } from "./one-link.ts";
import { checkedWrites, emailTaken, onlyPasswordStatement, proveEmail } from "./account-writes.ts";
import { dropSessionWithout } from "./end-access.ts";
import type { SignInGrounds } from "./end-access.ts";
import { dropAccountWithAnother, dropLinkOfOtherEmail, otherEmailRefusal, refusedLinkLocation } from "./provider-links.ts";
import { PROVIDER_TOKEN_PATHS, askedOf, withoutTokens } from "./provider-tokens.ts";
import type { ProviderTokenOptions } from "./provider-tokens.ts";
import { STEP_UP_SECONDS } from "./step-up.ts";
import { TWO_FACTOR_REQUIRED, endChallengesStatement, twoFactorOn } from "./two-factor.ts";
import type { PendingSecondFactor } from "./two-factor.ts";

export type { AuthUser };

export interface AuthEnv extends SocialEnv {
  DB: D1Like;
  BETTER_AUTH_SECRET?: string;
  /**
   * Story 6.17: Cloudflare Turnstile's secret key. Set, every request that sends a sign-in email (an email code or a
   * sign-in link) needs a valid Turnstile token in the `x-captcha-response` header (fails closed: no token, a bad one, or
   * Turnstile unreachable is refused). Unset, there is no Turnstile check at all (fails open, by configuration).
   */
  TURNSTILE_SECRET_KEY?: string;
  /** Comma-separated origins allowed to call with credentials (CORS and CSRF); unset = same origin only. */
  PX_ALLOWED_ORIGINS?: string;
  /**
   * Story 3.3: the app's public origin (for example `https://app.example.com`), used ONLY for the links in password-reset
   * and sign-in emails (Better Auth's own base URL stays the request's origin). Unset: the request's origin, and only when
   * it is one of PX_ALLOWED_ORIGINS. Studio sets it to the Worker's workers.dev address on deploy.
   */
  PX_APP_BASE_URL?: string;
}

/** Story 3.3: how long a password-reset link works (Better Auth's default is 1 hour). */
export const RESET_PASSWORD_TOKEN_TTL_SECONDS = 30 * 60;
/** Story 3.3: how long a sign-in link works (Better Auth's default, 5 minutes). */
export const MAGIC_LINK_TTL_SECONDS = 5 * 60;
/** Story 6.17: how long an emailed sign-in code works (at most 5 minutes). */
export const EMAIL_OTP_TTL_SECONDS = 5 * 60;
/** Story 6.17: wrong guesses allowed per emailed code before it stops working. */
export const EMAIL_OTP_ATTEMPTS = 3;
/**
 * Story 6.17: the Better Auth endpoints that send an email; Turnstile guards them when its secret is set. On the paid
 * profile the password-reset request is guarded too (`turnstileEndpoints`).
 */
export const TURNSTILE_ENDPOINTS = ["/email-otp/send-verification-otp", "/sign-in/magic-link"];
/** Story 6.17: the Turnstile action the app's widget must set (`data-action`); a token made for another action is refused. */
export const TURNSTILE_ACTION = "auth-email";

/** Story 6.17: the endpoints Turnstile guards: the email-sending ones, plus the password-reset request where passwords are on. */
export function turnstileEndpoints(passwords: boolean): string[] {
  return passwords ? [...TURNSTILE_ENDPOINTS, "/request-password-reset"] : [...TURNSTILE_ENDPOINTS];
}

/**
 * Story 3.3: what core-auth needs to send email. `mailer` is the `transactional-email` capability (any brick that provides
 * it; the assembler passes it in, core-auth never imports the provider). Without one, password reset answers Better
 * Auth's `RESET_PASSWORD_DISABLED` and there is no magic-link endpoint. `background` (the Worker's `waitUntil`) sends
 * after the answer, so the mail provider's own latency is not in the answer's timing; story 6.10 runs the rehash of a
 * legacy password hash there too.
 */
export interface AuthEmailOptions {
  mailer?: TransactionalEmailSender;
  background?: (task: Promise<unknown>) => void;
  /**
   * Story 6.18: Better Auth's passkey plugin factory (`passkey` from "@better-auth/passkey"). The routes give it only for
   * requests to the passkey endpoints (a lazy `import()` was measured and did not shorten start-up: the code is parsed
   * either way); without it the passkey endpoints are not mounted, and nothing else depends on them.
   */
  passkey?: PasskeyPlugin;
  /**
   * Story 6.17: whether password sign-up, sign-in and reset are on (the "paid" auth profile). Off by default (fail
   * closed): with it off Better Auth's email-and-password endpoints are disabled and no password email is sent.
   */
  passwords?: boolean;
  /**
   * Story 14.7: the signed-in user (its id) whose email this request changes. Only core-auth's own email-change routes set
   * it, after the step-up; without it Better Auth's email-change endpoints are disabled.
   */
  emailChangeFor?: string;
  /** Story 14.39: the session that change was asked in. The email changes only while it is still there. */
  emailChangeSession?: string;
  /** Ends the apps connected to the account with the sessions that a change of password or email ends. */
  connectedApps?: ConnectedAppsEnder;
  revoking?: Revoking;
  /**
   * Story 14.8: told when a sign-in passed its first step but the user has two-factor on. No session was made; the caller
   * answers with a challenge. Without it Better Auth's own 403 TWO_FACTOR_REQUIRED stands.
   */
  onSecondFactorRequired?: (pending: PendingSecondFactor) => void;
  /**
   * Story 14.8: the user who just passed the second factor in this request. Only core-auth's verify route sets it; it
   * mounts the server-only `completeSecondFactor` call and lets that user's session be made, while `email` is still theirs
   * and `endWaiting` still finds the waiting sign-in it finishes.
   */
  secondFactorPassedBy?: { id: string; email: string; endWaiting: (sessionId: string) => Promise<boolean> };
  /** Story 14.21: the providers whose tokens are stored, encrypted. None by default. */
  providerTokens?: ProviderTokenOptions | undefined;
}

/**
 * Story 14.8: the one sign-in that is two factors by itself. The plugin refuses a passkey answer without user
 * verification (PASSKEY_USER_VERIFICATION), so it proves the device and the person.
 */
const TWO_FACTOR_SIGN_IN = "/passkey/verify-authentication";

/** What the hook below reads of the endpoint that is making a session. */
interface SigningInContext {
  path?: string;
  body?: { rememberMe?: unknown; revokeOtherSessions?: unknown; provider?: unknown; response?: { id?: unknown } };
  query?: { callbackURL?: unknown };
  params?: { id?: unknown };
  context?: { session?: { user?: { id: string; email: string }; session?: { id: string } } | null };
}

/** The provider this request signs in with: at its callback, or with an ID token the client posted. */
function signInProvider(ctx: SigningInContext | null | undefined): string | null {
  const id = ctx?.path?.startsWith("/callback/") ? ctx.params?.id : ctx?.path === "/sign-in/social" ? ctx.body?.provider : null;
  return typeof id === "string" ? id : null;
}

/** Where a sign-in that ends in a redirect was going: the OAuth flow's callbackURL, or a sign-in link's own. */
async function signInDestination(ctx: SigningInContext | null | undefined): Promise<string | undefined> {
  if (ctx?.path?.startsWith("/callback/")) {
    const state = await Promise.resolve()
      .then(() => getOAuthState())
      .catch(() => null);
    return typeof state?.callbackURL === "string" ? state.callbackURL : "/";
  }
  return ctx?.path === "/magic-link/verify" && typeof ctx.query?.callbackURL === "string" ? ctx.query.callbackURL : undefined;
}

/** Makes the session of the user who passed the second factor. Server-only: it has no HTTP route. */
function completeSecondFactorPlugin(db: D1Like, { id: userId, endWaiting }: NonNullable<AuthEmailOptions["secondFactorPassedBy"]>) {
  return {
    id: "core-auth-two-factor",
    endpoints: {
      completeSecondFactor: createAuthEndpoint.serverOnly({ method: "POST" }, async (ctx) => {
        const remember = (ctx.body as { remember?: unknown } | undefined)?.remember !== false;
        const user = await ctx.context.internalAdapter.findUserById(userId);
        // Refused by the hook on new sessions when the email is no longer the one the first step was for (stories 14.21, 14.36).
        const session = user ? await ctx.context.internalAdapter.createSession(user.id, !remember) : null;
        if (!user || !session) throw new APIError("UNAUTHORIZED", { code: "SIGN_IN_FAILED", message: "sign in again" });
        // What ends a user's access (`endAccessStatements`) ends their waiting sign-ins in the same batch, so this session goes
        // with it too, or finds its waiting sign-in gone (story 14.22). After an error nobody gets this session: it goes.
        const finished = await endWaiting(session.id).catch(async (error: unknown) => {
          await db.prepare('DELETE FROM "session" WHERE "id" = ?').bind(session.id).run();
          throw error;
        });
        if (!finished) {
          throw new APIError("UNAUTHORIZED", { code: "SIGN_IN_FAILED", message: "sign in again" });
        }
        await setSessionCookie(ctx, { session, user }, !remember);
        return ctx.json({ token: session.token, expiresAt: session.expiresAt, user: { id: user.id, email: user.email, name: user.name } });
      }),
    },
  };
}

/**
 * Story 3.3: the origin the links in emails point at, or why none may be used. `PX_APP_BASE_URL` when it is a plain
 * http(s) origin (a malformed value: no link, never a fallback); unset, the request's own origin, but only when it is one
 * of the trusted origins (`PX_ALLOWED_ORIGINS`) or a loopback dev server. Nothing here throws: a refusal only stops the
 * mail (the caller logs it), never the auth endpoint.
 */
export function emailLinkOrigin(env: Pick<AuthEnv, "PX_APP_BASE_URL" | "PX_ALLOWED_ORIGINS">, requestOrigin: string): { origin: string } | { error: string } {
  const configured = typeof env.PX_APP_BASE_URL === "string" ? env.PX_APP_BASE_URL.trim() : "";
  if (configured) {
    let parsed: URL | null = null;
    try {
      parsed = new URL(configured);
    } catch {
      parsed = null;
    }
    if (
      !parsed ||
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      (parsed.pathname !== "/" && parsed.pathname !== "")
    ) {
      return { error: "PX_APP_BASE_URL is not an http(s) origin such as https://app.example.com" };
    }
    return { origin: parsed.origin };
  }
  // A loopback http dev server is the only origin trusted without configuration (as for cookies, sessionCookieSecure).
  if (!sessionCookieSecure(requestOrigin)) return { origin: requestOrigin };
  if (allowedOriginsFromEnv(env).includes(requestOrigin)) return { origin: requestOrigin };
  return { error: "the request's origin is not a trusted origin (set PX_APP_BASE_URL, or list it in PX_ALLOWED_ORIGINS)" };
}

/**
 * Story 6.18: passkeys require user verification (a fingerprint, face or device PIN at the authenticator), so a passkey
 * alone is two factors (the device and the person). An authenticator that cannot verify its user is refused.
 */
export const PASSKEY_USER_VERIFICATION = "required";

/** Story 6.18: adding, renaming or removing a passkey needs a session signed in within this many seconds (src/step-up.ts). */
export const PASSKEY_STEP_UP_SECONDS = STEP_UP_SECONDS;

/**
 * Story 14.7: a session's `updatedAt` is its last use, moved by the session lookup at most this often (so a busy session
 * costs at most one small write per five minutes, not one per request).
 */
export const SESSION_TOUCH_SECONDS = 5 * 60;

/** Story 6.18: the passkey endpoints that change a user's passkeys (step-up and a verified email required). */
export const PASSKEY_MANAGE_PATHS: ReadonlySet<string> = new Set([
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
  "/passkey/delete-passkey",
  "/passkey/update-passkey",
]);

/** Story 6.18: the factory of Better Auth's passkey plugin; the routes pass it only for requests to /auth/passkey/*. */
export type PasskeyPlugin = typeof PasskeyPluginFactory;

/** Story 6.18: the WebAuthn relying party passkeys are bound to, or why passkeys are off for this request. */
export interface PasskeyRelyingParty {
  /** The app's host name (WebAuthn's rpID): a passkey works only on this host. */
  rpID: string;
  rpName: string;
  /** The one origin a ceremony may come from (checked against the browser-signed client data). */
  origin: string;
}

/**
 * Story 6.18: the relying party for passkeys, from the same app origin the email links use (`emailLinkOrigin`):
 * `PX_APP_BASE_URL` when set (Studio binds the Worker's workers.dev address), else the request's own origin when it is a
 * trusted one (PX_ALLOWED_ORIGINS, or a loopback dev server). Never a `Host` or `X-Forwarded-Host` header. A malformed
 * PX_APP_BASE_URL, or an untrusted request origin with none set, turns passkeys off (`/auth/methods` says so).
 */
export function passkeyRelyingParty(
  env: Pick<AuthEnv, "PX_APP_BASE_URL" | "PX_ALLOWED_ORIGINS">,
  requestOrigin: string,
): PasskeyRelyingParty | { error: string } {
  const decided = emailLinkOrigin(env, requestOrigin);
  if ("error" in decided) return decided;
  const host = new URL(decided.origin).hostname;
  return { rpID: host, rpName: host, origin: decided.origin };
}

/** The page a link lands on: the app's root, with the token in the fragment (never sent to the server, never logged). */
function fragmentLink(origin: string, name: "reset-token" | "magic-token", token: string): string {
  return `${origin}/#${name}=${encodeURIComponent(token)}`;
}

async function userIdByEmail(db: D1Like, email: string): Promise<string | null> {
  const row = await db.prepare('SELECT id FROM "user" WHERE lower(email) = lower(?) LIMIT 1').bind(email).first<{ id: string }>();
  return row?.id ?? null;
}

/** Sends one mail and never throws; the outcome is logged by kind and status only (never the link). */
export async function sendAuthEmail(mailer: TransactionalEmailSender, env: AuthEnv, email: TransactionalEmail): Promise<void> {
  try {
    const result = await mailer.send(env, email);
    if (result.status === "failed" || result.status === "not-configured") console.error(`core-auth: ${email.kind} email not sent: ${result.error}`);
  } catch {
    console.error(`core-auth: ${email.kind} email not sent: SENDER_THREW`);
  }
}

function resetEmail(to: string, userId: string, url: string): TransactionalEmail {
  return {
    to,
    userId,
    kind: "password-reset",
    subject: "Reset your password",
    text:
      `Someone asked to reset the password for this account.\n\nOpen this link within ${RESET_PASSWORD_TOKEN_TTL_SECONDS / 60} minutes to choose a new password. ` +
      `It works once:\n\n${url}\n\nIf you did not ask for this, ignore this email: your password stays the same.\n`,
  };
}

function otpEmail(to: string, userId: string | null, otp: string): TransactionalEmail {
  return {
    to,
    ...(userId ? { userId } : {}),
    kind: "email-otp",
    subject: "Your sign-in code",
    text: `Your sign-in code is ${otp}\n\nIt works once, for ${EMAIL_OTP_TTL_SECONDS / 60} minutes. If you did not ask for it, ignore this email.\n`,
  };
}

function emailChangeCodeEmail(to: string, userId: string, otp: string): TransactionalEmail {
  return {
    to,
    userId,
    kind: "email-change",
    subject: "Confirm your new email",
    text: `Your code to use this address for your account is ${otp}\n\nIt works once, for ${EMAIL_OTP_TTL_SECONDS / 60} minutes. If you did not ask for it, ignore this email.\n`,
  };
}

/** To the OLD address. The new one is not named: the old mailbox may no longer be the user's. */
/**
 * `cleaned`: whether the other sessions were ended and the sign-in providers removed with the change. When not, the user
 * learns it from the answer: this mailbox may be someone else's by now, who should not be told what still works.
 */
export function emailChangedEmail(to: string, userId: string, cleaned: boolean): TransactionalEmail {
  return {
    to,
    userId,
    kind: "email-changed",
    subject: "Your account's email was changed",
    text:
      "The email of your account was just changed, and its sign-in codes no longer come to this address.\n\n" +
      (cleaned
        ? "Every other session was signed out. Sign-in with GitHub, Google, Microsoft or Apple was unlinked from it too. Signing in that way with this address now starts a new, separate account.\n\n"
        : "") +
      "If this was not you, contact the app's support now.\n",
  };
}

/** No `userId`: the user no longer exists. */
export function accountDeletedEmail(to: string): TransactionalEmail {
  return {
    to,
    kind: "account-deleted",
    subject: "Your account was deleted",
    text: "Your account was just deleted, and every session was signed out.\n\nIf this was not you, contact the app's support now.\n",
  };
}

const PROVIDER_NAMES: Record<string, string> = { github: "GitHub", google: "Google", microsoft: "Microsoft", apple: "Apple" };

function signInMethodAddedEmail(to: string, userId: string, providerId: string): TransactionalEmail {
  const name = PROVIDER_NAMES[providerId] ?? providerId;
  return {
    to,
    userId,
    kind: "sign-in-method-added",
    subject: `${name} sign-in was added to your account`,
    text:
      `Sign-in with ${name} was just added to your account; it can now sign in to it.\n\nIf this was not you, sign in with an emailed code, ` +
      "unlink it on your account page, and sign out your other sessions.\n",
  };
}

function passkeyAddedEmail(to: string, userId: string): TransactionalEmail {
  return {
    to,
    userId,
    kind: "passkey-added",
    subject: "A passkey was added to your account",
    text:
      "A passkey was just added to your account; it can now sign in to it.\n\nIf this was not you, sign in with an emailed code, " +
      "remove the passkey from your account page, and sign out your other sessions.\n",
  };
}

function magicLinkEmail(to: string, userId: string, url: string): TransactionalEmail {
  return {
    to,
    userId,
    kind: "magic-link",
    subject: "Your sign-in link",
    text: `Open this link within ${MAGIC_LINK_TTL_SECONDS / 60} minutes to sign in. It works once:\n\n${url}\n\nIf you did not ask for this, ignore this email.\n`,
  };
}

/**
 * Story 6.10: replaces the user's credential hash that just verified (legacy or older parameters) with one in the
 * current format. Scoped to the user and compare-and-set on the old hash, so a password changed meanwhile is never
 * overwritten. Best-effort: a failure is logged by code only (never the password or a hash) and never fails the sign-in.
 */
async function rehashCredential(db: D1Like, userId: string, storedHash: string, password: string): Promise<void> {
  try {
    const next = await hashPassword(password, storedHash);
    await db
      .prepare('UPDATE "account" SET "password" = ?, "updatedAt" = ? WHERE "userId" = ? AND "providerId" = ? AND "password" = ?')
      .bind(next, new Date().toISOString(), userId, "credential", storedHash)
      .run();
  } catch {
    console.error("core-auth: password rehash skipped: REHASH_FAILED");
  }
}

/** Story 6.10: the sign-in endpoints after which a verified legacy or older hash is rehashed (never delete-user etc.). */
const REHASH_ON_PATHS = new Set(["/sign-in/email"]);

/** Story 6.17: the host a Turnstile token must be for: PX_APP_BASE_URL's when it is a valid origin, else the request's. */
function turnstileHostname(env: AuthEnv, requestOrigin: string): string {
  const decided = emailLinkOrigin(env, requestOrigin);
  return new URL("origin" in decided ? decided.origin : requestOrigin).hostname;
}

export interface AuthSession {
  id: string;
  userId: string;
  email: string;
  displayName: string | null;
  token: string;
  expiresAt: string;
  /** Story 14.7: when the session signed in, for the step-up. */
  signedInAt: string;
}

function requireSecret(name: string, value: string | undefined): string {
  if (!value || value.trim().length === 0) {
    throw new Error(`Missing required secret ${name}`);
  }
  return value;
}

/**
 * The Better Auth instance `createBetterAuth` returns, named so its declaration file does not have to spell out the
 * plugins' own dependencies (story 4.2: the brick's published `.d.ts`).
 */
export type CoreBetterAuth = Pick<ReturnType<typeof betterAuth>, "handler" | "api" | "options">;

/**
 * One Better Auth instance for one request. Session settings (cookie attributes, trusted origins, rate limit) are all
 * explicit, from `hardenedBetterAuthOptions`; session tokens are stored as sha256 digests (`hashedSessionDatabase`).
 * `requestHeaders` lets the rate limiter key on the Cloudflare client address when there is one.
 */
export function createBetterAuth(
  env: AuthEnv,
  requestUrl?: string,
  sessionDurationSeconds = 86400,
  requestHeaders?: Headers,
  email: AuthEmailOptions = {},
): CoreBetterAuth {
  const requestOrigin = requestUrl ? new URL(requestUrl).origin : "https://example.test";
  // No fallback: a missing signing secret must fail loudly, never sign sessions with a value written in source.
  const secret = requireSecret("BETTER_AUTH_SECRET", env.BETTER_AUTH_SECRET);
  const passwords = email.passwords === true;
  const tokens = email.providerTokens ?? {};
  const { github, google, ...checked } = configuredSocialProviders(env);
  const turnstileSecret = env.TURNSTILE_SECRET_KEY?.trim();
  const relyingParty = passkeyRelyingParty(env, requestOrigin);
  const hardening = hardenedBetterAuthOptions({
    requestUrl: requestOrigin,
    env,
    sessionDurationSeconds,
    hasClientIp: Boolean(requestHeaders?.get("cf-connecting-ip")),
  });

  const mailer = email.mailer;
  const background = email.background;
  // Story 6.10: a hash that verified but is not in the current format, remembered by the verify callback for this
  // request's sign-in (one Better Auth instance per request) and rehashed in the after hook, where the user is known.
  let pendingRehash: { hash: string; password: string } | null = null;
  // Story 14.39: the stored hash this request's password was checked against, or was stored as; `typed` is the password
  // itself when that hash is in an older format, which another sign-in may replace meanwhile.
  let password: { hash: string; typed?: string } | null = null;
  let newPassword: string | undefined;
  // The provider account that signs in.
  let identity: { providerId: string; accountId: string } | undefined;
  // Story 14.39: the users this request made whose email nobody has proven, and who proves an email in this request.
  const madeUnproven = new Set<string>();
  let provenBy: "mailbox" | "provider" = "mailbox";
  // The email of the signed-in caller whose password this request changes, and whether their session was still there after
  // both were read. Better Auth reads the session and then the user, and ends that session itself before it writes.
  let callersEmail: string | undefined;
  let callerChecked = false;
  // Story 14.15: how the new password of this request ends the sessions, if it does.
  let sessionsEnd: "with" | "before" | undefined;
  // Story 14.9: the existing user a provider is being linked to in this request, and the email it was allowed for.
  let linking: { userId: string; email: string } | null = null;
  // Story 14.36: the email each user had when this request first looked them up, or proved in the first of two steps.
  const startedFor = new Map<string, string>();
  if (email.secondFactorPassedBy) startedFor.set(email.secondFactorPassedBy.id, email.secondFactorPassedBy.email);
  const onNewUser = (user: { id: string; email: string; emailVerified: boolean }): void => {
    startedFor.set(user.id, user.email);
    if (!user.emailVerified) madeUnproven.add(user.id);
  };
  const checkCaller = async (request: SigningInContext | null | undefined): Promise<void> => {
    const caller = request?.path === "/change-password" ? request.context?.session?.session : undefined;
    if (!caller || callerChecked) return;
    callerChecked = Boolean(await env.DB.prepare('SELECT 1 AS "there" FROM "session" WHERE "id" = ?').bind(caller.id).first());
    if (!callerChecked) throw new APIError("UNAUTHORIZED", { code: "SIGN_IN_FAILED", message: "sign in again" });
  };
  /**
   * Story 14.39: the hash a sign-in with a password rests on. Once the session is stored, none in particular when that hash is
   * still of the same password: another sign-in may renew its format at any moment.
   */
  const passwordOf = async (userId: string, stored: boolean): Promise<string | undefined> => {
    if (!password?.typed) return password?.hash;
    const row = await env.DB.prepare(`SELECT "password" FROM "account" WHERE "userId" = ? AND "providerId" = 'credential' AND "accountId" = "userId"`)
      .bind(userId)
      .first<{ password: string | null }>();
    const same = row?.password && (row.password === password.hash || (await verifyPasswordHash(row.password, password.typed)).ok);
    if (!same) return password.hash;
    return stored ? undefined : row.password!;
  };
  /**
   * Stories 14.9, 14.36 and 14.39: what the session this request makes rests on. A passkey and a provider are not tied to the
   * email. A signed-in caller's new session (a password change makes one) is for the email of the session they came with.
   */
  const groundsOf = async (userId: string, request: SigningInContext | null | undefined, stored: boolean): Promise<SignInGrounds> => {
    const provider = signInProvider(request);
    if (provider) return { provider, accountId: identity?.providerId === provider ? identity.accountId : undefined };
    const passkey = request?.path === TWO_FACTOR_SIGN_IN ? request.body?.response?.id : undefined;
    if (typeof passkey === "string") return { passkey };
    const caller = request?.context?.session?.user;
    return { email: caller?.id === userId ? caller.email : startedFor.get(userId), password: await passwordOf(userId, stored) };
  };
  // Story 3.3: a send after the answer when the Worker can (waitUntil), else before it.
  const deliver = async (message: TransactionalEmail): Promise<void> => {
    const task = sendAuthEmail(mailer!, env, message);
    if (background) background(task);
    else await task;
  };
  // Story 3.3: the origin of the links in emails, or null (logged; the answer stays the generic one and no mail goes).
  const linkOrigin = (kind: string): string | null => {
    const decided = emailLinkOrigin(env, requestOrigin);
    if ("origin" in decided) return decided.origin;
    console.error(`core-auth: ${kind} email not sent: ${decided.error}`);
    return null;
  };

  return betterAuth({
    database: linkedOnce(
      checkedWrites(hashedSessionDatabase(getAdapter, env.DB), env.DB, {
        emailOf: (userId) => callersEmail ?? (userId ? startedFor.get(userId) : undefined),
        verifiedPassword: () => password?.hash,
        replacedBy: async (stored) => {
          if (password?.typed && (await verifyPasswordHash(stored, password.typed)).ok) return "same";
          return newPassword !== undefined && (await verifyPasswordHash(stored, newPassword)).ok ? "done" : null;
        },
        onPassword: (hash) => (password = { hash }),
        onNewUser,
        sessionsEnd: () => sessionsEnd,
        connectedApps: email.connectedApps,
        revoking: email.revoking,
        madeUnproven: (userId) => madeUnproven.has(userId),
        provenBy: () => provenBy,
        emailChangeSession: email.emailChangeFor ? email.emailChangeSession : undefined,
      }),
      {
        onUser: (user) => {
          if (!startedFor.has(user.id)) startedFor.set(user.id, user.email);
        },
        onTakenUser: onNewUser,
        onIdentity: (found) => (identity = found),
      },
    ) as unknown as Record<string, unknown>,
    // Always the request's origin: PX_APP_BASE_URL only shapes email links, so OAuth redirect URIs never move.
    baseURL: requestOrigin,
    basePath: "/api/auth",
    secret,
    trustedOrigins: hardening.trustedOrigins,
    disabledPaths: PROVIDER_TOKEN_PATHS,
    advanced: hardening.advanced,
    // Story 14.8: when the session passed the second factor. Never taken from a request, and left out of what Better
    // Auth answers about a session (its answer to a passkey sign-in shows the new row, this time included).
    session: { ...hardening.session, additionalFields: { secondFactorAt: { type: "date", required: false, input: false, returned: false } } },
    rateLimit: hardening.rateLimit,
    // Story 6.17: off on the "free" auth profile (no OWASP password hash fits the Workers Free CPU limit); the routes
    // answer 403 PASSWORDS_DISABLED before Better Auth is reached, and this keeps Better Auth's own endpoints shut too.
    emailAndPassword: {
      enabled: passwords,
      minPasswordLength: 8,
      // Story 6.10: versioned hashes (src/password.ts). Every write of a password (sign-up, reset, change) stores the
      // current format; a hash in an older format still verifies, and a sign-in replaces it (the after hook below).
      password: {
        hash: (typed: string) => {
          newPassword = typed;
          return hashPassword(typed);
        },
        verify: async ({ hash, password: typed }: { hash: string; password: string }) => {
          const result = await verifyPasswordHash(hash, typed);
          pendingRehash = result.ok && result.needsRehash ? { hash, password: typed } : null;
          password = result.ok ? { hash, ...(result.needsRehash ? { typed } : {}) } : null;
          return result.ok;
        },
      },
      // Story 3.3: password reset by email, when a transactional-email provider is wired. Better Auth answers a known
      // and an unknown email alike; the token is single-use, expires, and travels only inside the email.
      ...(mailer && passwords
        ? {
            resetPasswordTokenExpiresIn: RESET_PASSWORD_TOKEN_TTL_SECONDS,
            revokeSessionsOnPasswordReset: true,
            // The emailed link is the app's page with the token in the fragment: no server, log or proxy ever sees it in a
            // URL. The page posts it in the body to /reset-password. (Better Auth's GET /reset-password/:token still works.)
            sendResetPassword: async ({ user, token }: { user: { id: string; email: string }; token: string }) => {
              const origin = linkOrigin("password-reset");
              if (!origin) return;
              await deliver(resetEmail(user.email, user.id, fragmentLink(origin, "reset-token", token)));
            },
            // A completed reset proves control of the mailbox: the email is marked verified, so a later sign-in link
            // does not treat the account as unproven and strip the password just set.
            onPasswordReset: async ({ user }: { user: { id: string } }) => {
              // Story 14.8: a sign-in that waits for its second step was started with the old password: it ends too. The
              // sessions once more after it: Better Auth ended them before this, and one could have been finished since.
              // Story 14.39: of an account nobody had proven, only the new password stays, as after a first emailed code.
              await proveEmail(env.DB, user.id, "providers", [
                ...(password ? [onlyPasswordStatement(env.DB, user.id, password.hash)] : []),
                endChallengesStatement(env.DB, user.id),
                env.DB.prepare('DELETE FROM "session" WHERE "userId" = ?').bind(user.id),
                ...(email.connectedApps?.allButStatements(env.DB, user.id, "") ?? []),
              ]);
            },
          }
        : {}),
    },
    // Story 6.10: after a password sign-in that verified a legacy or older hash, rehash it for that user. After the
    // answer (waitUntil) where the Worker has one, so its CPU does not delay the sign-in; else before it.
    // Story 6.18 (security review): an update that marks the email verified is Better Auth promoting an account whose
    // email was never proven (email code, sign-in link, or a provider that verified it); every passkey of that account
    // predates the proof, so it is removed with the links and sessions (`proveEmail`). (Passkeys can only be added to
    // a verified account since story 6.18's review, so this cleans up what an older release allowed.)
    databaseHooks: {
      // Story 14.21: only the tokens the app asked to keep are stored. Story 14.9: a user is told of a provider added to
      // their account.
      account: {
        create: {
          before: async (account: { providerId?: unknown }, ctx: unknown) => withoutTokens(account, tokens, (ctx as SigningInContext | null)?.path),
          after: async (account: { id: string; providerId: string; userId: string }, ctx: unknown) => {
            // An ID token posted to /link-social links without `validateUserInfo`: Better Auth compared its email with the session's.
            const request = ctx as SigningInContext | null | undefined;
            const poster = request?.path === "/link-social" ? request.context?.session?.user : undefined;
            const email = linking?.userId === account.userId ? linking.email : poster?.id === account.userId ? poster.email : null;
            linking = null;
            if (email === null) return;
            const refused = await dropLinkOfOtherEmail(env.DB, account, email);
            if (refused) throw new APIError("CONFLICT", { ...refused });
            if (mailer) await deliver(signInMethodAddedEmail(email, account.userId, account.providerId));
          },
        },
        update: {
          before: async (account: { providerId?: unknown; password?: unknown }, ctx: unknown) => {
            const request = ctx as SigningInContext | null;
            if (typeof account.password === "string") {
              await checkCaller(request);
              const caller = request?.context?.session?.user;
              callersEmail = caller?.email;
            }
            return withoutTokens(account, tokens, request?.path);
          },
        },
        delete: {
          before: async (account: { id: string; userId: string }, ctx: unknown) => {
            // Story 14.21: `mayUnlink` said yes before this; of two requests at the same moment only one may still be right.
            if ((ctx as SigningInContext | null)?.path !== "/unlink-account") return;
            const refused = await dropAccountWithAnother(env, account, { mailer, passwords });
            if (refused) throw new APIError("BAD_REQUEST", { ...refused });
          },
          // Story 14.39: a sign-in with it that waits for its second step ends too.
          after: async (account: { userId: string }, ctx: unknown) => {
            if ((ctx as SigningInContext | null)?.path === "/unlink-account") await endChallengesStatement(env.DB, account.userId).run();
          },
        },
      },
      // Story 14.8: every Better Auth endpoint makes its session here, so this is where a user with two-factor on is
      // stopped, whatever the sign-in method. (Migration 0003's trigger holds the same rule for any other code.)
      session: {
        delete: { before: (_session: unknown, ctx: unknown) => checkCaller(ctx as SigningInContext | null) },
        create: {
          before: async (session: { userId: string }, ctx: unknown) => {
            if (!(await twoFactorOn(env.DB, session.userId))) return;
            const signingIn = ctx as SigningInContext | null | undefined;
            if (email.secondFactorPassedBy?.id === session.userId || signingIn?.path === TWO_FACTOR_SIGN_IN) return { data: { secondFactorAt: new Date() } };
            const returnTo = await signInDestination(signingIn);
            const grounds = await groundsOf(session.userId, signingIn, false);
            email.onSecondFactorRequired?.({
              userId: session.userId,
              remember: signingIn?.body?.rememberMe !== false,
              ...(returnTo !== undefined ? { returnTo } : {}),
              ...grounds,
            });
            throw new APIError("FORBIDDEN", { code: TWO_FACTOR_REQUIRED, message: "this account needs a second factor to sign in" });
          },
          after: async (session: { id: string; userId: string }, ctx: unknown) => {
            const request = ctx as SigningInContext | null | undefined;
            const grounds = await groundsOf(session.userId, request, true);
            if (await dropSessionWithout(env.DB, session, grounds)) {
              if (grounds.provider)
                throw new APIError("CONFLICT", { code: "unable_to_link_account", message: "this provider was just removed from the account" });
              throw madeUnproven.has(session.userId) ? emailTaken() : new APIError("UNAUTHORIZED", { code: "SIGN_IN_FAILED", message: "sign in again" });
            }
          },
        },
      },
      user: {
        update: {
          before: async (_data: Record<string, unknown>, ctx: unknown) => {
            provenBy = signInProvider(ctx as SigningInContext | null) ? "provider" : "mailbox";
          },
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/reset-password") sessionsEnd = "before";
        if (ctx.path === "/change-password" && (ctx.body as SigningInContext["body"])?.revokeOtherSessions) sessionsEnd = "with";
      }),
      after: createAuthMiddleware(async (ctx) => {
        // Story 14.21: a link refused as it was written goes back to the app's page, as every other refusal does.
        const back = ctx.path.startsWith("/callback/") ? refusedLinkLocation(ctx.context.returned, await getOAuthState()) : null;
        if (back) throw ctx.redirect(back);
        // Story 6.18: a passkey was added: tell the account's owner by email (the outbox without a provider).
        if (ctx.path === "/passkey/verify-registration" && mailer) {
          const returned = ctx.context.returned as { userId?: unknown; credentialID?: unknown } | undefined;
          const user = ctx.context.session?.user as { id: string; email: string } | undefined;
          if (user && returned && typeof returned === "object" && !(returned instanceof Error) && typeof returned.credentialID === "string") {
            await deliver(passkeyAddedEmail(user.email, user.id));
          }
        }
        const pending = pendingRehash;
        pendingRehash = null;
        if (!pending || !REHASH_ON_PATHS.has(ctx.path)) return;
        const userId = ctx.context.newSession?.user.id;
        if (!userId) return;
        const task = rehashCredential(env.DB, userId, pending.hash, pending.password);
        if (background) background(task);
        else await task;
      }),
    },
    // GitHub and Google sign-in, each configured only when both its credentials are set (Worker secrets); Microsoft and
    // Apple (story 14.9) are a plugin below. The callback is the request's origin + /api/auth/callback/<provider>.
    // The scopes a client adds are ignored (story 14.21): the plugin sees to that too.
    socialProviders: {
      ...(github ? { github: { ...github, ...askedOf(tokens, "github") } } : {}),
      ...(google ? { google: { ...google, ...askedOf(tokens, "google") } } : {}),
    },
    // Story 14.9: Microsoft and Apple may start or join an account only with an email they verified.
    user: {
      validateUserInfo: async (data: Parameters<typeof refuseUnverifiedEmail>[0] & { user: { id?: string; email?: string } }, ctx: unknown) => {
        const refused = refuseUnverifiedEmail(data);
        if (refused || data.source.action !== "link-account" || !data.user.id) return refused;
        const { id: userId, email: theirs = "" } = data.user;
        const other = await otherEmailRefusal(env.DB, userId, theirs);
        if (other) return { error: other.code, errorDescription: other.message };
        const notNow = await linkRefusal(env.DB, userId, (ctx as SigningInContext | null)?.path);
        if (!notNow) linking = { userId, email: theirs };
        return notNow;
      },
    },
    // Story 6.17: a provider sign-in joins an existing account with the same email only when the provider says that email
    // is verified AND the account's own email is verified (no provider is trusted blindly), so nobody can take over an
    // account by registering its address with a provider that does not check it. Otherwise the sign-in is refused.
    account: {
      encryptOAuthTokens: true,
      accountLinking: {
        enabled: true,
        trustedProviders: [],
        requireLocalEmailVerified: true,
        allowDifferentEmails: false,
        // The routes decide when the last one can go (`mayUnlink`), before Better Auth is reached.
        allowUnlinkingAll: true,
      },
    },
    plugins: [
      bearer(),
      checkedProvidersPlugin(checked, env.DB),
      ...(email.secondFactorPassedBy ? [completeSecondFactorPlugin(env.DB, email.secondFactorPassedBy)] : []),
      // Story 6.17: Turnstile in front of every endpoint that sends a sign-in email, only when its secret is configured.
      // The token must be for this app's host (PX_APP_BASE_URL's, or the request's) and for the action TURNSTILE_ACTION.
      ...(turnstileSecret
        ? [
            captcha({
              provider: "cloudflare-turnstile",
              secretKey: turnstileSecret,
              endpoints: turnstileEndpoints(passwords),
              expectedAction: TURNSTILE_ACTION,
              allowedHostnames: [turnstileHostname(env, requestOrigin)],
            }),
          ]
        : []),
      // Story 6.17: sign-in (and sign-up) by an emailed one-time code, on every profile. The code is stored hashed, works
      // for 5 minutes and allows 3 wrong guesses; a sign-in with it for an unknown email creates the account (that is
      // sign-up on the free profile). A known and an unknown email get the same answer.
      ...(mailer
        ? [
            emailOTP({
              // Encrypted with the auth secret (Better Auth's symmetric encryption), not a plain digest a leaked row could
              // be brute-forced from (a 6-digit code has a million values).
              storeOTP: "encrypted",
              expiresIn: EMAIL_OTP_TTL_SECONDS,
              allowedAttempts: EMAIL_OTP_ATTEMPTS,
              ...(email.emailChangeFor ? { changeEmail: { enabled: true } } : {}),
              sendVerificationOTP: async ({ email: to, otp, type }) => {
                if (type === "change-email" && email.emailChangeFor) {
                  await deliver(emailChangeCodeEmail(to, email.emailChangeFor, otp));
                  return;
                }
                // Else only sign-in codes are mailed; the routes refuse the other kinds before this.
                if (type !== "sign-in") return;
                printDevSignInCode(env, to, otp); // Story 4.19: local `npm run dev` only (PX_DEV_PRINT_SIGNIN_CODES).
                await deliver(otpEmail(to, await userIdByEmail(env.DB, to), otp));
              },
            }),
          ]
        : []),
      // Story 3.3: email sign-in links for existing accounts only (no sign-up by link: sign-up keeps its own limits).
      // The token is stored hashed and is consumed on first use. An unknown email gets the same answer and no mail.
      ...(mailer
        ? [
            magicLink({
              storeToken: "hashed",
              expiresIn: MAGIC_LINK_TTL_SECONDS,
              disableSignUp: true,
              // The emailed link is the app's page with the token in the fragment; the page asks the user to confirm and
              // then posts it to /auth/magic-link/confirm (login-CSRF: opening a link alone never signs anyone in).
              sendMagicLink: async ({ email: to, token }) => {
                const userId = await userIdByEmail(env.DB, to);
                if (!userId) return;
                const origin = linkOrigin("magic-link");
                if (!origin) return;
                await deliver(magicLinkEmail(to, userId, fragmentLink(origin, "magic-token", token)));
              },
            }),
          ]
        : []),
      // Story 6.18: passkeys (WebAuthn, through SimpleWebAuthn), on every profile, whenever the app's origin is known and the
      // caller loaded the plugin (requests to /auth/passkey/* only). A passkey is added only by a signed-in user with a
      // verified email, from a session signed in within PASSKEY_STEP_UP_SECONDS (checked by the routes before Better Auth
      // runs; Better Auth's own freshness rule here is the whole session lifetime). No passkey-first sign-up: an account
      // starts with an emailed code or OAuth, so it always has a verified email to recover by. Each ceremony's challenge is
      // stored in the verification table for 5 minutes and consumed on first use; the response must come from this origin
      // and rpID, with user verification. A user lists and deletes only their own passkeys.
      ...("error" in relyingParty || !email.passkey
        ? []
        : [
            email.passkey({
              rpID: relyingParty.rpID,
              rpName: relyingParty.rpName,
              origin: relyingParty.origin,
              // Discoverable credentials, so "Sign in with a passkey" needs no email typed first.
              authenticatorSelection: { residentKey: "required", userVerification: PASSKEY_USER_VERIFICATION },
              registration: { requireSession: true },
            }),
          ]),
    ],
  });
}

/**
 * Story 14.21: a working access token of a user, for server code that calls GitHub's or Google's API. It is refreshed first
 * when it has run out and there is a refresh token. Null when there is none that works now: the provider could not be reached,
 * or the user has to sign in with it again. `providerTokens` is what `createAuthRoutes` was given. The answer is a credential: never send it to a browser.
 */
export async function providerAccessToken(
  env: AuthEnv,
  providerTokens: ProviderTokenOptions,
  userId: string,
  provider: "github" | "google",
): Promise<{ accessToken: string } | null> {
  if (!providerTokens[provider]) return null;
  const row = await env.DB.prepare(
    'SELECT "id" FROM "account" WHERE "userId" = ? AND "providerId" = ? AND "accessToken" IS NOT NULL ORDER BY "updatedAt" DESC LIMIT 1',
  )
    .bind(userId, provider)
    .first<{ id: string }>();
  if (!row) return null;
  const auth = createBetterAuth(env, undefined, undefined, undefined, { providerTokens });
  const api = auth.api as unknown as {
    getAccessToken: (input: { body: { accountId: string; userId: string } }) => Promise<{ accessToken?: string; accessTokenExpiresAt?: Date }>;
  };
  const get = () => api.getAccessToken({ body: { accountId: row.id, userId } });
  // Once more: another request may have refreshed it at the same moment, and used up the refresh token this one had.
  const found = await get()
    .catch(get)
    .catch(() => null);
  const over = found?.accessTokenExpiresAt && new Date(found.accessTokenExpiresAt).getTime() <= Date.now();
  return found?.accessToken && !over ? { accessToken: found.accessToken } : null;
}

/** The headers Better Auth is given, and whether they carry credentials (cookie names read as in the sdk's CSRF guard). */
export function normalizeAuthHeaders(rawHeaders: Headers): { headers: Headers; presentedCredentials: boolean } {
  const { headers, hasSessionCookie } = readSessionCookie(rawHeaders);
  return { headers, presentedCredentials: Boolean(headers.get("authorization")?.trim()) || hasSessionCookie };
}

const isoOf = (value: Date | string): string => (value instanceof Date ? value.toISOString() : String(value));

/** Story 14.7: records that a session was used now, at most once per SESSION_TOUCH_SECONDS. Best effort: never throws. */
async function touchSession(db: D1Like, sessionId: string, updatedAt: Date | string): Promise<void> {
  const last = new Date(updatedAt).getTime();
  const now = Date.now();
  if (Number.isFinite(last) && now - last < SESSION_TOUCH_SECONDS * 1000) return;
  try {
    // The cutoff again, in the statement: of several requests at once, only the first writes.
    await db
      .prepare('UPDATE "session" SET "updatedAt" = ? WHERE "id" = ? AND "updatedAt" <= ?')
      .bind(new Date(now).toISOString(), sessionId, new Date(now - SESSION_TOUCH_SECONDS * 1000).toISOString())
      .run();
  } catch {
    console.error("core-auth: session last-used time not recorded: TOUCH_FAILED");
  }
}

export async function resolveAuthSession(
  env: AuthEnv,
  request: Request,
  sessionDurationSeconds = 86400,
): Promise<{
  user: AuthUser | null;
  session: AuthSession | null;
  presentedCredentials: boolean;
}> {
  const { headers, presentedCredentials } = normalizeAuthHeaders(request.headers);
  if (!presentedCredentials) {
    return { user: null, session: null, presentedCredentials: false };
  }

  const auth = createBetterAuth(env, request.url, sessionDurationSeconds);
  // Story 4.29: a temporary D1 error is retried before it can become "no session" (a 401); once retries run out, any
  // error still means no session, as before. A refresh during the lookup writes an absolute expiry, so a replay is safe.
  const resolved = await withD1Retry(() => auth.api.getSession({ headers })).catch(() => null);
  if (!resolved || !resolved.session || !resolved.user) {
    return { user: null, session: null, presentedCredentials: true };
  }

  const expiresAtIso = resolved.session.expiresAt instanceof Date ? resolved.session.expiresAt.toISOString() : String(resolved.session.expiresAt);
  const expiresAtMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    return { user: null, session: null, presentedCredentials: true };
  }

  await touchSession(env.DB, resolved.session.id, resolved.session.updatedAt);

  const createdAtIso = resolved.user.createdAt instanceof Date ? resolved.user.createdAt.toISOString() : String(resolved.user.createdAt);

  return {
    user: {
      id: resolved.user.id,
      uid: resolved.user.id,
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
      signedInAt: isoOf(resolved.session.createdAt),
    },
    presentedCredentials: true,
  };
}
