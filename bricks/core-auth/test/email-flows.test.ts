import { env } from "cloudflare:workers";
import { Hono } from "hono";
import type { ExecutionContext } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration, rateLimit } from "@tangebricks/sdk";
import type { D1Like, RateLimitKey, TransactionalEmailSender } from "@tangebricks/sdk";
import { MockDeliveryAdapter, createMessageRoutes, createTransactionalEmail, transactionalEmail } from "@tangebricks/omnichannel-outbound";
import outbox1 from "../../omnichannel-outbound/migrations/0001_omnichannel_outbound.sql?raw";
import outbox2 from "../../omnichannel-outbound/migrations/0002_sender_verification_and_credentials.sql?raw";
import outbox3 from "../../omnichannel-outbound/migrations/0003_outbox.sql?raw";
import authMigrationSql from "../migrations/0001_core_auth.sql?raw";
import { MAGIC_LINK_TTL_SECONDS, RESET_PASSWORD_TOKEN_TTL_SECONDS, createAuthRoutes, sessionMiddleware } from "../src/index.ts";
import type { AuthEnv } from "../src/index.ts";
import manifest from "../brick.manifest.json";
import { CURRENT_SCRYPT } from "../src/password.ts";
import { hashPassword as betterAuthDefaultHash } from "better-auth/crypto";

// Story 3.3: password reset and email sign-in links through the transactional-email capability (the omnichannel-outbound
// outbox by default), with no enumeration, single-use expiring tokens, a safe link origin and rate limits.

const db = env.DB as unknown as D1Like;
const ORIGIN = "https://app.example.test";
const ACCESS_KEY = "email-flow-access-key-0123456789";

type TestEnv = AuthEnv & {
  POC_ACCESS_KEY?: string;
  PX_APP_BASE_URL?: string;
  PX_EMAIL_PROVIDER?: string;
  PX_EMAIL_FROM?: string;
  PX_EMAIL_CREDENTIALS?: string;
};
// The app's own origin is trusted (PX_ALLOWED_ORIGINS), so links in emails may point at it.
const TEST_ENV: TestEnv = {
  DB: db,
  BETTER_AUTH_SECRET: "test-better-auth-secret-key-0123456789abcdef",
  POC_ACCESS_KEY: ACCESS_KEY,
  PX_ALLOWED_ORIGINS: ORIGIN,
};

async function resetDb(): Promise<void> {
  for (const table of [
    "verification",
    "account",
    "session",
    "user",
    "msg_outbox",
    "msg_transactional_outbox",
    "msg_dispatches",
    "msg_channels",
    "px_rate_limits",
  ]) {
    await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
  }
  await applyMigration(db, authMigrationSql);
  await applyMigration(db, outbox1);
  await applyMigration(db, outbox2);
  await applyMigration(db, outbox3);
  await applyMigration(db, PX_RATE_LIMITS_DDL);
}

beforeEach(async () => {
  expect.hasAssertions();
  await resetDb();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * The rate limiter's clock in these tests: the middle of a ten-minute (and of an hour) window. The limiter counts in
 * fixed windows aligned to the epoch, so on the real clock a test whose requests straddle a window edge splits its count
 * across two windows and never reaches the limit (the CI flake on "the 21st sign-in from one address is 429").
 */
const PINNED_RATE_LIMIT_NOW = Date.UTC(2026, 0, 1, 0, 5, 0);

/** The assembled shape: identity on /api/*, the manifest's rate limits (when asked), core-auth's routes, the outbox route. */
function buildApp(options: { mailer?: TransactionalEmailSender | null; rateLimits?: boolean; rateLimitNow?: () => number; authProfile?: string } = {}) {
  const app = new Hono<{ Bindings: TestEnv }>();
  app.use("/api/*", sessionMiddleware);
  if (options.rateLimits) {
    const now = options.rateLimitNow ?? (() => PINNED_RATE_LIMIT_NOW);
    for (const rule of manifest.rateLimits) {
      app.on(rule.method, `/api${rule.path}`, rateLimit({ ...rule, key: rule.key as RateLimitKey }, { now }));
    }
  }
  const mailer = options.mailer === null ? undefined : (options.mailer ?? transactionalEmail);
  app.route("/api", createAuthRoutes({ sessionDuration: 86400, authProfile: options.authProfile ?? "paid", ...(mailer ? { mailer } : {}) }));
  app.route("/api", createMessageRoutes());
  app.notFound((c) => c.json({ error: "Not Found" }, 404));
  return app;
}

type App = ReturnType<typeof buildApp>;

async function call(
  app: App,
  method: string,
  path: string,
  options: { body?: unknown; cookie?: string; headers?: Record<string, string>; env?: TestEnv; url?: string; ctx?: ExecutionContext } = {},
) {
  const headers = new Headers(options.headers);
  if (options.cookie) headers.set("cookie", options.cookie);
  if (method !== "GET" && !headers.has("origin")) headers.set("origin", ORIGIN);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const res = await app.fetch(
    new Request(`${options.url ?? ORIGIN}${path}`, {
      method,
      headers,
      redirect: "manual",
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    }),
    options.env ?? TEST_ENV,
    options.ctx,
  );
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { status: res.status, text, json, headers: res.headers };
}

const cookieOf = (headers: Headers) =>
  (headers.getSetCookie?.() ?? [])
    .map((line) => line.split(";")[0]!)
    .filter((pair) => pair.includes("session_token=") && !pair.endsWith("="))
    .join("; ");

async function signUp(app: App, email: string, password: string) {
  const res = await call(app, "POST", "/api/auth/sign-up/email", { body: { email, password, name: "User" } });
  expect(res.status).toBe(200);
  return cookieOf(res.headers);
}

/** The outbox, read as the live run reads it: with the access key. */
async function outboxFor(app: App, recipient: string) {
  const res = await call(app, "GET", `/api/message-outbox?recipient=${encodeURIComponent(recipient)}`, { headers: { "x-poc-key": ACCESS_KEY } });
  expect(res.status).toBe(200);
  return (res.json.messages as Array<{ kind: string; subject: string; body: string }>) ?? [];
}

const linkIn = (body: string) => /https?:\/\/\S+/.exec(body)?.[0] ?? "";
/** The token a link carries in its fragment (`#reset-token=` / `#magic-token=`), or "". */
const fragmentToken = (link: string, name: "reset-token" | "magic-token") => new URLSearchParams(new URL(link).hash.slice(1)).get(name) ?? "";

/** Completes a sign-in link as the app's page does: a same-origin POST of the fragment's token. */
const confirmLink = (app: App, token: string, headers: Record<string, string> = {}) =>
  call(app, "POST", "/api/auth/magic-link/confirm", { body: { token }, headers: { "sec-fetch-site": "same-origin", ...headers } });

describe("password reset by email (story 3.3)", () => {
  test("a known and an unknown email get the same 200 answer; only the known one gets one message, its token only in the link's fragment", async () => {
    const app = buildApp();
    await signUp(app, "ada@example.com", "first-password-1");
    const known = await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "ada@example.com", redirectTo: "/" } });
    const unknown = await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "nobody@example.com", redirectTo: "/" } });
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(known.status);
    expect(unknown.text).toBe(known.text);
    expect(known.json).toEqual({ status: true, message: expect.any(String) });

    const mails = await outboxFor(app, "ada@example.com");
    expect(mails).toHaveLength(1);
    expect(mails[0]!.kind).toBe("password-reset");
    const link = new URL(linkIn(mails[0]!.body));
    expect(link.origin).toBe(ORIGIN);
    // No token in anything a server sees: the path is the app's page and there is no query.
    expect(link.pathname).toBe("/");
    expect(link.search).toBe("");
    const token = fragmentToken(link.href, "reset-token");
    expect(token).toMatch(/^[A-Za-z0-9]{16,}$/);
    expect(known.text).not.toContain(token);
    expect(await outboxFor(app, "nobody@example.com")).toHaveLength(0);
  });

  test("the page posts the fragment's token: the reset works once, ends old sessions, and the new password signs in", async () => {
    const app = buildApp();
    const oldCookie = await signUp(app, "ada@example.com", "first-password-1");
    await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "ada@example.com" } });
    const token = fragmentToken(linkIn((await outboxFor(app, "ada@example.com"))[0]!.body), "reset-token");

    // Better Auth's own GET route still works for a client that uses it.
    const landing = await call(app, "GET", `/api/auth/reset-password/${token}?callbackURL=/`);
    expect(landing.status).toBe(302);
    expect(new URL(landing.headers.get("location")!).searchParams.get("token")).toBe(token);

    const reset = await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: "second-password-2" } });
    expect(reset.status).toBe(200);
    expect(reset.text).not.toContain(token);
    const again = await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: "third-password-3" } });
    expect(again.status).toBe(400);
    expect(again.json.code).toBe("INVALID_TOKEN");

    expect((await call(app, "GET", "/api/auth/me", { cookie: oldCookie })).status).toBe(401);
    // The browser still holding that revoked cookie can sign out and sign in again (it is ignored on /api/auth/*).
    expect((await call(app, "POST", "/api/auth/sign-out", { body: {}, cookie: oldCookie })).status).toBe(200);
    const staleSignIn = await call(app, "POST", "/api/auth/sign-in/email", {
      body: { email: "ada@example.com", password: "second-password-2" },
      cookie: oldCookie,
    });
    expect(staleSignIn.status).toBe(200);
    // Everywhere else a stale credential is still refused.
    expect((await call(app, "GET", "/api/message-outbox", { cookie: oldCookie, headers: { "x-poc-key": ACCESS_KEY } })).status).toBe(401);
    expect((await call(app, "POST", "/api/auth/sign-in/email", { body: { email: "ada@example.com", password: "first-password-1" } })).status).toBe(401);
    const signIn = await call(app, "POST", "/api/auth/sign-in/email", { body: { email: "ada@example.com", password: "second-password-2" } });
    expect(signIn.status).toBe(200);
    expect((await call(app, "GET", "/api/auth/me", { cookie: cookieOf(signIn.headers) })).json.user).toMatchObject({ email: "ada@example.com" });
  });

  test("a completed reset marks the email verified, so a later sign-in link keeps the password just set", async () => {
    const app = buildApp();
    await signUp(app, "ada@example.com", "first-password-1");
    expect(await db.prepare('SELECT "emailVerified" AS v FROM "user"').first<{ v: number }>()).toEqual({ v: 0 });
    await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "ada@example.com" } });
    const token = fragmentToken(linkIn((await outboxFor(app, "ada@example.com"))[0]!.body), "reset-token");
    expect((await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: "second-password-2" } })).status).toBe(200);
    expect(await db.prepare('SELECT "emailVerified" AS v FROM "user"').first<{ v: number }>()).toEqual({ v: 1 });

    await call(app, "POST", "/api/auth/sign-in/magic-link", { body: { email: "ada@example.com" } });
    const magic = (await outboxFor(app, "ada@example.com")).find((m) => m.kind === "magic-link")!;
    expect((await confirmLink(app, fragmentToken(linkIn(magic.body), "magic-token"))).status).toBe(200);
    const signIn = await call(app, "POST", "/api/auth/sign-in/email", { body: { email: "ada@example.com", password: "second-password-2" } });
    expect(signIn.status).toBe(200);
  });

  test("an expired reset link is refused", async () => {
    const app = buildApp();
    await signUp(app, "ada@example.com", "first-password-1");
    await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "ada@example.com", redirectTo: "/" } });
    const token = fragmentToken(linkIn((await outboxFor(app, "ada@example.com"))[0]!.body), "reset-token");
    const row = await db
      .prepare("SELECT expiresAt FROM verification WHERE identifier = ?")
      .bind(`reset-password:${token}`)
      .first<{ expiresAt: string | number }>();
    expect(row).not.toBeNull();
    const ttl = (new Date(row!.expiresAt).getTime() - Date.now()) / 1000;
    expect(ttl).toBeGreaterThan(RESET_PASSWORD_TOKEN_TTL_SECONDS - 60);
    expect(ttl).toBeLessThanOrEqual(RESET_PASSWORD_TOKEN_TTL_SECONDS);
    const past = typeof row!.expiresAt === "number" ? Date.now() - 1000 : new Date(Date.now() - 1000).toISOString();
    await db.prepare("UPDATE verification SET expiresAt = ? WHERE identifier = ?").bind(past, `reset-password:${token}`).run();
    const reset = await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: "second-password-2" } });
    expect(reset.status).toBe(400);
    expect(reset.json.code).toBe("INVALID_TOKEN");
  });

  test("a redirect to another origin is refused and nothing is mailed", async () => {
    const app = buildApp();
    await signUp(app, "ada@example.com", "first-password-1");
    const res = await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "ada@example.com", redirectTo: "https://evil.example/steal" } });
    expect(res.status).toBe(403);
    expect(await outboxFor(app, "ada@example.com")).toHaveLength(0);
  });
});

describe("password hashes on the email paths (story 6.10)", () => {
  const credentialHash = async (email: string) =>
    (
      await db
        .prepare('SELECT a."password" AS password FROM "account" a JOIN "user" u ON u.id = a."userId" WHERE u.email = ? AND a."providerId" = \'credential\'')
        .bind(email)
        .first<{ password: string | null }>()
    )?.password ?? null;
  const CURRENT_PREFIX = `v2$scrypt$ln=${CURRENT_SCRYPT.ln},r=${CURRENT_SCRYPT.r},p=${CURRENT_SCRYPT.p}$`;

  test("a reset over a legacy hash stores the current format, and the new password signs in", async () => {
    const app = buildApp();
    await signUp(app, "ada@example.com", "first-password-1");
    await db
      .prepare('UPDATE "account" SET "password" = ? WHERE "providerId" = \'credential\'')
      .bind(await betterAuthDefaultHash("first-password-1"))
      .run();
    await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "ada@example.com" } });
    const token = fragmentToken(linkIn((await outboxFor(app, "ada@example.com"))[0]!.body), "reset-token");
    expect((await call(app, "POST", "/api/auth/reset-password", { body: { token, newPassword: "second-password-2" } })).status).toBe(200);
    const stored = await credentialHash("ada@example.com");
    expect(stored?.startsWith(CURRENT_PREFIX)).toBe(true);
    expect((await call(app, "POST", "/api/auth/sign-in/email", { body: { email: "ada@example.com", password: "second-password-2" } })).status).toBe(200);
    expect(await credentialHash("ada@example.com")).toBe(stored);
  });

  test("a sign-in link stores no password and leaves the stored hash as it was; that password still signs in", async () => {
    const app = buildApp();
    await signUp(app, "ada@example.com", "first-password-1");
    await db.prepare('UPDATE "user" SET "emailVerified" = 1').run();
    const before = await credentialHash("ada@example.com");
    expect(before?.startsWith(CURRENT_PREFIX)).toBe(true);
    await call(app, "POST", "/api/auth/sign-in/magic-link", { body: { email: "ada@example.com" } });
    const magic = (await outboxFor(app, "ada@example.com")).find((m) => m.kind === "magic-link")!;
    expect((await confirmLink(app, fragmentToken(linkIn(magic.body), "magic-token"))).status).toBe(200);
    expect(await credentialHash("ada@example.com")).toBe(before);
    expect((await call(app, "POST", "/api/auth/sign-in/email", { body: { email: "ada@example.com", password: "first-password-1" } })).status).toBe(200);
  });
});

describe("the link origin is a trusted one (story 3.3)", () => {
  test("a request served at an untrusted origin gets the same generic answer and no link is mailed (logged)", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(args.map(String).join(" ")));
    const app = buildApp();
    await signUp(app, "ada@example.com", "first-password-1");
    const trusted = await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "nobody@example.com" } });
    const evil = "https://evil.example";
    const reset = await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "ada@example.com" }, url: evil, headers: { origin: evil } });
    const magic = await call(app, "POST", "/api/auth/sign-in/magic-link", { body: { email: "ada@example.com" }, url: evil, headers: { origin: evil } });
    expect(reset.status).toBe(200);
    expect(reset.text).toBe(trusted.text);
    expect(magic.status).toBe(200);
    expect(await outboxFor(app, "ada@example.com")).toHaveLength(0);
    expect(errors.join("\n")).toMatch(/not a trusted origin/);
  });

  test("with PX_APP_BASE_URL set, links use it, while Better Auth's own base URL (the OAuth redirect URI) stays the request's origin", async () => {
    const app = buildApp();
    const configured = { ...TEST_ENV, PX_APP_BASE_URL: "https://app.example.com", GITHUB_CLIENT_ID: "gh-id", GITHUB_CLIENT_SECRET: "gh-secret" };
    await signUp(app, "ada@example.com", "first-password-1");
    await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "ada@example.com" }, env: configured });
    const mails = await outboxFor(app, "ada@example.com");
    expect(new URL(linkIn(mails[0]!.body)).origin).toBe("https://app.example.com");
    const social = await call(app, "POST", "/api/auth/sign-in/social", { body: { provider: "github", callbackURL: "/" }, env: configured });
    expect(social.status).toBe(200);
    const redirectUri = new URL(String(social.json.url)).searchParams.get("redirect_uri") ?? "";
    expect(redirectUri.startsWith(`${ORIGIN}/api/auth/callback/github`)).toBe(true);
  });

  test("an invalid PX_APP_BASE_URL never breaks auth: sign-in works, reset answers the generic 200, no link is mailed (logged)", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(args.map(String).join(" ")));
    const app = buildApp();
    const broken = { ...TEST_ENV, PX_APP_BASE_URL: "not a url" };
    await signUp(app, "ada@example.com", "first-password-1");
    expect((await call(app, "POST", "/api/auth/sign-in/email", { body: { email: "ada@example.com", password: "first-password-1" }, env: broken })).status).toBe(
      200,
    );
    const reset = await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "ada@example.com" }, env: broken });
    expect(reset.status).toBe(200);
    expect(reset.json.status).toBe(true);
    expect(await outboxFor(app, "ada@example.com")).toHaveLength(0);
    expect(errors.join("\n")).toMatch(/PX_APP_BASE_URL is not an http\(s\) origin/);
  });
});

describe("email sign-in links (magic link, story 3.3)", () => {
  test("a known email gets one link to the app's page; confirming it signs in once; reuse is refused; an unknown email gets the same answer and no mail", async () => {
    const app = buildApp();
    await signUp(app, "ada@example.com", "first-password-1");
    const known = await call(app, "POST", "/api/auth/sign-in/magic-link", { body: { email: "ada@example.com", callbackURL: "/" } });
    const unknown = await call(app, "POST", "/api/auth/sign-in/magic-link", { body: { email: "nobody@example.com", callbackURL: "/" } });
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(unknown.text).toBe(known.text);
    expect(await outboxFor(app, "nobody@example.com")).toHaveLength(0);
    // Nobody was signed up by asking.
    expect(await db.prepare('SELECT COUNT(*) AS n FROM "user"').first<{ n: number }>()).toEqual({ n: 1 });

    const mails = await outboxFor(app, "ada@example.com");
    expect(mails).toHaveLength(1);
    expect(mails[0]!.kind).toBe("magic-link");
    const link = new URL(linkIn(mails[0]!.body));
    expect(link.origin).toBe(ORIGIN);
    expect(link.pathname).toBe("/");
    expect(link.search).toBe("");
    const token = fragmentToken(link.href, "magic-token");
    expect(known.text).not.toContain(token);
    // Stored hashed: the token itself is nowhere in the database (one row per request, the unknown one never mailed).
    const stored = await db.prepare("SELECT identifier FROM verification WHERE identifier LIKE 'magic-link:%'").all<{ identifier: string }>();
    expect(stored.results).toHaveLength(2);
    for (const row of stored.results) expect(row.identifier).not.toContain(token);

    const first = await confirmLink(app, token);
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ ok: true, user: { email: "ada@example.com" } });
    expect(first.text).not.toContain(token);
    const cookie = cookieOf(first.headers);
    expect(cookie).toMatch(/session_token=/);
    expect((await call(app, "GET", "/api/auth/me", { cookie })).json.user).toMatchObject({ email: "ada@example.com" });

    const second = await confirmLink(app, token);
    expect(second.status).toBe(400);
    expect((second.json.error as { code: string }).code).toBe("INVALID_TOKEN");
    expect(cookieOf(second.headers)).toBe("");
  });

  test("login CSRF: a cross-site or foreign-origin attempt is refused and does not use the link up", async () => {
    const app = buildApp();
    await signUp(app, "ada@example.com", "first-password-1");
    await call(app, "POST", "/api/auth/sign-in/magic-link", { body: { email: "ada@example.com" } });
    const token = fragmentToken(linkIn((await outboxFor(app, "ada@example.com"))[0]!.body), "magic-token");
    for (const site of ["cross-site", "same-site"]) {
      const res = await confirmLink(app, token, { "sec-fetch-site": site });
      expect(res.status).toBe(403);
      expect((res.json.error as { code: string }).code).toBe("CROSS_SITE_REFUSED");
      const get = await call(app, "GET", `/api/auth/magic-link/verify?token=${token}&callbackURL=/`, { headers: { "sec-fetch-site": site } });
      expect(get.status).toBe(403);
      expect(cookieOf(get.headers)).toBe("");
    }
    const foreign = await confirmLink(app, token, { origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    expect(cookieOf(foreign.headers)).toBe("");
    // The link still works from the app's own page.
    expect((await confirmLink(app, token)).status).toBe(200);
  });

  test("an expired sign-in link is refused", async () => {
    const app = buildApp();
    await signUp(app, "ada@example.com", "first-password-1");
    await call(app, "POST", "/api/auth/sign-in/magic-link", { body: { email: "ada@example.com", callbackURL: "/" } });
    const token = fragmentToken(linkIn((await outboxFor(app, "ada@example.com"))[0]!.body), "magic-token");
    const row = await db.prepare("SELECT expiresAt FROM verification WHERE identifier LIKE 'magic-link:%'").first<{ expiresAt: string | number }>();
    const ttl = (new Date(row!.expiresAt).getTime() - Date.now()) / 1000;
    expect(ttl).toBeGreaterThan(MAGIC_LINK_TTL_SECONDS - 60);
    expect(ttl).toBeLessThanOrEqual(MAGIC_LINK_TTL_SECONDS);
    const past = typeof row!.expiresAt === "number" ? Date.now() - 1000 : new Date(Date.now() - 1000).toISOString();
    await db.prepare("UPDATE verification SET expiresAt = ? WHERE identifier LIKE 'magic-link:%'").bind(past).run();
    const res = await confirmLink(app, token);
    expect(res.status).toBe(400);
    expect(cookieOf(res.headers)).toBe("");
  });
});

describe("tokens stay out of answers and logs; mail goes after the answer where the Worker can (story 3.3)", () => {
  test("no console line during reset and magic-link flows carries a token or a link", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    const app = buildApp();
    await signUp(app, "ada@example.com", "first-password-1");
    await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "ada@example.com", redirectTo: "/" } });
    await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "nobody@example.com", redirectTo: "/" } });
    await call(app, "POST", "/api/auth/sign-in/magic-link", { body: { email: "ada@example.com", callbackURL: "/" } });
    const mails = await outboxFor(app, "ada@example.com");
    expect(mails).toHaveLength(2);
    const resetToken = fragmentToken(linkIn(mails.find((m) => m.kind === "password-reset")!.body), "reset-token");
    const magicToken = fragmentToken(linkIn(mails.find((m) => m.kind === "magic-link")!.body), "magic-token");
    await confirmLink(app, magicToken);
    await confirmLink(app, magicToken);
    await call(app, "POST", "/api/auth/reset-password", { body: { token: resetToken, newPassword: "second-password-2" } });
    const secrets = [resetToken, magicToken];
    const logged = lines.join("\n");
    for (const secret of secrets) expect(logged).not.toContain(secret);
    expect(logged).not.toContain("reset-token=");
    expect(logged).not.toContain("magic-token=");
  });

  test("with an execution context, the send is handed to waitUntil and the answer is the same for a known and an unknown email", async () => {
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void tasks.push(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
    const app = buildApp();
    await signUp(app, "ada@example.com", "first-password-1");
    const known = await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "ada@example.com", redirectTo: "/" }, ctx });
    const unknown = await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "nobody@example.com", redirectTo: "/" }, ctx });
    expect(unknown.text).toBe(known.text);
    expect(tasks).toHaveLength(1);
    await Promise.all(tasks);
    expect(await outboxFor(app, "ada@example.com")).toHaveLength(1);
    const knownLink = await call(app, "POST", "/api/auth/sign-in/magic-link", { body: { email: "ada@example.com", callbackURL: "/" }, ctx });
    const unknownLink = await call(app, "POST", "/api/auth/sign-in/magic-link", { body: { email: "nobody@example.com", callbackURL: "/" }, ctx });
    expect(unknownLink.text).toBe(knownLink.text);
    expect(tasks).toHaveLength(2);
    await Promise.all(tasks);
    expect(await outboxFor(app, "ada@example.com")).toHaveLength(2);
  });
});

describe("providers (story 3.3)", () => {
  test("a real provider configured: the mail goes through it and the outbox stays empty", async () => {
    const adapter = new MockDeliveryAdapter();
    const mailer = createTransactionalEmail({ adapters: { mockmail: adapter } });
    const app = buildApp({ mailer });
    const configured = { ...TEST_ENV, PX_EMAIL_PROVIDER: "mockmail", PX_EMAIL_FROM: "noreply@example.com", PX_EMAIL_CREDENTIALS: '{"apiKey":"k-1"}' };
    await signUp(app, "ada@example.com", "first-password-1");
    const res = await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "ada@example.com", redirectTo: "/" }, env: configured });
    expect(res.status).toBe(200);
    expect(adapter.sentMessages).toHaveLength(1);
    expect(adapter.sentMessages[0]!.message.recipient).toBe("ada@example.com");
    expect(adapter.sentMessages[0]!.message.body).toContain(`${ORIGIN}/#reset-token=`);
    expect(await outboxFor(app, "ada@example.com")).toHaveLength(0);
  });

  test("with no transactional-email provider, reset is off (the same answer for every email) and there is no magic-link endpoint", async () => {
    const app = buildApp({ mailer: null });
    await signUp(app, "ada@example.com", "first-password-1");
    const known = await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "ada@example.com" } });
    const unknown = await call(app, "POST", "/api/auth/request-password-reset", { body: { email: "nobody@example.com" } });
    expect(known.status).toBe(400);
    expect(known.json.code).toBe("RESET_PASSWORD_DISABLED");
    expect(unknown.text).toBe(known.text);
    expect((await call(app, "POST", "/api/auth/sign-in/magic-link", { body: { email: "ada@example.com" } })).status).toBe(404);
    expect((await confirmLink(app, "anything")).status).toBe(404);
  });
});

describe("rate limits on reset and sign-in link requests (story 3.3)", () => {
  test("per email: the 4th request for one email in an hour is 429, even from different addresses", async () => {
    const app = buildApp({ rateLimits: true });
    for (const path of ["/api/auth/request-password-reset", "/api/auth/sign-in/magic-link"]) {
      const statuses: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        const res = await call(app, "POST", path, {
          body: { email: `victim-${path.length}@example.com` },
          headers: { "x-forwarded-for": `198.51.100.${i + 1}` },
        });
        statuses.push(res.status);
      }
      expect(statuses.slice(0, 3).every((s) => s !== 429)).toBe(true);
      expect(statuses[3]).toBe(429);
    }
  });

  test("per IP: the 6th request from one address in an hour is 429, across different emails", async () => {
    const app = buildApp({ rateLimits: true });
    for (const [path, ip] of [
      ["/api/auth/request-password-reset", "203.0.113.7"],
      ["/api/auth/sign-in/magic-link", "203.0.113.8"],
    ] as const) {
      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) {
        const res = await call(app, "POST", path, { body: { email: `user${i}@example.com` }, headers: { "x-forwarded-for": ip } });
        statuses.push(res.status);
      }
      expect(statuses.slice(0, 5).every((s) => s !== 429)).toBe(true);
      expect(statuses[5]).toBe(429);
    }
  });

  test("the manifest declares the limits and wires the mailer through the capability, never an import", () => {
    const rules = manifest.rateLimits.map((r) => `${r.method} ${r.path} ${r.key} ${r.limit}/${r.windowSeconds}`);
    expect(rules).toEqual(
      expect.arrayContaining([
        "POST /auth/request-password-reset ip 5/3600",
        "POST /auth/request-password-reset field:email 3/3600",
        "POST /auth/sign-in/magic-link ip 5/3600",
        "POST /auth/sign-in/magic-link field:email 3/3600",
        "POST /auth/reset-password ip 10/600",
        "GET /auth/reset-password/:token ip 20/600",
        "GET /auth/magic-link/verify ip 20/600",
        "POST /auth/magic-link/confirm ip 20/600",
        // Story 6.10: password sign-up and sign-in, per IP and per email, on the brick's routes and Better Auth's.
        "POST /auth/signup ip 5/3600",
        "POST /auth/signup field:email 5/3600",
        "POST /auth/sign-up/email ip 5/3600",
        "POST /auth/sign-up/email field:email 5/3600",
        "POST /auth/login ip 20/600",
        "POST /auth/login field:email 10/600",
        "POST /auth/sign-in/email ip 20/600",
        "POST /auth/sign-in/email field:email 10/600",
      ]),
    );
    expect(manifest.worker.routes[0]!.options).toMatchObject({ mailer: { $capability: "transactional-email.transactionalEmail", requiredWhen: "provided" } });
    expect(manifest.requires).toEqual([]);
  });
});

describe("rate limits on password sign-up and sign-in (story 6.10)", () => {
  const post = (app: App, path: string, body: unknown, ip: string) => call(app, "POST", path, { body, headers: { "x-forwarded-for": ip } });

  test("sign-up per email: the 6th attempt for one email in an hour is 429, even from different addresses", async () => {
    const app = buildApp({ rateLimits: true });
    for (const path of ["/api/auth/signup", "/api/auth/sign-up/email"]) {
      const email = `taken-${path.length}@example.com`;
      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) statuses.push((await post(app, path, { email, password: "first-password-1", name: "U" }, `198.51.100.${i + 10}`)).status);
      expect(statuses.slice(0, 5).every((s) => s !== 429)).toBe(true);
      expect(statuses[5]).toBe(429);
    }
  });

  test("sign-up per IP: the 6th from one address in an hour is 429, across different emails", async () => {
    const app = buildApp({ rateLimits: true });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1)
      statuses.push((await post(app, "/api/auth/signup", { email: `u${i}@example.com`, password: "first-password-1" }, "203.0.113.20")).status);
    expect(statuses.slice(0, 5).every((s) => s === 201)).toBe(true);
    expect(statuses[5]).toBe(429);
  });

  test("sign-in per email: the 11th attempt for one email in ten minutes is 429, even from different addresses", async () => {
    const app = buildApp({ rateLimits: true });
    await signUp(app, "ada@example.com", "first-password-1");
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1)
      statuses.push((await post(app, "/api/auth/login", { email: "ada@example.com", password: "wrong-password-1" }, `198.51.100.${i + 30}`)).status);
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  test("sign-in per IP: the 21st from one address in ten minutes is 429, across different emails", async () => {
    const app = buildApp({ rateLimits: true });
    const statuses: number[] = [];
    for (let i = 0; i < 21; i += 1)
      statuses.push((await post(app, "/api/auth/sign-in/email", { email: `n${i}@example.com`, password: "wrong-password-1" }, "203.0.113.21")).status);
    expect(statuses.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  test("sign-in per IP at the window edge: 21 attempts inside one window are refused, a new window counts afresh", async () => {
    // Ten-minute windows start on multiples of 600 s since the epoch. Attempt i is made at startMs + i.
    const edge = Date.UTC(2026, 0, 1, 0, 10, 0);
    const sendFrom = async (startMs: number, ip: string) => {
      let t = startMs;
      const app = buildApp({ rateLimits: true, rateLimitNow: () => t });
      const statuses: number[] = [];
      for (let i = 0; i < 21; i += 1) {
        t = startMs + i;
        statuses.push((await post(app, "/api/auth/sign-in/email", { email: `e${i}@example.com`, password: "wrong-password-1" }, ip)).status);
      }
      return { statuses, lastMs: t };
    };

    // All 21 end on the last millisecond before the edge: one window, so the 21st is refused.
    const inside = await sendFrom(edge - 21, "203.0.113.22");
    expect(inside.lastMs).toBe(edge - 1);
    expect(inside.statuses.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(inside.statuses[20]).toBe(429);

    // Starting one attempt later, the 21st lands on the edge: the old window's 20 are gone and it counts as the first
    // of a new window. This is what an unpinned clock did to the test above.
    const straddling = await sendFrom(edge - 20, "203.0.113.23");
    expect(straddling.lastMs).toBe(edge);
    expect(straddling.statuses.every((s) => s === 401)).toBe(true);
  });
});
