import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, test } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration, rateLimit } from "@tangebricks/sdk";
import type { D1Like, RateLimitKey } from "@tangebricks/sdk";
import { createMessageRoutes, transactionalEmail } from "@tangebricks/omnichannel-outbound";
import outbox1 from "../../omnichannel-outbound/migrations/0001_omnichannel_outbound.sql?raw";
import outbox2 from "../../omnichannel-outbound/migrations/0002_sender_verification_and_credentials.sql?raw";
import outbox3 from "../../omnichannel-outbound/migrations/0003_outbox.sql?raw";
import authMigrationSql from "../migrations/0001_core_auth.sql?raw";
import passkeyMigrationSql from "../migrations/0002_passkeys.sql?raw";
import {
  PASSKEY_STEP_UP_SECONDS,
  PASSKEY_USER_VERIFICATION,
  VERIFICATION_SWEEP_LIMIT,
  createAuthRoutes,
  passkeyRelyingParty,
  sessionMiddleware,
  sweepExpiredVerifications,
} from "../src/index.ts";
import type { AuthEnv } from "../src/index.ts";
import manifest from "../brick.manifest.json";
import { SoftwareAuthenticator, fromBase64url } from "./support/software-authenticator.ts";
import type { CreationOptionsJSON, RequestOptionsJSON } from "./support/software-authenticator.ts";

// Story 6.18: passkeys (@better-auth/passkey, SimpleWebAuthn) in workerd. The authenticator is software (an ES256 key in
// test code); every check on the server side is the real one: challenge, origin, rpID, signature, user verification.

const db = env.DB as unknown as D1Like;
const ORIGIN = "https://app.example.test";
const ACCESS_KEY = "passkeys-access-key-0123456789";

type TestEnv = AuthEnv & { POC_ACCESS_KEY?: string; PX_RATE_LIMITS?: string };
const TEST_ENV: TestEnv = {
  DB: db,
  BETTER_AUTH_SECRET: "test-better-auth-secret-key-0123456789abcdef",
  POC_ACCESS_KEY: ACCESS_KEY,
  PX_ALLOWED_ORIGINS: ORIGIN,
};

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of [
    "passkey",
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
  for (const sql of [authMigrationSql, passkeyMigrationSql, outbox1, outbox2, outbox3, PX_RATE_LIMITS_DDL]) await applyMigration(db, sql);
});

function buildApp(options: { authProfile?: string; rateLimits?: boolean } = {}) {
  const app = new Hono<{ Bindings: TestEnv }>();
  app.use("/api/*", sessionMiddleware);
  if (options.rateLimits) {
    for (const rule of manifest.rateLimits) app.on(rule.method, `/api${rule.path}`, rateLimit({ ...rule, key: rule.key as RateLimitKey }));
  }
  app.route(
    "/api",
    createAuthRoutes({ sessionDuration: 86400, mailer: transactionalEmail, ...(options.authProfile ? { authProfile: options.authProfile } : {}) }),
  );
  app.route("/api", createMessageRoutes());
  return app;
}
type App = ReturnType<typeof buildApp>;

/** A browser: a cookie jar (session and the passkey challenge cookie) and its page origin. */
class Browser {
  readonly jar = new Map<string, string>();
  private readonly app: App;
  private readonly testEnv: TestEnv;
  constructor(app: App, testEnv: TestEnv = TEST_ENV) {
    this.app = app;
    this.testEnv = testEnv;
  }
  async call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const h = new Headers(headers);
    if (this.jar.size > 0) h.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    if (method !== "GET" && !h.has("origin")) h.set("origin", ORIGIN);
    if (body !== undefined) h.set("content-type", "application/json");
    const res = await this.app.fetch(
      new Request(`${ORIGIN}${path}`, { method, headers: h, redirect: "manual", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
      this.testEnv,
    );
    for (const line of res.headers.getSetCookie?.() ?? []) {
      const [pair, ...attrs] = line.split(";");
      const at = pair!.indexOf("=");
      const name = pair!.slice(0, at).trim();
      const value = pair!.slice(at + 1).trim();
      if (!value || attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = {};
    }
    return { status: res.status, text, json };
  }
}

async function latestCode(app: App, email: string): Promise<string> {
  const res = await app.fetch(
    new Request(`${ORIGIN}/api/message-outbox?recipient=${encodeURIComponent(email)}`, { headers: { "x-poc-key": ACCESS_KEY } }),
    TEST_ENV,
  );
  const mails = ((await res.json()) as { messages: Array<{ kind: string; body: string }> }).messages.filter((m) => m.kind === "email-otp");
  return /\b(\d{6})\b/.exec(mails[0]?.body ?? "")?.[1] ?? "";
}

/** Signs `browser` up (or in) by emailed code; returns the user id. */
async function signInByCode(app: App, browser: Browser, email: string): Promise<string> {
  expect((await browser.call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).status).toBe(200);
  const res = await browser.call("POST", "/api/auth/sign-in/email-otp", { email, otp: await latestCode(app, email), name: "Passkey User" });
  expect(res.status).toBe(200);
  return (res.json.user as { id: string }).id;
}

async function registerPasskey(browser: Browser, authenticator: SoftwareAuthenticator, origin = ORIGIN) {
  const options = await browser.call("GET", "/api/auth/passkey/generate-register-options");
  expect(options.status).toBe(200);
  const response = await authenticator.create(options.json as unknown as CreationOptionsJSON, origin);
  return { options: options.json, response, verify: await browser.call("POST", "/api/auth/passkey/verify-registration", { response, name: "Test key" }) };
}

async function passkeySignIn(browser: Browser, authenticator: SoftwareAuthenticator, extra: { origin?: string; rpId?: string } = {}) {
  const options = await browser.call("GET", "/api/auth/passkey/generate-authenticate-options");
  expect(options.status).toBe(200);
  const response = await authenticator.get(options.json as unknown as RequestOptionsJSON, extra.origin ?? ORIGIN, extra.rpId ? { rpId: extra.rpId } : {});
  return { options: options.json, response, verify: await browser.call("POST", "/api/auth/passkey/verify-authentication", { response }) };
}

const signOut = (browser: Browser) => browser.call("POST", "/api/auth/sign-out", {});

describe("the relying party (story 6.18)", () => {
  test("PX_APP_BASE_URL when set, else a trusted request origin; never an untrusted one", () => {
    expect(passkeyRelyingParty({ PX_APP_BASE_URL: "https://app.example.com" }, "https://other.example")).toEqual({
      rpID: "app.example.com",
      rpName: "app.example.com",
      origin: "https://app.example.com",
    });
    expect(passkeyRelyingParty({ PX_ALLOWED_ORIGINS: ORIGIN }, ORIGIN)).toMatchObject({ rpID: "app.example.test", origin: ORIGIN });
    expect(passkeyRelyingParty({}, "http://localhost:8787")).toMatchObject({ rpID: "localhost", origin: "http://localhost:8787" });
    expect(passkeyRelyingParty({}, "https://evil.example")).toHaveProperty("error");
    expect(passkeyRelyingParty({ PX_APP_BASE_URL: "https://app.example.com/path" }, ORIGIN)).toHaveProperty("error");
    expect(PASSKEY_USER_VERIFICATION).toBe("required");
  });

  test("/auth/methods says passkeys on both profiles when the origin is known, off when it is not", async () => {
    for (const authProfile of ["free", "paid"]) {
      const res = await new Browser(buildApp({ authProfile })).call("GET", "/api/auth/methods");
      expect(res.json).toMatchObject({ profile: authProfile, passkeys: true });
    }
    const untrusted = await new Browser(buildApp(), { ...TEST_ENV, PX_ALLOWED_ORIGINS: "https://elsewhere.example.test" }).call("GET", "/api/auth/methods");
    expect(untrusted.json.passkeys).toBe(false);
  });

  test("the manifest: the migration, the global table, the dependency and a rate limit on each ceremony route", () => {
    expect(manifest.migrations).toContain("migrations/0002_passkeys.sql");
    expect(manifest.globalTables.map((t) => t.table)).toContain("passkey");
    expect(manifest.npmDependencies["@better-auth/passkey"]).toBe("1.7.32");
    for (const path of [
      "/auth/passkey/generate-authenticate-options",
      "/auth/passkey/verify-authentication",
      "/auth/passkey/generate-register-options",
      "/auth/passkey/verify-registration",
    ]) {
      expect(manifest.rateLimits.filter((r) => r.path === path && r.key === "ip" && r.failClosed)).toHaveLength(1);
    }
  });
});

describe("register and sign in with a passkey (story 6.18)", () => {
  test("sign up by code, add a passkey, sign out, sign in with it: the same user, the counter moves", async () => {
    const app = buildApp();
    const browser = new Browser(app);
    const authenticator = new SoftwareAuthenticator();
    const userId = await signInByCode(app, browser, "pk-roundtrip@example.test");

    const { options, verify } = await registerPasskey(browser, authenticator);
    expect((options as { rp: { id: string } }).rp.id).toBe("app.example.test");
    expect((options as { authenticatorSelection: { userVerification: string; residentKey: string } }).authenticatorSelection).toMatchObject({
      userVerification: "required",
      residentKey: "required",
    });
    expect(verify.status).toBe(200);
    expect(verify.json).toMatchObject({ userId, name: "Test key", counter: 0, backedUp: true, deviceType: "multiDevice" });

    expect((await signOut(browser)).status).toBe(200);
    expect((await browser.call("GET", "/api/auth/me")).status).toBe(401);

    // A discoverable sign-in: no email typed, no session, no allowCredentials.
    const signIn = await passkeySignIn(browser, authenticator);
    expect((signIn.options as { allowCredentials?: unknown[] }).allowCredentials ?? []).toHaveLength(0);
    expect(signIn.verify.status).toBe(200);
    expect((signIn.verify.json.user as { id: string }).id).toBe(userId);
    const me = await browser.call("GET", "/api/auth/me");
    expect(me.status).toBe(200);
    expect((me.json.user as { id: string }).id).toBe(userId);
    const row = await db.prepare('SELECT counter FROM "passkey" WHERE "userId" = ?').bind(userId).first<{ counter: number }>();
    expect(row?.counter).toBe(1);

    // The user lists their own passkey; it holds no private material (only the public key).
    const listed = await browser.call("GET", "/api/auth/passkey/list-user-passkeys");
    expect(listed.status).toBe(200);
    expect((JSON.parse(listed.text) as Array<{ userId: string }>).map((p) => p.userId)).toEqual([userId]);
  });

  test("the paid profile offers passkeys too", async () => {
    const app = buildApp({ authProfile: "paid" });
    const browser = new Browser(app);
    const authenticator = new SoftwareAuthenticator();
    await signInByCode(app, browser, "pk-paid@example.test");
    expect((await registerPasskey(browser, authenticator)).verify.status).toBe(200);
    await signOut(browser);
    expect((await passkeySignIn(browser, authenticator)).verify.status).toBe(200);
  });

  test("adding a passkey needs a session: no passkey-first sign-up", async () => {
    const browser = new Browser(buildApp());
    expect((await browser.call("GET", "/api/auth/passkey/generate-register-options")).status).toBe(401);
    expect((await browser.call("POST", "/api/auth/passkey/verify-registration", { response: {} })).status).toBe(401);
    expect((await db.prepare('SELECT COUNT(*) AS n FROM "user"').first<{ n: number }>())?.n).toBe(0);
  });

  test("an authenticator that does not verify its user is refused (user verification is required)", async () => {
    const app = buildApp();
    const browser = new Browser(app);
    await signInByCode(app, browser, "pk-no-uv@example.test");
    const { verify } = await registerPasskey(browser, new SoftwareAuthenticator({ userVerification: false }));
    expect(verify.status).toBe(400);
    expect((await db.prepare('SELECT COUNT(*) AS n FROM "passkey"').first<{ n: number }>())?.n).toBe(0);

    // A good passkey, then an assertion without UV: refused.
    const good = new SoftwareAuthenticator();
    expect((await registerPasskey(browser, good)).verify.status).toBe(200);
    await signOut(browser);
    const options = await browser.call("GET", "/api/auth/passkey/generate-authenticate-options");
    const assertion = await good.get(options.json as unknown as RequestOptionsJSON, ORIGIN);
    const authData = fromBase64url(assertion.response.authenticatorData);
    authData[32] = authData[32]! & ~0x04; // clear UV (the signature no longer matches either; both must fail closed)
    const tampered = {
      ...assertion,
      response: {
        ...assertion.response,
        authenticatorData: btoa(String.fromCharCode(...authData))
          .replace(/\+/g, "-")
          .replace(/\//g, "_")
          .replace(/=+$/, ""),
      },
    };
    const res = await browser.call("POST", "/api/auth/passkey/verify-authentication", { response: tampered });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await browser.call("GET", "/api/auth/me")).status).toBe(401);
  });
});

describe("challenges, origins and other users' passkeys (story 6.18)", () => {
  async function userWithPasskey(app: App, email: string) {
    const browser = new Browser(app);
    const authenticator = new SoftwareAuthenticator();
    const userId = await signInByCode(app, browser, email);
    const reg = await registerPasskey(browser, authenticator);
    expect(reg.verify.status).toBe(200);
    return { browser, authenticator, userId, passkeyId: (reg.verify.json as { id: string }).id, credentialId: reg.response.id };
  }

  test("a challenge works once: replaying an accepted assertion with its challenge cookie is refused", async () => {
    const app = buildApp();
    const { browser, authenticator } = await userWithPasskey(app, "pk-replay@example.test");
    await signOut(browser);
    const first = await passkeySignIn(browser, authenticator);
    expect(first.verify.status).toBe(200);
    // The attacker kept the challenge cookie and the assertion from that request.
    const attacker = new Browser(app);
    const options = await attacker.call("GET", "/api/auth/passkey/generate-authenticate-options");
    expect(options.status).toBe(200);
    const assertion = await authenticator.get(options.json as unknown as RequestOptionsJSON, ORIGIN);
    expect((await attacker.call("POST", "/api/auth/passkey/verify-authentication", { response: assertion })).status).toBe(200);
    const replay = await attacker.call("POST", "/api/auth/passkey/verify-authentication", { response: assertion });
    expect(replay.status).toBe(400);
    expect(replay.json.code).toBe("CHALLENGE_NOT_FOUND");
  });

  test("a registration challenge works once too", async () => {
    const app = buildApp();
    const browser = new Browser(app);
    await signInByCode(app, browser, "pk-reg-replay@example.test");
    const authenticator = new SoftwareAuthenticator();
    const { response, verify } = await registerPasskey(browser, authenticator);
    expect(verify.status).toBe(200);
    const again = await browser.call("POST", "/api/auth/passkey/verify-registration", { response });
    expect(again.status).toBe(400);
    expect(again.json.code).toBe("CHALLENGE_NOT_FOUND");
  });

  test("an expired challenge is refused", async () => {
    const app = buildApp();
    const { browser, authenticator } = await userWithPasskey(app, "pk-expired@example.test");
    await signOut(browser);
    const options = await browser.call("GET", "/api/auth/passkey/generate-authenticate-options");
    const assertion = await authenticator.get(options.json as unknown as RequestOptionsJSON, ORIGIN);
    await db
      .prepare('UPDATE "verification" SET "expiresAt" = ?')
      .bind(new Date(Date.now() - 1000).toISOString())
      .run();
    const res = await browser.call("POST", "/api/auth/passkey/verify-authentication", { response: assertion });
    expect(res.status).toBe(400);
    expect((await browser.call("GET", "/api/auth/me")).status).toBe(401);
  });

  test("an assertion made on another origin, or for another rpID (a phishing page), is refused", async () => {
    const app = buildApp();
    const { browser, authenticator } = await userWithPasskey(app, "pk-origin@example.test");
    await signOut(browser);
    const wrongOrigin = await passkeySignIn(browser, authenticator, { origin: "https://app-example.test.evil.example" });
    expect(wrongOrigin.verify.status).toBe(400);
    const wrongRp = await passkeySignIn(browser, authenticator, { rpId: "evil.example" });
    expect(wrongRp.verify.status).toBeGreaterThanOrEqual(400);
    expect((await browser.call("GET", "/api/auth/me")).status).toBe(401);
    // A registration from another origin is refused too.
    const other = new Browser(app);
    await signInByCode(app, other, "pk-origin-reg@example.test");
    expect((await registerPasskey(other, new SoftwareAuthenticator(), "https://evil.example")).verify.status).toBe(400);
  });

  test("a user lists and deletes only their own passkeys; another user's cannot be deleted or renamed", async () => {
    const app = buildApp();
    const alice = await userWithPasskey(app, "pk-alice@example.test");
    const bob = await userWithPasskey(app, "pk-bob@example.test");
    const bobList = JSON.parse((await bob.browser.call("GET", "/api/auth/passkey/list-user-passkeys")).text) as Array<{ id: string }>;
    expect(bobList.map((p) => p.id)).toEqual([bob.passkeyId]);

    const del = await bob.browser.call("POST", "/api/auth/passkey/delete-passkey", { id: alice.passkeyId });
    expect(del.status).toBe(401);
    const rename = await bob.browser.call("POST", "/api/auth/passkey/update-passkey", { id: alice.passkeyId, name: "mine now" });
    expect(rename.status).toBe(401);
    const row = await db.prepare('SELECT "userId", name FROM "passkey" WHERE id = ?').bind(alice.passkeyId).first<{ userId: string; name: string }>();
    expect(row).toEqual({ userId: alice.userId, name: "Test key" });

    // Alice deletes her own; it no longer signs in.
    expect((await alice.browser.call("POST", "/api/auth/passkey/delete-passkey", { id: alice.passkeyId })).status).toBe(200);
    await signOut(alice.browser);
    const after = await passkeySignIn(alice.browser, alice.authenticator);
    expect(after.verify.status).toBe(401);
  });

  test("a registration started by one user cannot be finished in another user's session", async () => {
    const app = buildApp();
    const alice = new Browser(app);
    const bob = new Browser(app);
    await signInByCode(app, alice, "pk-swap-a@example.test");
    await signInByCode(app, bob, "pk-swap-b@example.test");
    const options = await alice.call("GET", "/api/auth/passkey/generate-register-options");
    const response = await new SoftwareAuthenticator().create(options.json as unknown as CreationOptionsJSON, ORIGIN);
    // Bob's session with Alice's challenge cookie.
    const challenge = [...alice.jar].find(([k]) => k.includes("passkey"))!;
    bob.jar.set(challenge[0], challenge[1]);
    const res = await bob.call("POST", "/api/auth/passkey/verify-registration", { response });
    expect(res.status).toBe(401);
    expect((await db.prepare('SELECT COUNT(*) AS n FROM "passkey"').first<{ n: number }>())?.n).toBe(0);
  });

  test("another account cannot register a passkey under an existing credential id (one credential, one user)", async () => {
    const app = buildApp();
    const alice = await userWithPasskey(app, "pk-dup-a@example.test");
    const mallory = new Browser(app);
    await signInByCode(app, mallory, "pk-dup-m@example.test");
    const options = await mallory.call("GET", "/api/auth/passkey/generate-register-options");
    const response = await new SoftwareAuthenticator().create(options.json as unknown as CreationOptionsJSON, ORIGIN, {
      credentialId: fromBase64url(alice.credentialId),
    });
    const res = await mallory.call("POST", "/api/auth/passkey/verify-registration", { response });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const rows = await db.prepare('SELECT "userId" FROM "passkey" WHERE "credentialID" = ?').bind(alice.credentialId).all<{ userId: string }>();
    expect(rows.results.map((r) => r.userId)).toEqual([alice.userId]);
    // Alice still signs in with it.
    await signOut(alice.browser);
    expect((await passkeySignIn(alice.browser, alice.authenticator)).verify.status).toBe(200);
  });
});

describe("rate limits on the passkey routes (story 6.18)", () => {
  test("asking for sign-in options and verifying assertions are limited per IP, failing closed", async () => {
    const app = buildApp({ rateLimits: true });
    const browser = new Browser(app);
    const headers = { "cf-connecting-ip": "203.0.113.18" };
    const options = manifest.rateLimits.find((r) => r.bucket === "auth-passkey-options-ip")!;
    for (let i = 0; i < options.limit; i++)
      expect((await browser.call("GET", "/api/auth/passkey/generate-authenticate-options", undefined, headers)).status).toBe(200);
    expect((await browser.call("GET", "/api/auth/passkey/generate-authenticate-options", undefined, headers)).status).toBe(429);

    const verify = manifest.rateLimits.find((r) => r.bucket === "auth-passkey-sign-in-ip")!;
    const other = { "cf-connecting-ip": "203.0.113.19" };
    for (let i = 0; i < verify.limit; i++) {
      expect((await browser.call("POST", "/api/auth/passkey/verify-authentication", { response: { id: "x" } }, other)).status).not.toBe(429);
    }
    expect((await browser.call("POST", "/api/auth/passkey/verify-authentication", { response: { id: "x" } }, other)).status).toBe(429);
  });

  test("registration is limited per IP too", async () => {
    const app = buildApp({ rateLimits: true });
    const browser = new Browser(app);
    await signInByCode(app, browser, "pk-rl@example.test");
    const headers = { "cf-connecting-ip": "203.0.113.20" };
    const rule = manifest.rateLimits.find((r) => r.bucket === "auth-passkey-register-options-ip")!;
    for (let i = 0; i < rule.limit; i++)
      expect((await browser.call("GET", "/api/auth/passkey/generate-register-options", undefined, headers)).status).toBe(200);
    expect((await browser.call("GET", "/api/auth/passkey/generate-register-options", undefined, headers)).status).toBe(429);
  });
});

// Story 6.18 security review: HIGH-1 (a passkey on an account whose email was never proven), MEDIUM-2 (step-up for
// changing passkeys, and an email when one is added), MEDIUM-3 (unauthenticated challenge rows), and the host check.
describe("security review fixes (story 6.18)", () => {
  async function outbox(app: App, email: string) {
    const res = await app.fetch(
      new Request(`${ORIGIN}/api/message-outbox?recipient=${encodeURIComponent(email)}`, { headers: { "x-poc-key": ACCESS_KEY } }),
      TEST_ENV,
    );
    return ((await res.json()) as { messages: Array<{ kind: string; body: string }> }).messages;
  }
  const passkeyCount = async (userId: string) =>
    (await db.prepare('SELECT COUNT(*) AS n FROM "passkey" WHERE "userId" = ?').bind(userId).first<{ n: number }>())!.n;
  /** A passkey row as an older release (or a direct write) could have left on an account. */
  async function plantPasskey(userId: string, credentialID: string) {
    await db
      .prepare(
        'INSERT INTO "passkey" ("id", "publicKey", "userId", "credentialID", "counter", "deviceType", "backedUp", "createdAt") VALUES (?, ?, ?, ?, 0, ?, 1, ?)',
      )
      .bind(`pk_${credentialID}`, "AAAA", userId, credentialID, "multiDevice", new Date().toISOString())
      .run();
  }
  async function unprovenUser(userId: string, email: string) {
    const now = new Date().toISOString();
    await db
      .prepare('INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)')
      .bind(userId, "A", email, now, now)
      .run();
  }

  test("paid: an account signed up with a password (email unproven) cannot add a passkey", async () => {
    const app = buildApp({ authProfile: "paid" });
    const attacker = new Browser(app);
    const signUp = await attacker.call("POST", "/api/auth/sign-up/email", { email: "victim-paid@example.test", password: "attacker-pass-123456", name: "A" });
    expect(signUp.status).toBe(200);
    for (const [method, path, body] of [
      ["GET", "/api/auth/passkey/generate-register-options", undefined],
      ["POST", "/api/auth/passkey/verify-registration", { response: {} }],
    ] as const) {
      const res = await attacker.call(method, path, body);
      expect(res.status).toBe(403);
      expect((res.json.error as { code: string }).code).toBe("EMAIL_NOT_VERIFIED");
    }
    expect((await db.prepare('SELECT COUNT(*) AS n FROM "passkey"').first<{ n: number }>())!.n).toBe(0);
  });

  for (const authProfile of ["paid", "free"]) {
    test(`${authProfile}: the mailbox owner's first code sign-in removes passkeys an unproven account carried`, async () => {
      const app = buildApp({ authProfile });
      const email = `victim-${authProfile}@example.test`;
      let userId: string;
      if (authProfile === "paid") {
        const signUp = await new Browser(app).call("POST", "/api/auth/sign-up/email", { email, password: "attacker-pass-123456", name: "A" });
        userId = (signUp.json.user as { id: string }).id;
      } else {
        // On free the unproven account comes from a provider sign-up whose email the provider did not verify.
        userId = "usr_unproven_free";
        await unprovenUser(userId, email);
      }
      await plantPasskey(userId, `cred-${authProfile}`);
      expect(await passkeyCount(userId)).toBe(1);
      const owner = new Browser(app);
      expect(await signInByCode(app, owner, email)).toBe(userId);
      expect(await passkeyCount(userId)).toBe(0);
      // A verified account keeps its passkeys through later code sign-ins.
      expect((await registerPasskey(owner, new SoftwareAuthenticator())).verify.status).toBe(200);
      await signInByCode(app, new Browser(app), email);
      expect(await passkeyCount(userId)).toBe(1);
    });
  }

  test("free: confirming a sign-in link also removes an unproven account's passkeys", async () => {
    const app = buildApp();
    const email = "victim-link@example.test";
    const userId = "usr_unproven_link";
    await unprovenUser(userId, email);
    await plantPasskey(userId, "cred-link");
    const owner = new Browser(app);
    expect((await owner.call("POST", "/api/auth/sign-in/magic-link", { email, callbackURL: "/" })).status).toBe(200);
    const link = (await outbox(app, email)).find((m) => m.kind === "magic-link")!;
    const token = decodeURIComponent(/#magic-token=(\S+)/.exec(link.body)![1]!);
    expect((await owner.call("POST", "/api/auth/magic-link/confirm", { token })).status).toBe(200);
    expect(await passkeyCount(userId)).toBe(0);
  });

  test(`changing passkeys needs a sign-in from the last ${PASSKEY_STEP_UP_SECONDS / 60} minutes; listing does not`, async () => {
    const app = buildApp();
    const browser = new Browser(app);
    const userId = await signInByCode(app, browser, "pk-stepup@example.test");
    const reg = await registerPasskey(browser, new SoftwareAuthenticator());
    expect(reg.verify.status).toBe(200);
    // The session is now older than the step-up window (a stolen session, say).
    const old = new Date(Date.now() - (PASSKEY_STEP_UP_SECONDS + 60) * 1000).toISOString();
    await db.prepare('UPDATE "session" SET "createdAt" = ? WHERE "userId" = ?').bind(old, userId).run();
    const id = (reg.verify.json as { id: string }).id;
    for (const [method, path, body] of [
      ["GET", "/api/auth/passkey/generate-register-options", undefined],
      ["POST", "/api/auth/passkey/verify-registration", { response: {} }],
      ["POST", "/api/auth/passkey/delete-passkey", { id }],
      ["POST", "/api/auth/passkey/update-passkey", { id, name: "x" }],
    ] as const) {
      const res = await browser.call(method, path, body);
      expect(res.status, path).toBe(403);
      expect((res.json.error as { code: string }).code).toBe("SIGN_IN_AGAIN");
    }
    expect(await passkeyCount(userId)).toBe(1);
    expect((await browser.call("GET", "/api/auth/passkey/list-user-passkeys")).status).toBe(200);
    // Signing in again (a code) gives a fresh session that may change them.
    await signInByCode(app, browser, "pk-stepup@example.test");
    expect((await browser.call("POST", "/api/auth/passkey/delete-passkey", { id })).status).toBe(200);
  });

  test("adding a passkey emails the account's owner (to the outbox without a provider)", async () => {
    const app = buildApp();
    const browser = new Browser(app);
    await signInByCode(app, browser, "pk-mail@example.test");
    expect((await outbox(app, "pk-mail@example.test")).some((m) => m.kind === "passkey-added")).toBe(false);
    expect((await registerPasskey(browser, new SoftwareAuthenticator())).verify.status).toBe(200);
    const mail = (await outbox(app, "pk-mail@example.test")).find((m) => m.kind === "passkey-added");
    expect(mail?.body).toMatch(/A passkey was just added to your account/);
  });

  test("asking for sign-in options sweeps expired verification rows, a bounded number at a time", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 600_000).toISOString();
    const insert = db.prepare('INSERT INTO "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)');
    const rows = [];
    for (let i = 0; i < VERIFICATION_SWEEP_LIMIT + 5; i++) rows.push(insert.bind(`old_${i}`, `old_${i}`, "{}", past, past, past));
    rows.push(insert.bind("live", "live", "{}", future, past, past));
    await db.batch(rows as never);
    const count = async (where: string) => (await db.prepare(`SELECT COUNT(*) AS n FROM "verification" WHERE ${where}`).first<{ n: number }>())!.n;
    const browser = new Browser(buildApp());
    expect((await browser.call("GET", "/api/auth/passkey/generate-authenticate-options")).status).toBe(200);
    expect(await count("id LIKE 'old_%'")).toBe(5);
    expect(await count("id = 'live'")).toBe(1);
    await sweepExpiredVerifications(db);
    expect(await count("id LIKE 'old_%'")).toBe(0);
    expect(await count("id = 'live'")).toBe(1);
  });

  test("a global cap on sign-in options holds whatever the caller's address", async () => {
    const app = buildApp({ rateLimits: true });
    const browser = new Browser(app, { ...TEST_ENV, PX_RATE_LIMITS: JSON.stringify({ "auth-passkey-options-global": { limit: 3, windowSeconds: 600 } }) });
    expect(manifest.rateLimits.find((r) => r.bucket === "auth-passkey-options-global")).toMatchObject({ key: "global", failClosed: true });
    for (let i = 0; i < 3; i++) {
      expect(
        (await browser.call("GET", "/api/auth/passkey/generate-authenticate-options", undefined, { "cf-connecting-ip": `198.51.100.${i + 1}` })).status,
      ).toBe(200);
    }
    expect((await browser.call("GET", "/api/auth/passkey/generate-authenticate-options", undefined, { "cf-connecting-ip": "2001:db8::77" })).status).toBe(429);
  });

  test("/auth/methods says no passkeys on a host other than the relying party's (a custom domain beside PX_APP_BASE_URL)", async () => {
    const elsewhere = { ...TEST_ENV, PX_APP_BASE_URL: "https://other-host.example.test" };
    expect((await new Browser(buildApp(), elsewhere).call("GET", "/api/auth/methods")).json.passkeys).toBe(false);
    expect((await new Browser(buildApp(), elsewhere).call("GET", "/api/auth/passkey/generate-authenticate-options")).status).toBe(404);
  });
});
