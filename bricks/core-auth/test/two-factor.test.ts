import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration, secondFactorOf, unsealJson } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { accountDeletionGuard, createWorkspaceRoutes, workspaceMiddleware } from "@tangebricks/multi-workspace";
import { createMessageRoutes, transactionalEmail } from "@tangebricks/omnichannel-outbound";
import outbox1 from "../../omnichannel-outbound/migrations/0001_omnichannel_outbound.sql?raw";
import outbox2 from "../../omnichannel-outbound/migrations/0002_sender_verification_and_credentials.sql?raw";
import outbox3 from "../../omnichannel-outbound/migrations/0003_outbox.sql?raw";
import workspaces1 from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import workspaces2 from "../../multi-workspace/migrations/0002_invite_email_expiry.sql?raw";
import workspaces3 from "../../multi-workspace/migrations/0003_two_factor_rule.sql?raw";
import auth1 from "../migrations/0001_core_auth.sql?raw";
import auth2 from "../migrations/0002_passkeys.sql?raw";
import auth3 from "../migrations/0003_two_factor.sql?raw";
import auth4 from "../migrations/0004_one_account_per_provider_identity.sql?raw";
import manifest from "../brick.manifest.json";
import { STEP_UP_SECONDS, createAuthRoutes, createBetterAuth, secondFactorRecent, sessionMiddleware, twoFactorOn } from "../src/index.ts";
import type { AuthEnv } from "../src/index.ts";
import { base32Decode, base32Encode, totpCode, totpStep } from "../src/totp.ts";
import { secondFactorTime } from "../src/two-factor.ts";
import { SoftwareAuthenticator } from "./support/software-authenticator.ts";

// Story 14.8: two-factor sign-in. Every sign-in method stops at the second factor, codes work once, guesses are limited,
// and the settings need a code of their own.

const db = env.DB as unknown as D1Like;
const ORIGIN = "https://app.example.test";
const SPA = "https://spa.example.test";
const ACCESS_KEY = "two-factor-access-key-0123456789";
type TestEnv = AuthEnv & { POC_ACCESS_KEY: string; PX_RATE_LIMITS?: string };
const TEST_ENV: TestEnv = {
  DB: db,
  BETTER_AUTH_SECRET: "test-better-auth-secret-key-0123456789abcdef",
  POC_ACCESS_KEY: ACCESS_KEY,
  PX_ALLOWED_ORIGINS: `${ORIGIN},${SPA}`,
  GITHUB_CLIENT_ID: "github-test-client-id",
  GITHUB_CLIENT_SECRET: "github-test-client-secret",
  GOOGLE_CLIENT_ID: "google-test-client-id",
  GOOGLE_CLIENT_SECRET: "google-test-client-secret",
};
const TABLES =
  "mw_invites mw_members mw_workspaces two_factor passkey verification account session user msg_outbox msg_transactional_outbox msg_dispatches msg_channels px_rate_limits";

async function migrate(...sql: string[]) {
  for (const table of TABLES.split(" ")) await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
  for (const one of sql) await applyMigration(db, one);
}
beforeEach(async () => {
  expect.hasAssertions();
  await migrate(auth1, auth2, auth3, outbox1, outbox2, outbox3, workspaces1, workspaces2, workspaces3, PX_RATE_LIMITS_DDL);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function buildApp() {
  const app = new Hono<{ Bindings: AuthEnv }>();
  app.use("/api/*", sessionMiddleware);
  app.route("/api", createAuthRoutes({ authProfile: "paid", mailer: transactionalEmail, accountDeletionGuard }));
  app.route("/api", createMessageRoutes());
  app.route("/api", createWorkspaceRoutes());
  app.use("/api/things", workspaceMiddleware as never);
  app.get("/api/things", (c) => c.json({ ok: true }));
  return app;
}
const app = buildApp();

/** A browser: a cookie jar and its page's origin. */
class Browser {
  readonly jar = new Map<string, string>();
  async call(method: string, path: string, body?: unknown, extra: { headers?: Record<string, string>; env?: AuthEnv } = {}) {
    const headers = new Headers({ origin: ORIGIN, ...extra.headers });
    if (this.jar.size > 0) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    if (body !== undefined) headers.set("content-type", "application/json");
    const res = await app.fetch(
      new Request(`${ORIGIN}${path}`, { method, headers, redirect: "manual", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
      extra.env ?? TEST_ENV,
    );
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";");
      const at = pair!.indexOf("=");
      if (at === pair!.length - 1 || attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))) this.jar.delete(pair!.slice(0, at));
      else this.jar.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    const text = await res.text();
    let json: any = {};
    try {
      json = JSON.parse(text);
    } catch {
      json = {};
    }
    return { status: res.status, headers: res.headers, text, json };
  }
  async signedIn() {
    return (await this.call("GET", "/api/auth/me")).status === 200;
  }
}

async function mails(recipient: string, kind: string): Promise<string[]> {
  const res = await new Browser().call("GET", `/api/message-outbox?recipient=${encodeURIComponent(recipient)}`, undefined, {
    headers: { "x-poc-key": ACCESS_KEY },
  });
  return (res.json.messages as Array<{ kind: string; body: string }>).filter((m) => m.kind === kind).map((m) => m.body);
}

/** The first step of an emailed-code sign-in. */
async function byCode(browser: Browser, email: string) {
  await browser.call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  const otp = /\b(\d{6})\b/.exec((await mails(email, "email-otp"))[0] ?? "")?.[1];
  return browser.call("POST", "/api/auth/sign-in/email-otp", { email, otp, name: "Test User" });
}

interface User {
  browser: Browser;
  id: string;
  email: string;
  secret: string;
  recoveryCodes: string[];
}

const ALICE = "alice@example.test";
const PASSWORD = "correct horse battery";

async function signUp(email = ALICE): Promise<{ browser: Browser; id: string }> {
  const browser = new Browser();
  const res = await byCode(browser, email);
  expect(res.status, res.text).toBe(200);
  return { browser, id: res.json.user.id };
}

/** A user with two-factor on. */
async function enrolled(email = ALICE): Promise<User> {
  const { browser, id } = await signUp(email);
  const setup = await browser.call("POST", "/api/auth/two-factor/setup");
  expect(setup.status, setup.text).toBe(200);
  const { secret } = setup.json;
  const on = await browser.call("POST", "/api/auth/two-factor/enable", { code: await totpCode(secret, totpStep(Date.now())) });
  expect(on.status, on.text).toBe(200);
  return { browser, id, email, secret, recoveryCodes: on.json.recoveryCodes };
}

/** A code that works now: the used step is forgotten first, as if time had passed. */
async function freshCode(user: Pick<User, "id" | "secret">): Promise<string> {
  await db.prepare('UPDATE "two_factor" SET "lastUsedStep" = 0 WHERE "userId" = ?').bind(user.id).run();
  return totpCode(user.secret, totpStep(Date.now()));
}
async function wrongCode(user: Pick<User, "secret">): Promise<string> {
  const now = totpStep(Date.now());
  const right = await Promise.all([-2, -1, 0, 1, 2].map((d) => totpCode(user.secret, now + d)));
  return ["000000", "111111", "222222", "333333", "444444", "555555"].find((c) => !right.includes(c))!;
}

const sessions = async (userId: string) =>
  Number((await db.prepare('SELECT COUNT(*) AS n FROM "session" WHERE "userId" = ?').bind(userId).first<{ n: number }>())!.n);
const row = (userId: string) => db.prepare('SELECT * FROM "two_factor" WHERE "userId" = ?').bind(userId).first<Record<string, any>>();
const verify = (browser: Browser, challenge: string, code: string, extra = {}) =>
  browser.call("POST", "/api/auth/two-factor/verify", { challenge, code }, extra);

/** Starts a sign-in by emailed code; the challenge it stops at. */
async function challengeFor(user: User, browser = new Browser()): Promise<string> {
  const res = await byCode(browser, user.email);
  expect(res.json.code, res.text).toBe("TWO_FACTOR_REQUIRED");
  return res.json.twoFactor.challenge;
}

async function setPassword(user: { email: string }) {
  await new Browser().call("POST", "/api/auth/request-password-reset", { email: user.email, redirectTo: "/" });
  const token = /#reset-token=(\S+)/.exec((await mails(user.email, "password-reset"))[0]!)![1]!;
  const res = await new Browser().call("POST", "/api/auth/reset-password", { token: decodeURIComponent(token), newPassword: PASSWORD });
  expect(res.status, res.text).toBe(200);
}

/** Asks for an email change; the code that was mailed to the new address. */
async function emailChangeCode(browser: Browser, newEmail: string): Promise<string> {
  const res = await browser.call("POST", "/api/auth/email-change/request", { newEmail });
  expect(res.status, res.text).toBe(200);
  return /\b(\d{6})\b/.exec((await mails(newEmail, "email-change"))[0]!)![1]!;
}
const emailOf = async (userId: string) => (await db.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(userId).first<{ email: string }>())?.email;

const magicToken = async (browser: Browser, email: string, callbackURL?: string) => {
  await browser.call("POST", "/api/auth/sign-in/magic-link", { email, ...(callbackURL ? { callbackURL } : {}) });
  return decodeURIComponent(/#magic-token=(\S+)/.exec((await mails(email, "magic-link"))[0]!)![1]!);
};

const b64url = (data: Uint8Array | string) =>
  btoa(typeof data === "string" ? data : String.fromCharCode(...data))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** Stands in for GitHub and Google, both knowing `email`; an ID token signed by that Google. */
async function fakeProviders(email: string, nonce: string | null): Promise<string> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as Record<"privateKey" | "publicKey", Parameters<typeof crypto.subtle.sign>[1]>;
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "https://accounts.google.com",
    aud: TEST_ENV.GOOGLE_CLIENT_ID,
    sub: "g-1",
    email,
    email_verified: true,
    name: "Ada",
    iat: now,
    exp: now + 600,
  };
  const signed = `${b64url(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }))}.${b64url(JSON.stringify({ ...claims, ...(nonce ? { nonce } : {}) }))}`;
  const idToken = `${signed}.${b64url(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(signed))))}`;
  const jwk = { ...((await crypto.subtle.exportKey("jwk", pair.publicKey)) as object), kid: "k1", alg: "RS256", use: "sig" };
  vi.stubGlobal("fetch", async (input: Request | string | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("github.com/login/oauth/access_token")) return Response.json({ access_token: "gho_test", token_type: "bearer", scope: "user:email" });
    if (url.endsWith("api.github.com/user")) return Response.json({ id: 4242, login: "ada", name: "Ada", email, avatar_url: "https://avatars.example/1" });
    if (url.endsWith("api.github.com/user/emails")) return Response.json([{ email, primary: true, verified: true }]);
    if (url.includes("oauth2.googleapis.com/token")) return Response.json({ access_token: "ya29", token_type: "Bearer", expires_in: 3599, id_token: idToken });
    if (url.includes("googleapis.com/oauth2/v3/certs")) return Response.json({ keys: [jwk] });
    throw new Error(`unexpected fetch ${url}`);
  });
  return idToken;
}

/** Runs a GitHub or Google sign-in against fixture provider answers, up to the callback. */
async function byProvider(browser: Browser, provider: "github" | "google", email: string, callbackURL = `${ORIGIN}/home`) {
  const started = await browser.call("POST", "/api/auth/sign-in/social", { provider, callbackURL });
  expect(started.status, started.text).toBe(200);
  const authorize = new URL(started.json.url);
  await fakeProviders(email, authorize.searchParams.get("nonce"));
  const state = encodeURIComponent(authorize.searchParams.get("state")!);
  const res = await browser.call("GET", `/api/auth/callback/${provider}?code=abc&state=${state}`);
  vi.unstubAllGlobals();
  return res;
}

/** A provider the user linked while signed in. */
async function linkProvider(userId: string, provider: "github" | "google") {
  const now = new Date().toISOString();
  await db
    .prepare('INSERT INTO "account" ("id", "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)')
    .bind("linked", provider === "github" ? "4242" : "g-1", provider, userId, now, now)
    .run();
}

async function byGoogleIdToken(browser: Browser, email: string) {
  const token = await fakeProviders(email, null);
  const res = await browser.call("POST", "/api/auth/sign-in/social", { provider: "google", idToken: { token } });
  vi.unstubAllGlobals();
  return res;
}

async function addPasskey(browser: Browser, authenticator: SoftwareAuthenticator, body: Record<string, unknown> = {}) {
  const options = await browser.call("GET", "/api/auth/passkey/generate-register-options");
  expect(options.status, options.text).toBe(200);
  return browser.call("POST", "/api/auth/passkey/verify-registration", { response: await authenticator.create(options.json, ORIGIN), name: "Key", ...body });
}
async function byPasskey(browser: Browser, authenticator: SoftwareAuthenticator) {
  const options = await browser.call("GET", "/api/auth/passkey/generate-authenticate-options");
  return browser.call("POST", "/api/auth/passkey/verify-authentication", { response: await authenticator.get(options.json, ORIGIN) });
}

/** The database, with its first `count` reads of a session failing. */
function failingSessionReads(count: number): D1Like {
  let left = count;
  return {
    batch: (s: never[]) => db.batch(s),
    exec: () => Promise.reject(new Error("not used")),
    prepare: (text: string) => {
      if (/^select/i.test(text) && /from "session"/i.test(text) && left-- > 0) throw new Error("D1_ERROR: internal error");
      return db.prepare(text);
    },
  } as unknown as D1Like;
}

describe("codes (RFC 6238)", () => {
  test("the RFC's own SHA-1 test values, and base32 both ways", async () => {
    const secret = base32Encode(new TextEncoder().encode("12345678901234567890"));
    expect(secret).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(new TextDecoder().decode(base32Decode(secret))).toBe("12345678901234567890");
    const at = (seconds: number) => totpCode(secret, totpStep(seconds * 1000));
    expect(await Promise.all([59, 1111111109, 1111111111, 1234567890, 2000000000, 20000000000].map(at))).toEqual([
      "287082",
      "081804",
      "050471",
      "005924",
      "279037",
      "353130",
    ]);
  });
});

describe("every sign-in method stops at the second factor (story 14.8)", () => {
  /** Each method's first step, for a user who can use all of them; and the challenge in its answer. */
  const jsonMethods: Record<string, (browser: Browser) => Promise<{ status: number; text: string; json: any; headers: Headers }>> = {
    "emailed code": (b) => byCode(b, ALICE),
    "password (POST /auth/login)": (b) => b.call("POST", "/api/auth/login", { email: ALICE, password: PASSWORD }),
    "password (Better Auth's endpoint)": (b) => b.call("POST", "/api/auth/sign-in/email", { email: ALICE, password: PASSWORD }),
    "sign-in link (POST confirm)": async (b) => b.call("POST", "/api/auth/magic-link/confirm", { token: await magicToken(b, ALICE) }),
    "sign-in link (GET verify, no redirect)": async (b) => b.call("GET", `/api/auth/magic-link/verify?token=${await magicToken(b, ALICE)}`),
  };
  for (const [name, start] of Object.entries(jsonMethods)) {
    test(`${name}: 403 with a challenge and no session, then a code signs in`, async () => {
      const user = await enrolled();
      await setPassword(user); // also ends the enrolling session
      expect(await sessions(user.id)).toBe(0);
      const browser = new Browser();
      const res = await start(browser);
      expect(res.status, res.text).toBe(403);
      expect(res.json).toMatchObject({ code: "TWO_FACTOR_REQUIRED", error: { code: "TWO_FACTOR_REQUIRED" }, twoFactor: { challenge: expect.any(String) } });
      expect(Object.keys(res.json).sort()).toEqual(["code", "error", "message", "twoFactor"]);
      expect(res.headers.get("set-cookie") ?? "").not.toContain("session_token");
      expect(res.headers.get("set-auth-token")).toBeNull();
      expect(await sessions(user.id)).toBe(0);
      expect(await browser.signedIn()).toBe(false);
      const { challenge } = res.json.twoFactor;
      expect((await browser.call("GET", "/api/workspaces", undefined, { headers: { authorization: `Bearer ${challenge}` } })).status).toBe(401);

      const done = await verify(browser, challenge, await freshCode(user));
      expect(done.status, done.text).toBe(200);
      expect(done.json.user).toEqual({ id: user.id, email: ALICE, displayName: "Test User" });
      expect(await browser.signedIn()).toBe(true);
      const bearer = await new Browser().call("GET", "/api/auth/me", undefined, { headers: { authorization: `Bearer ${done.json.token}` } });
      expect(bearer.json.user.id).toBe(user.id);
    });
  }

  for (const provider of ["github", "google"] as const) {
    test(`${provider}: the callback redirects to the app with a challenge in the fragment and no session`, async () => {
      // Not linked before two-factor was on: a first sign-in with it links nothing.
      const user = await enrolled();
      expect((await byProvider(new Browser(), provider, ALICE)).headers.get("location")).toContain("error=link_while_signed_in");
      await linkProvider(user.id, provider);
      await user.browser.call("POST", "/api/auth/logout");
      const browser = new Browser();
      const res = await byProvider(browser, provider, ALICE, `${SPA}/home?tab=1`);
      expect(res.status, res.text).toBe(302);
      const target = new URL(res.headers.get("location")!);
      expect(`${target.origin}${target.pathname}${target.search}`).toBe(`${SPA}/home?tab=1`);
      const challenge = decodeURIComponent(target.hash.replace("#two-factor=", ""));
      expect(await sessions(user.id)).toBe(0);
      expect(await browser.signedIn()).toBe(false);
      expect((await verify(browser, challenge, await freshCode(user), { headers: { origin: SPA } })).status).toBe(200);
      expect(await browser.signedIn()).toBe(true);
    });
  }

  test("a sign-in link opened with a callbackURL redirects with the challenge", async () => {
    const user = await enrolled();
    const browser = new Browser();
    const res = await browser.call("GET", `/api/auth/magic-link/verify?token=${await magicToken(browser, ALICE)}&callbackURL=${encodeURIComponent("/after")}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(new RegExp(`^${ORIGIN}/after#two-factor=[A-Z2-7]{32}$`));
    expect(await sessions(user.id)).toBe(1); // the enrolling one
    expect(await browser.signedIn()).toBe(false);
  });

  test("a passkey signs in on its own: the server requires user verification, so it is two factors", async () => {
    const user = await enrolled();
    const authenticator = new SoftwareAuthenticator();
    expect((await addPasskey(user.browser, authenticator, { twoFactorCode: await freshCode(user) })).status).toBe(200);
    const browser = new Browser();
    const res = await byPasskey(browser, authenticator);
    expect(res.status, res.text).toBe(200);
    expect(await browser.signedIn()).toBe(true);
    // Its session counts as proven: it passes the step-up. The two-factor settings still need a code.
    expect((await browser.call("GET", "/api/auth/passkey/generate-register-options")).status).toBe(200);
    expect((await browser.call("POST", "/api/auth/two-factor/disable", { code: await wrongCode(user) })).status).toBe(400);
  });

  test("a stolen session cannot add a passkey (a way in without the second step): it needs a code, and the owner is told", async () => {
    const user = await enrolled();
    const passkeys = async () => Number((await db.prepare('SELECT COUNT(*) AS n FROM "passkey"').first<{ n: number }>())!.n);
    const add = (body: Record<string, unknown>) => addPasskey(user.browser, new SoftwareAuthenticator(), body);
    for (const body of [{}, { createSession: true }, { twoFactorCode: await wrongCode(user) }, { createSession: true, twoFactorCode: await freshCode(user) }]) {
      expect((await add(body)).status, JSON.stringify(body)).toBeGreaterThanOrEqual(400);
      expect(await passkeys(), JSON.stringify(body)).toBe(0);
    }
    expect((await add({})).json.error.code).toBe("TWO_FACTOR_CODE_REQUIRED");
    expect(await sessions(user.id)).toBe(1);
    expect(await mails(ALICE, "passkey-added")).toHaveLength(0);
    expect((await add({ twoFactorCode: await freshCode(user) })).status).toBe(200);
    expect(await passkeys()).toBe(1);
    expect(await mails(ALICE, "passkey-added")).toHaveLength(1);
  });

  // Better Auth trims cookie names, so a space before the "=" is still a session: the guard has to see the same one.
  test("a session cookie written in any form Better Auth reads meets the passkey guard", async () => {
    const user = await enrolled();
    const authenticator = new SoftwareAuthenticator();
    const token = user.browser.jar.get("better-auth.session_token")!;
    const forms = (name: string) => [`${name} =${token}`, `${name}\t=${token}`, `x=1;  ${name} = ${token}`];
    const options = await user.browser.call("GET", "/api/auth/passkey/generate-register-options");
    const challenge = [...user.browser.jar].filter(([k]) => k !== "better-auth.session_token").map(([k, v]) => `${k}=${v}`);
    const response = await authenticator.create(options.json, ORIGIN);
    for (const cookie of [...forms("better-auth.session_token"), ...forms("__Secure-better-auth.session_token")]) {
      const headers = { cookie: [cookie, ...challenge].join("; ") };
      const res = await new Browser().call("POST", "/api/auth/passkey/verify-registration", { response }, { headers });
      expect([res.status, res.json.error?.code], cookie).toEqual([403, "TWO_FACTOR_CODE_REQUIRED"]);
    }
    await db
      .prepare('UPDATE "session" SET "createdAt" = ?')
      .bind(new Date(Date.now() - 3_600_000).toISOString())
      .run();
    for (const cookie of forms("better-auth.session_token")) {
      const res = await new Browser().call("GET", "/api/auth/passkey/generate-register-options", undefined, { headers: { cookie } });
      expect([res.status, res.json.error?.code], cookie).toEqual([403, "SIGN_IN_AGAIN"]);
    }
    expect((await db.prepare('SELECT COUNT(*) AS n FROM "passkey"').first<{ n: number }>())!.n).toBe(0);
  });

  test("a failed session read in the passkey guard refuses, whichever read of the request it is", async () => {
    const user = await enrolled();
    const authenticator = new SoftwareAuthenticator();
    const options = await user.browser.call("GET", "/api/auth/passkey/generate-register-options");
    const response = await authenticator.create(options.json, ORIGIN);
    const codes = new Set<string>();
    for (let failing = 1; failing <= 8; failing++) {
      const res = await user.browser.call(
        "POST",
        "/api/auth/passkey/verify-registration",
        { response },
        { env: { ...TEST_ENV, DB: failingSessionReads(failing) } },
      );
      expect(res.status, `${failing}: ${res.text}`).toBeGreaterThanOrEqual(400);
      codes.add(res.json.error?.code);
      expect((await db.prepare('SELECT COUNT(*) AS n FROM "passkey"').first<{ n: number }>())!.n, String(failing)).toBe(0);
    }
    expect(codes).toContain("SESSION_UNAVAILABLE");
  });

  test("Google's ID-token sign-in stops too", async () => {
    const user = await enrolled();
    await linkProvider(user.id, "google");
    const browser = new Browser();
    const res = await byGoogleIdToken(browser, ALICE);
    expect([res.status, res.json.code], res.text).toEqual([403, "TWO_FACTOR_REQUIRED"]);
    expect(await sessions(user.id)).toBe(1);
    expect(await browser.signedIn()).toBe(false);
  });

  test("a redirect never takes the challenge to another site", async () => {
    await enrolled();
    for (const target of ["https://evil.example/x", "//evil.example/x", "/\\evil.example/x"]) {
      const browser = new Browser();
      const token = await magicToken(browser, ALICE);
      const res = await browser.call("GET", `/api/auth/magic-link/verify?token=${token}&callbackURL=${encodeURIComponent(target)}`);
      expect(res.headers.get("location") ?? "", target).not.toMatch(/evil\.example.*two-factor=/);
      expect(await browser.signedIn(), target).toBe(false);
    }
  });

  test("a session made any other way is refused: by the instance without a route around it, and by the database itself", async () => {
    const user = await enrolled();
    const auth = createBetterAuth(TEST_ENV, ORIGIN);
    const ctx = await (auth as unknown as { $context: Promise<any> }).$context;
    await expect(ctx.internalAdapter.createSession(user.id)).rejects.toMatchObject({ body: { code: "TWO_FACTOR_REQUIRED" } });
    const insert = (secondFactorAt: string | null) =>
      db
        .prepare('INSERT INTO "session" ("id","expiresAt","token","createdAt","updatedAt","userId","secondFactorAt") VALUES (?,?,?,?,?,?,?)')
        .bind(crypto.randomUUID(), "2999-01-01", crypto.randomUUID(), "2026-01-01", "2026-01-01", user.id, secondFactorAt)
        .run();
    await expect(insert(null)).rejects.toThrow(/TWO_FACTOR_REQUIRED/);
    expect(await sessions(user.id)).toBe(1);
    await insert("2026-01-01"); // the same insert works when it says the second factor was passed
    expect(await sessions(user.id)).toBe(2);
  });

  test("a database error while asking is never read as 'off'", async () => {
    const user = await enrolled();
    const broken = {
      batch: (s: never[]) => db.batch(s),
      exec: () => Promise.reject(new Error("not used")),
      prepare: (text: string) => {
        if (/FROM "two_factor"/.test(text)) throw new Error("D1_ERROR: internal error");
        return db.prepare(text);
      },
    } as unknown as D1Like;
    await expect(twoFactorOn(broken, user.id)).rejects.toThrow(/internal error/);
    await setPassword(user);
    const browser = new Browser();
    const res = await browser.call("POST", "/api/auth/sign-in/email", { email: ALICE, password: PASSWORD }, { env: { ...TEST_ENV, DB: broken } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await sessions(user.id)).toBe(0); // the trigger alone would also hold this
  });

  test("the client cannot say a session passed it, and answers about a session do not show the column", async () => {
    const { browser, id } = await signUp();
    const res = await browser.call("POST", "/api/auth/update-session", { secondFactorAt: new Date().toISOString() });
    expect(res.status).toBe(400);
    expect((await db.prepare('SELECT "secondFactorAt" AS "at" FROM "session" WHERE "userId" = ?').bind(id).first<{ at: null }>())!.at).toBeNull();
    const user = await enrolled("bob@example.test");
    for (const path of ["/api/auth/get-session", "/api/auth/list-sessions", "/api/auth/sessions", "/api/auth/me"]) {
      const answer = await user.browser.call("GET", path);
      expect(answer.status, path).toBe(200);
      expect(answer.text, path).not.toMatch(/secondFactor|two_factor|twoFactor/);
    }
  });

  test("the server-only completion has no HTTP route, and Better Auth's own two-factor endpoints are not there", async () => {
    const user = await enrolled();
    const browser = new Browser();
    await challengeFor(user, browser);
    for (const path of [
      "complete-second-factor",
      "completeSecondFactor",
      "core-auth-two-factor",
      "two-factor/verify-totp",
      "two-factor/verify-backup-code",
      "two-factor/get-totp-uri",
    ]) {
      expect((await browser.call("POST", `/api/auth/${path}`, { code: "123456", password: PASSWORD })).status, path).toBe(404);
    }
    expect(await sessions(user.id)).toBe(1);
  });
});

describe("the second step", () => {
  test("a code works once, at sign-in, when enabling and in the settings alike", async () => {
    const user = await enrolled();
    // The code that enabled it is used up already.
    const enabling = await totpCode(user.secret, Number((await row(user.id))!.lastUsedStep));
    expect((await verify(new Browser(), await challengeFor(user), enabling)).status).toBe(400);
    const code = await freshCode(user);
    expect((await verify(new Browser(), await challengeFor(user), code)).status).toBe(200);
    const again = await verify(new Browser(), await challengeFor(user), code);
    expect([again.status, again.json.error.code]).toEqual([400, "INVALID_CODE"]);
    expect((await user.browser.call("POST", "/api/auth/two-factor/disable", { code })).status).toBe(400);
    expect(await row(user.id)).not.toBeNull();
  });

  test("two requests at once with one app code, or one recovery code: exactly one gets in", async () => {
    const user = await enrolled();
    for (const code of [await freshCode(user), user.recoveryCodes[0]!]) {
      const before = await sessions(user.id);
      const challenges = [await challengeFor(user), await challengeFor(user), await challengeFor(user), await challengeFor(user)];
      const results = await Promise.all(challenges.map((challenge) => verify(new Browser(), challenge, code)));
      expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400, 400]);
      expect(await sessions(user.id)).toBe(before + 1);
    }
  });

  test("a challenge signs in once, expires, and is worth nothing for another user's code", async () => {
    const user = await enrolled();
    const bob = await enrolled("bob@example.test");
    const challenge = await challengeFor(user);
    expect((await verify(new Browser(), challenge, bob.recoveryCodes[0]!)).status).toBe(400);
    expect((await verify(new Browser(), challenge, await freshCode(bob))).status).toBe(400);
    expect((await verify(new Browser(), challenge, user.recoveryCodes[0]!)).status).toBe(200);
    const second = await verify(new Browser(), challenge, user.recoveryCodes[1]!);
    expect([second.status, second.json.error.code]).toEqual([401, "CHALLENGE_EXPIRED"]);
    const old = await challengeFor(user);
    await db
      .prepare(`UPDATE "verification" SET "expiresAt" = ? WHERE "identifier" LIKE 'two-factor:%'`)
      .bind(new Date(Date.now() - 1000).toISOString())
      .run();
    expect((await verify(new Browser(), old, user.recoveryCodes[1]!)).status).toBe(401);
    expect((await row(user.id))!.recoveryCodes.split(" ")).toHaveLength(9);
  });

  test("guesses are limited per account across challenges and routes, right codes included, and per address", async () => {
    const user = await enrolled(); // enabling took one try
    const wrong = await wrongCode(user);
    for (let i = 0; i < 5; i++) expect((await verify(new Browser(), await challengeFor(user), wrong)).status).toBe(400);
    for (let i = 0; i < 4; i++) expect((await user.browser.call("POST", "/api/auth/two-factor/disable", { code: wrong })).status).toBe(400);
    const res = await verify(new Browser(), await challengeFor(user), await freshCode(user));
    expect([res.status, res.json.error.code]).toEqual([429, "RATE_LIMITED"]);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await user.browser.call("POST", "/api/auth/two-factor/recovery-codes", { code: user.recoveryCodes[0] })).status).toBe(429);
    const bob = await enrolled("bob@example.test");
    expect((await verify(new Browser(), await challengeFor(bob), await freshCode(bob))).status).toBe(200);
    for (const path of ["verify", "setup", "enable", "disable", "recovery-codes"]) {
      const rules = manifest.rateLimits.filter((r) => r.path === `/auth/two-factor/${path}`);
      expect(
        rules.map((r) => [r.key, r.failClosed]),
        path,
      ).toEqual(
        path === "verify"
          ? [["ip", true]]
          : [
              ["ip", true],
              ["user", true],
            ],
      );
    }
  });

  test("parallel guesses cannot pass the limit", async () => {
    const user = await enrolled();
    const [challenge, wrong] = [await challengeFor(user), await wrongCode(user)];
    const results = await Promise.all(Array.from({ length: 20 }, () => verify(new Browser(), challenge, wrong)));
    expect(results.filter((r) => r.status === 400)).toHaveLength(9);
    expect(results.filter((r) => r.status === 429)).toHaveLength(11);
  });

  test("the day's limit holds after the short window has passed, and codes tried when adding a passkey count", async () => {
    // The day's window ends at midnight UTC, so the test runs at noon: a retry-after of today's last minutes would be short.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date().setUTCHours(12, 0, 0, 0) });
    onTestFinished(() => void vi.useRealTimers());
    const user = await enrolled(); // one try
    const wrong = await wrongCode(user);
    const forgetShortWindow = () => db.prepare("DELETE FROM px_rate_limits WHERE key NOT LIKE '%auth-two-factor-account-day%'").run();
    const options = await user.browser.call("GET", "/api/auth/passkey/generate-register-options");
    const response = await new SoftwareAuthenticator().create(options.json, ORIGIN);
    for (let i = 0; i < 29; i++) {
      if (i % 8 === 7) await forgetShortWindow();
      const res =
        i < 4
          ? await user.browser.call("POST", "/api/auth/passkey/verify-registration", { response, twoFactorCode: wrong })
          : await user.browser.call("POST", "/api/auth/two-factor/disable", { code: wrong });
      expect(res.status, `${i}: ${res.text}`).toBe(400);
    }
    await forgetShortWindow();
    const res = await user.browser.call("POST", "/api/auth/two-factor/disable", { code: await freshCode(user) });
    expect([res.status, res.json.error.code]).toEqual([429, "RATE_LIMITED"]);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(600);
  });

  test("the owner is told about a used recovery code even when the sign-in then fails", async () => {
    const user = await enrolled();
    const challenge = await challengeFor(user);
    const codes = user.recoveryCodes.slice(0, 3);
    const results = await Promise.all(codes.map((code) => verify(new Browser(), challenge, code)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 401, 401]);
    const left = (await row(user.id))!.recoveryCodes.split(" ").length;
    expect(await mails(ALICE, "recovery-code-used")).toHaveLength(10 - left);
  });

  test("when tries cannot be counted nothing is checked", async () => {
    const user = await enrolled();
    const challenge = await challengeFor(user);
    await db.prepare("DROP TABLE px_rate_limits").run();
    const res = await verify(new Browser(), challenge, await freshCode(user));
    expect([res.status, res.json.error.code]).toEqual([503, "RATE_LIMIT_UNAVAILABLE"]);
    expect(await sessions(user.id)).toBe(1);
  });

  test("another site cannot complete a sign-in", async () => {
    const user = await enrolled();
    const challenge = await challengeFor(user);
    const code = await freshCode(user);
    expect((await verify(new Browser(), challenge, code, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await verify(new Browser(), challenge, code, { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await verify(new Browser(), challenge, code)).status).toBe(200);
  });

  test("'do not remember me' survives the second step", async () => {
    const user = await enrolled();
    await setPassword(user);
    for (const rememberMe of [false, true]) {
      const browser = new Browser();
      const first = await browser.call("POST", "/api/auth/sign-in/email", { email: ALICE, password: PASSWORD, rememberMe });
      const done = await verify(browser, first.json.twoFactor.challenge, await freshCode(user));
      const cookie = done.headers.getSetCookie().find((c) => c.startsWith("better-auth.session_token="))!;
      expect(/max-age=/i.test(cookie)).toBe(rememberMe);
      // Its own Set-Cookie line, or the browser never stores it and the first refresh makes the cookie a lasting one.
      expect(browser.jar.has("better-auth.dont_remember")).toBe(!rememberMe);
    }
  });
});

describe("turning it on and off", () => {
  test("set-up alone changes nothing; only a correct code turns it on; then every other session ends", async () => {
    const { browser, id } = await signUp();
    const other = (await signUp()).browser;
    const setup = await browser.call("POST", "/api/auth/two-factor/setup");
    expect(setup.headers.get("cache-control")).toBe("no-store");
    expect(setup.json.otpauthUrl).toBe(
      `otpauth://totp/app.example.test:alice%40example.test?secret=${setup.json.secret}&issuer=app.example.test&algorithm=SHA1&digits=6&period=30`,
    );
    expect((await browser.call("GET", "/api/auth/two-factor")).json).toEqual({ enabled: false, enabledAt: null, recoveryCodesLeft: 0 });
    const bad = await browser.call("POST", "/api/auth/two-factor/enable", { code: await wrongCode(setup.json) });
    expect([bad.status, bad.json.error.code]).toEqual([400, "INVALID_CODE"]);
    expect((await byCode(new Browser(), ALICE)).status).toBe(200);
    expect(await other.signedIn()).toBe(true);

    const on = await browser.call("POST", "/api/auth/two-factor/enable", { code: await totpCode(setup.json.secret, totpStep(Date.now())) });
    expect(on.status, on.text).toBe(200);
    expect(on.json.recoveryCodes).toHaveLength(10);
    expect([await browser.signedIn(), await other.signedIn(), await sessions(id)]).toEqual([true, false, 1]);
    expect((await browser.call("GET", "/api/auth/two-factor")).json).toMatchObject({ enabled: true, recoveryCodesLeft: 10 });
    expect(await mails(ALICE, "two-factor-on")).toHaveLength(1);
    for (const path of ["setup", "enable"]) {
      const res = await browser.call("POST", `/api/auth/two-factor/${path}`, { code: "123456" });
      expect([res.status, res.json.error.code], path).toEqual([409, "TWO_FACTOR_ON"]);
    }
    expect((await row(id))!.enabledAt).not.toBeNull();
  });

  test("two enable requests at once: one set of recovery codes, and it is the one that works", async () => {
    const { browser, id } = await signUp();
    const { secret } = (await browser.call("POST", "/api/auth/two-factor/setup")).json;
    const code = await totpCode(secret, totpStep(Date.now()));
    const results = await Promise.all([1, 2, 3].map(() => browser.call("POST", "/api/auth/two-factor/enable", { code })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const user = { browser, id, email: ALICE, secret, recoveryCodes: results.find((r) => r.status === 200)!.json.recoveryCodes };
    expect((await verify(new Browser(), await challengeFor(user), user.recoveryCodes[0]!)).status).toBe(200);
  });

  test("two devices enable at once: the one that did it stays signed in", async () => {
    for (let round = 0; round < 3; round++) {
      const email = `both${round}@example.test`;
      const [one, two] = [await signUp(email), await signUp(email)];
      const { secret } = (await one.browser.call("POST", "/api/auth/two-factor/setup")).json;
      const code = await totpCode(secret, totpStep(Date.now()));
      const results = await Promise.all([one, two].map(({ browser }) => browser.call("POST", "/api/auth/two-factor/enable", { code })));
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      const winner = results[0]!.status === 200 ? one : two;
      expect(await winner.browser.signedIn()).toBe(true);
      expect(await sessions(one.id)).toBe(1);
    }
  });

  test("an old stolen session can neither set it up nor turn it on", async () => {
    const { browser, id } = await signUp();
    const { secret } = (await browser.call("POST", "/api/auth/two-factor/setup")).json;
    await db
      .prepare('UPDATE "session" SET "createdAt" = ?')
      .bind(new Date(Date.now() - (STEP_UP_SECONDS + 60) * 1000).toISOString())
      .run();
    const before = (await row(id))!.secret;
    for (const [path, body] of [
      ["setup", {}],
      ["enable", { code: await totpCode(secret, totpStep(Date.now())) }],
    ] as const) {
      const res = await browser.call("POST", `/api/auth/two-factor/${path}`, body);
      expect([res.status, res.json.error.code], path).toEqual([403, "SIGN_IN_AGAIN"]);
    }
    expect(await row(id)).toMatchObject({ secret: before, enabledAt: null });
  });

  test("an account whose email is not proven cannot turn it on", async () => {
    const browser = new Browser();
    expect((await browser.call("POST", "/api/auth/signup", { email: ALICE, password: PASSWORD })).status).toBe(201);
    const res = await browser.call("POST", "/api/auth/two-factor/setup");
    expect([res.status, res.json.error.code]).toEqual([403, "EMAIL_NOT_VERIFIED"]);
  });

  test("the secret is encrypted and bound to its user, recovery codes are hashed, and neither is shown again or logged", async () => {
    const logs: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, level).mockImplementation((...args) => void logs.push(JSON.stringify(args)));
    const user = await enrolled();
    const { challenge, browser } = { challenge: await challengeFor(user), browser: new Browser() };
    const code = await freshCode(user);
    await verify(browser, challenge, await wrongCode(user));
    const done = await verify(browser, challenge, code);
    expect(done.status).toBe(200);
    const stored = (await row(user.id))!;
    const plain = user.recoveryCodes.map((c) => c.replaceAll("-", ""));
    const later = await Promise.all(
      ["/api/auth/two-factor", "/api/auth/me", "/api/auth/get-session", "/api/auth/sessions"].map((p) => user.browser.call("GET", p)),
    );
    const dump = JSON.stringify([
      stored,
      (await db.prepare('SELECT * FROM "verification"').all()).results,
      (await db.prepare("SELECT * FROM px_rate_limits").all()).results,
    ]);
    for (const secret of [user.secret, ...user.recoveryCodes, ...plain, challenge]) {
      expect(dump).not.toContain(secret);
      expect(logs.join("\n")).not.toContain(secret);
      expect(done.text + later.map((r) => r.text).join("")).not.toContain(secret);
    }
    expect(stored.recoveryCodes).toMatch(/^([0-9a-f]{64} ){9}[0-9a-f]{64}$/);
    const open = (associatedData: string) =>
      unsealJson(stored.secret, { keyMaterial: TEST_ENV.BETTER_AUTH_SECRET, keyName: "k", domain: "core-auth-two-factor-v1", associatedData });
    expect(await open(user.id)).toBe(user.secret);
    await expect(open("someone-else")).rejects.toThrow();
  });

  test("a stolen session alone cannot turn it off or make new recovery codes, however fresh; an old one cannot with a code", async () => {
    const user = await enrolled();
    for (const path of ["disable", "recovery-codes"]) {
      const url = `/api/auth/two-factor/${path}`;
      expect((await user.browser.call("POST", url)).status, path).toBe(400);
      expect((await user.browser.call("POST", url, { code: await wrongCode(user) })).status, path).toBe(400);
    }
    await db
      .prepare('UPDATE "session" SET "createdAt" = ? WHERE "userId" = ?')
      .bind(new Date(Date.now() - (STEP_UP_SECONDS + 60) * 1000).toISOString(), user.id)
      .run();
    for (const path of ["disable", "recovery-codes"]) {
      const res = await user.browser.call("POST", `/api/auth/two-factor/${path}`, { code: await freshCode(user) });
      expect([res.status, res.json.error.code], path).toEqual([403, "SIGN_IN_AGAIN"]);
    }
    expect((await row(user.id))!.recoveryCodes.split(" ")).toHaveLength(10);
  });

  test("with a code: new recovery codes replace the old ones, and turning it off removes everything", async () => {
    const user = await enrolled();
    const renewed = await user.browser.call("POST", "/api/auth/two-factor/recovery-codes", { code: await freshCode(user) });
    expect(renewed.status, renewed.text).toBe(200);
    expect((await verify(new Browser(), await challengeFor(user), user.recoveryCodes[0]!)).status).toBe(400);
    expect((await verify(new Browser(), await challengeFor(user), renewed.json.recoveryCodes[0].toLowerCase())).status).toBe(200);
    expect(await mails(ALICE, "recovery-code-used")).toHaveLength(1);
    expect((await user.browser.call("POST", "/api/auth/two-factor/disable", { code: renewed.json.recoveryCodes[1] })).json).toEqual({ ok: true });
    expect(await row(user.id)).toBeNull();
    expect(await mails(ALICE, "two-factor-off")).toHaveLength(1);
    expect((await byCode(new Browser(), ALICE)).status).toBe(200);
    expect((await user.browser.call("POST", "/api/auth/two-factor/disable", { code: "123456" })).json.error.code).toBe("TWO_FACTOR_OFF");
  });

  test("passkey, email and deletion need the second factor to be recent, whatever the sign-in time says", async () => {
    const user = await enrolled();
    const act = () =>
      Promise.all([
        user.browser.call("GET", "/api/auth/passkey/generate-register-options"),
        user.browser.call("POST", "/api/auth/email-change/request", { newEmail: "new@example.test" }),
        user.browser.call("POST", "/api/auth/account/delete"),
      ]);
    for (const at of [null, new Date(Date.now() - (STEP_UP_SECONDS + 60) * 1000).toISOString()]) {
      await db.prepare('UPDATE "session" SET "secondFactorAt" = ? WHERE "userId" = ?').bind(at, user.id).run();
      expect((await act()).map((r) => [r.status, r.json.error.code])).toEqual(Array(3).fill([403, "SIGN_IN_AGAIN"]));
    }
  });
});

describe("the email change and the deletion need a code in the request (story 14.19)", () => {
  const newEmail = "new@example.test";
  const confirm = (browser: Browser, body: Record<string, unknown>) => browser.call("POST", "/api/auth/email-change/confirm", { newEmail, ...body });
  const remove = (browser: Browser, body?: Record<string, unknown>) => browser.call("POST", "/api/auth/account/delete", body);

  test("a fresh stolen session cannot change the email: the emailed code is not enough, and a refusal does not use it up", async () => {
    const user = await enrolled();
    const code = await emailChangeCode(user.browser, newEmail);
    for (const twoFactorCode of [undefined, "", null, 123456, ["123456"], "1".repeat(41)]) {
      const res = await confirm(user.browser, { code, ...(twoFactorCode === undefined ? {} : { twoFactorCode }) });
      const expected = twoFactorCode === "" ? [400, "INVALID_TWO_FACTOR_CODE"] : [403, "TWO_FACTOR_CODE_REQUIRED"];
      expect([res.status, res.json.error.code], JSON.stringify(twoFactorCode)).toEqual(expected);
    }
    // More wrong tries than the emailed code allows.
    for (let i = 0; i < 4; i++) {
      const res = await confirm(user.browser, { code, twoFactorCode: await wrongCode(user) });
      expect([res.status, res.json.error.code]).toEqual([400, "INVALID_TWO_FACTOR_CODE"]);
    }
    expect(await emailOf(user.id)).toBe(ALICE);
    const res = await confirm(user.browser, { code, twoFactorCode: await freshCode(user) });
    expect([res.status, res.json.email], res.text).toEqual([200, newEmail]);
    expect(await emailOf(user.id)).toBe(newEmail);
  });

  test("a wrong emailed code answers apart from a wrong two-factor code, and the two-factor code is spent", async () => {
    const user = await enrolled();
    const code = await emailChangeCode(user.browser, newEmail);
    const wrong = code === "000000" ? "111111" : "000000";
    const answers = [];
    for (const [emailed, twoFactorCode] of [
      [wrong, user.recoveryCodes[0]],
      [code, user.recoveryCodes[0]],
      [code, user.recoveryCodes[1]],
    ]) {
      const res = await confirm(user.browser, { code: emailed, twoFactorCode });
      answers.push(res.json.error?.code ?? res.status);
    }
    expect(answers).toEqual(["INVALID_CODE", "INVALID_TWO_FACTOR_CODE", 200]);
  });

  test("a fresh stolen session cannot delete the account, by cookie or as a bearer token; a code can, once", async () => {
    const user = await enrolled();
    const used = await freshCode(user);
    expect((await user.browser.call("POST", "/api/auth/two-factor/recovery-codes", { code: used })).status).toBe(200);
    for (const body of [undefined, {}, { code: await wrongCode(user) }, { twoFactorCode: 1 }]) {
      const res = await remove(user.browser, body);
      expect([res.status, res.json.error.code], JSON.stringify(body)).toEqual([403, "TWO_FACTOR_CODE_REQUIRED"]);
    }
    for (const twoFactorCode of [await wrongCode(user), used]) expect((await remove(user.browser, { twoFactorCode })).status).toBe(400);
    const signed = decodeURIComponent(user.browser.jar.get("better-auth.session_token")!);
    const bearer = await new Browser().call("POST", "/api/auth/account/delete", {}, { headers: { authorization: `Bearer ${signed}` } });
    expect([bearer.status, bearer.json.error.code]).toEqual([403, "TWO_FACTOR_CODE_REQUIRED"]);
    expect(await emailOf(user.id)).toBe(ALICE);
    expect((await remove(user.browser, { twoFactorCode: await freshCode(user) })).status).toBe(200);
    expect(await emailOf(user.id)).toBeUndefined();
  });

  test("a user who lost the phone does both with recovery codes, and the old address is told about them", async () => {
    const user = await enrolled();
    const browser = new Browser();
    expect((await verify(browser, await challengeFor(user, browser), user.recoveryCodes[0]!)).status).toBe(200);
    const code = await emailChangeCode(browser, newEmail);
    expect((await confirm(browser, { code, twoFactorCode: user.recoveryCodes[0] })).status).toBe(400);
    expect((await confirm(browser, { code, twoFactorCode: user.recoveryCodes[1]!.toLowerCase() })).status).toBe(200);
    expect(await mails(ALICE, "recovery-code-used")).toHaveLength(2);
    expect((await row(user.id))!.recoveryCodes.split(" ")).toHaveLength(8);
    expect((await remove(browser, { twoFactorCode: user.recoveryCodes[2] })).status).toBe(200);
    expect(await emailOf(user.id)).toBeUndefined();
  });

  test("tries here count against the account's limit, and when they cannot be counted nothing changes", async () => {
    const user = await enrolled();
    const code = await emailChangeCode(user.browser, newEmail);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const noCounter = {
      ...failingSessionReads(0),
      prepare: (text: string) => {
        if (/px_rate_limits/.test(text)) throw new Error("D1_ERROR: internal error");
        return db.prepare(text);
      },
    } as unknown as D1Like;
    const twoFactorCode = await freshCode(user);
    const failing = { env: { ...TEST_ENV, DB: noCounter } };
    const uncounted = await user.browser.call("POST", "/api/auth/account/delete", { twoFactorCode }, failing);
    expect([uncounted.status, uncounted.json.error.code]).toEqual([503, "RATE_LIMIT_UNAVAILABLE"]);
    // Turning it on was the first try of ten.
    for (let i = 0; i < 9; i++) expect((await remove(user.browser, { twoFactorCode: await wrongCode(user) })).status, String(i)).toBe(400);
    for (const res of [await remove(user.browser, { twoFactorCode }), await confirm(user.browser, { code, twoFactorCode })]) {
      expect([res.status, res.json.error.code]).toEqual([429, "RATE_LIMITED"]);
    }
    expect(await emailOf(user.id)).toBe(ALICE);
  });

  test("a refused deletion (last owner of a workspace) does not use up the code", async () => {
    const user = await enrolled();
    expect((await user.browser.call("POST", "/api/workspaces", { name: "Acme" })).status).toBe(201);
    const res = await remove(user.browser, { twoFactorCode: user.recoveryCodes[0] });
    expect([res.status, res.json.error.code]).toEqual([409, "LAST_OWNER"]);
    expect((await row(user.id))!.recoveryCodes.split(" ")).toHaveLength(10);
  });
});

describe("ending the user's access ends their waiting sign-ins (story 14.19)", () => {
  test("revoke-others", async () => {
    const [user, other] = [await enrolled(), await enrolled("bob@example.test")];
    const [challenge, bobs] = [await challengeFor(user), await challengeFor(other)];
    expect((await user.browser.call("POST", "/api/auth/sessions/revoke-others")).status).toBe(200);
    const late = await verify(new Browser(), challenge, await freshCode(user));
    expect([late.status, late.json.error.code]).toEqual([401, "CHALLENGE_EXPIRED"]);
    expect((await verify(new Browser(), bobs, await freshCode(other))).status).toBe(200);
  });

  test("an email change", async () => {
    const user = await enrolled();
    const challenge = await challengeFor(user);
    const code = await emailChangeCode(user.browser, "new@example.test");
    const body = { newEmail: "new@example.test", code, twoFactorCode: await freshCode(user) };
    expect((await user.browser.call("POST", "/api/auth/email-change/confirm", body)).status).toBe(200);
    const late = await verify(new Browser(), challenge, await freshCode(user));
    expect([late.status, late.json.error.code]).toEqual([401, "CHALLENGE_EXPIRED"]);
  });
});

test("second-factor state is the session's own user's: asked for another user id it is refused", async () => {
  const [alice, bob] = [await enrolled(), await enrolled("bob@example.test")];
  const asked = new Hono<{ Bindings: AuthEnv }>();
  asked.use("*", sessionMiddleware);
  asked.get("/state/:id", async (c) => {
    const state = secondFactorOf(c, c.req.param("id"));
    return c.json(state ? { enabled: await state.enabled(), recent: await state.provenRecently() } : { none: true });
  });
  const cookie = `better-auth.session_token=${alice.browser.jar.get("better-auth.session_token")}`;
  const stateOf = async (id: string) => (await asked.fetch(new Request(`${ORIGIN}/state/${id}`, { headers: { cookie } }), TEST_ENV)).json();
  expect(await stateOf(alice.id)).toEqual({ enabled: true, recent: true });
  expect(await stateOf(bob.id)).toEqual({ none: true });

  // Nor does one user's session prove another's second factor, in the read the step-up rests on.
  const session = (await db.prepare('SELECT "id" FROM "session" WHERE "userId" = ?').bind(bob.id).first<{ id: string }>())!.id;
  expect(typeof (await secondFactorTime(db, bob.id, session))).toBe("number");
  expect(await secondFactorTime(db, alice.id, session)).toBeNull();
  const subject = { userId: alice.id, sessionId: session, emailVerified: true, signedInAt: new Date() };
  const refusal = await secondFactorRecent(subject, "this", { env: TEST_ENV } as never);
  expect(refusal?.code).toBe("SIGN_IN_AGAIN");
});

describe("it stays with the account", () => {
  test("a password reset does not remove it", async () => {
    const user = await enrolled();
    await setPassword(user);
    expect((await row(user.id))!.enabledAt).not.toBeNull();
    const res = await new Browser().call("POST", "/api/auth/login", { email: ALICE, password: PASSWORD });
    expect(res.json.code).toBe("TWO_FACTOR_REQUIRED");
  });

  test("a password reset ends a sign-in that waits for its second step", async () => {
    const user = await enrolled();
    const challenge = await challengeFor(user);
    await setPassword(user);
    expect((await verify(new Browser(), challenge, await freshCode(user))).status).toBe(401);
  });

  test("a password reset ends a session made between its own clean-up and the end of the waiting sign-ins", async () => {
    const user = await enrolled();
    await db.exec(
      `CREATE TRIGGER late_session AFTER UPDATE OF "emailVerified" ON "user" BEGIN INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId", "secondFactorAt") VALUES ('late', '2099-01-01', 'late', '2026-01-01', '2026-01-01', NEW."id", '2026-01-01'); END`,
    );
    await setPassword(user); // the trigger goes with its table before the next test
    expect(await sessions(user.id)).toBe(0);
  });

  test("a password change is not started when the session cannot be read, and says so when the other sessions stay", async () => {
    const user = await enrolled();
    await setPassword(user);
    const browser = new Browser();
    await verify(browser, await challengeFor(user, browser), await freshCode(user));
    const change = (currentPassword: string, newPassword: string, DB: D1Like) =>
      browser.call("POST", "/api/auth/change-password", { currentPassword, newPassword, revokeOtherSessions: true }, { env: { ...TEST_ENV, DB } });
    for (let failing = 1; failing <= 3; failing++) {
      const res = await change(PASSWORD, PASSWORD, failingSessionReads(failing));
      expect([200, 401, 503], `${failing}: ${res.text}`).toContain(res.status);
      expect(await browser.signedIn(), String(failing)).toBe(true);
    }
    const noBatch = { ...failingSessionReads(0), batch: () => Promise.reject(new Error("D1_ERROR: internal error")) } as unknown as D1Like;
    const res = await change(PASSWORD, "another good password", noBatch);
    expect([res.status, res.json.otherSessionsRevoked], res.text).toEqual([200, false]);
  });

  test("changing the password and signing out the other sessions works, and keeps this session", async () => {
    const user = await enrolled();
    await setPassword(user);
    const [one, two] = [new Browser(), new Browser()];
    for (const b of [one, two]) expect((await verify(b, await challengeFor(user, b), await freshCode(user))).status).toBe(200);
    const change = (currentPassword: string) =>
      one.call("POST", "/api/auth/change-password", { currentPassword, newPassword: "another good password", revokeOtherSessions: true });
    expect((await change("not the password")).status).toBe(400);
    expect(await two.signedIn()).toBe(true);
    const res = await change(PASSWORD);
    expect(res.status, res.text).toBe(200);
    expect([await one.signedIn(), await two.signedIn()]).toEqual([true, false]);
    const login = await new Browser().call("POST", "/api/auth/login", { email: ALICE, password: "another good password" });
    expect(login.json.code).toBe("TWO_FACTOR_REQUIRED");
  });

  test("an email change does not remove it", async () => {
    const user = await enrolled();
    const newEmail = "alice2@example.test";
    const code = await emailChangeCode(user.browser, newEmail);
    const twoFactorCode = await freshCode(user);
    expect((await user.browser.call("POST", "/api/auth/email-change/confirm", { newEmail, code, twoFactorCode })).status).toBe(200);
    const browser = new Browser();
    const challenge = await challengeFor({ ...user, email: newEmail }, browser);
    expect((await verify(browser, challenge, await freshCode(user))).status).toBe(200);
  });

  test("deleting the account removes its data and its waiting sign-ins", async () => {
    const user = await enrolled();
    const challenge = await challengeFor(user);
    expect((await user.browser.call("POST", "/api/auth/account/delete", { twoFactorCode: await freshCode(user) })).status).toBe(200);
    expect(await row(user.id)).toBeNull();
    expect((await verify(new Browser(), challenge, user.recoveryCodes[0]!)).status).toBe(401);
  });

  test("replacing BETTER_AUTH_SECRET: app codes stop, recovery codes still sign in", async () => {
    const user = await enrolled();
    const other = { env: { ...TEST_ENV, BETTER_AUTH_SECRET: "another-better-auth-secret-0123456789abcdef" } };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await verify(new Browser(), await challengeFor(user), await freshCode(user), other)).status).toBe(400);
    expect((await verify(new Browser(), await challengeFor(user), user.recoveryCodes[0]!, other)).status).toBe(200);
  });

  test("before the migration everything works as before, and the migration keeps users and sessions", async () => {
    await migrate(auth1, auth2, outbox1, outbox2, outbox3, workspaces1, workspaces2, PX_RATE_LIMITS_DDL);
    const { browser, id } = await signUp();
    await setPassword({ email: ALICE });
    expect((await browser.call("POST", "/api/auth/login", { email: ALICE, password: PASSWORD })).status).toBe(200);
    expect((await addPasskey(browser, new SoftwareAuthenticator())).status).toBe(200);
    expect((await browser.call("POST", "/api/workspaces", { name: "Acme" })).status).toBe(201);
    const { id: ws } = (await browser.call("GET", "/api/workspaces")).json.workspaces[0];
    expect((await browser.call("GET", "/api/things", undefined, { headers: { "x-workspace-id": ws } })).status).toBe(200);
    expect((await browser.call("GET", `/api/workspaces/${ws}/two-factor`)).json).toEqual({ rule: "off" });
    expect((await browser.call("GET", "/api/auth/two-factor")).json).toEqual({ enabled: false, enabledAt: null, recoveryCodesLeft: 0 });
    const setup = await browser.call("POST", "/api/auth/two-factor/setup");
    expect([setup.status, setup.json.error.code]).toEqual([503, "MIGRATION_REQUIRED"]);
    for (const sql of [auth3, auth4, workspaces3]) await applyMigration(db, sql);
    expect(await browser.signedIn()).toBe(true);
    expect(await sessions(id)).toBe(1);
    expect((await browser.call("GET", "/api/things", undefined, { headers: { "x-workspace-id": ws } })).status).toBe(200);
  });
});

describe("a workspace can require it", () => {
  const inWorkspace = (browser: Browser, ws: string) => browser.call("GET", "/api/things", undefined, { headers: { "x-workspace-id": ws } });
  async function workspace(owner: Browser): Promise<string> {
    return (await owner.call("POST", "/api/workspaces", { name: "Acme" })).json.workspace.id;
  }
  async function join(owner: Browser, ws: string, email: string, role: string) {
    const { browser, id } = await signUp(email);
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, ?)").bind(ws, id, role).run();
    expect((await inWorkspace(browser, ws)).status).toBe(200);
    return { browser, id };
  }

  test("a covered member without it is refused everywhere in the workspace, but can read the rule and leave", async () => {
    const owner = await enrolled();
    const ws = await workspace(owner.browser);
    const admin = await join(owner.browser, ws, "admin@example.test", "admin");
    const member = await join(owner.browser, ws, "member@example.test", "member");
    const url = `/api/workspaces/${ws}/two-factor`;
    expect((await owner.browser.call("PUT", url, { rule: "admins" })).json).toEqual({ rule: "admins" });

    const refused = await inWorkspace(admin.browser, ws);
    expect([refused.status, refused.json.code]).toEqual([403, "TWO_FACTOR_SETUP_REQUIRED"]);
    expect((await inWorkspace(member.browser, ws)).status).toBe(200);
    expect((await inWorkspace(owner.browser, ws)).status).toBe(200);
    for (const [method, path, body] of [
      ["PATCH", "", { name: "Mine" }],
      ["GET", "/members"],
      ["GET", "/invites"],
      ["POST", "/invites", {}],
      ["DELETE", `/members/${member.id}`],
      ["PUT", "/two-factor", { rule: "off" }],
    ] as const) {
      const res = await admin.browser.call(method, `/api/workspaces/${ws}${path}`, body);
      expect([res.status, res.json.code], `${method} ${path}`).toEqual([403, "TWO_FACTOR_SETUP_REQUIRED"]);
    }
    expect((await admin.browser.call("GET", url)).json).toEqual({ rule: "admins" });
    expect((await admin.browser.call("GET", `/api/workspaces/${ws}`)).status).toBe(200);

    expect((await owner.browser.call("PUT", url, { rule: "everyone" })).status).toBe(200);
    expect((await inWorkspace(member.browser, ws)).status).toBe(403);
    expect((await member.browser.call("DELETE", `/api/workspaces/${ws}/members/${member.id}`)).status).toBe(200);

    const { secret } = (await admin.browser.call("POST", "/api/auth/two-factor/setup")).json;
    expect((await inWorkspace(admin.browser, ws)).status).toBe(403);
    await admin.browser.call("POST", "/api/auth/two-factor/enable", { code: await totpCode(secret, totpStep(Date.now())) });
    expect((await inWorkspace(admin.browser, ws)).status).toBe(200);
  });

  test("only an owner who has it on, with a recent sign-in, may change the rule", async () => {
    const owner = await signUp();
    const ws = await workspace(owner.browser);
    const url = `/api/workspaces/${ws}/two-factor`;
    expect((await owner.browser.call("PUT", url, { rule: "admins" })).json.error.code).toBe("TWO_FACTOR_SETUP_REQUIRED");
    const { secret } = (await owner.browser.call("POST", "/api/auth/two-factor/setup")).json;
    await owner.browser.call("POST", "/api/auth/two-factor/enable", { code: await totpCode(secret, totpStep(Date.now())) });
    const admin = await enrolled("admin@example.test");
    const stranger = await enrolled("stranger@example.test");
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'admin')").bind(ws, admin.id).run();
    expect((await admin.browser.call("PUT", url, { rule: "admins" })).status).toBe(403);
    for (const method of ["GET", "PUT"]) expect((await stranger.browser.call(method, url, method === "PUT" ? { rule: "off" } : undefined)).status).toBe(404);
    expect((await owner.browser.call("PUT", url, { rule: "nobody" })).status).toBe(400);
    expect((await owner.browser.call("PUT", url, { rule: "admins" })).status).toBe(200);
    const old = new Date(Date.now() - (STEP_UP_SECONDS + 60) * 1000).toISOString();
    await db.prepare('UPDATE "session" SET "secondFactorAt" = ? WHERE "userId" = ?').bind(old, owner.id).run();
    const late = await owner.browser.call("PUT", url, { rule: "off" });
    expect([late.status, late.json.error.code]).toEqual([403, "SIGN_IN_AGAIN"]);
    expect((await owner.browser.call("GET", url)).json).toEqual({ rule: "admins" });
  });
});

test("no session, a forged one and another identity's user are refused on every settings route", async () => {
  const foreign = new Hono<{ Bindings: AuthEnv }>();
  foreign.use("*", async (c, next) => {
    c.set("user" as never, { uid: "someone", email: "someone@example.test" } as never);
    await next();
  });
  foreign.route("/api", createAuthRoutes({ mailer: transactionalEmail }));
  const routes = manifest.httpRoutes.filter((r) => r.path.startsWith("/auth/two-factor") && r.path !== "/auth/two-factor/verify");
  expect(routes).toHaveLength(5);
  for (const { method, path } of routes) {
    const body = method === "POST" ? { code: "123456" } : undefined;
    expect((await new Browser().call(method, `/api${path}`, body)).status, path).toBe(401);
    expect((await new Browser().call(method, `/api${path}`, body, { headers: { authorization: "Bearer forged" } })).status, path).toBe(401);
    const res = await foreign.fetch(new Request(`${ORIGIN}/api${path}`, { method, headers: { origin: ORIGIN } }), TEST_ENV);
    expect(res.status, path).toBe(401);
  }
});
