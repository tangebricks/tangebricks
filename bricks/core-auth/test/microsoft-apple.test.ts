import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyMigration, createHttpGuard } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { workspaceMiddleware } from "@tangebricks/multi-workspace";
import { requireApprovedUser } from "@tangebricks/platform-admin";
import migration1 from "../migrations/0001_core_auth.sql?raw";
import migration2 from "../migrations/0002_passkeys.sql?raw";
import migration3 from "../migrations/0003_two_factor.sql?raw";
import migration4 from "../migrations/0004_one_account_per_provider_identity.sql?raw";
import workspaces1 from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import workspaces2 from "../../multi-workspace/migrations/0002_invite_email_expiry.sql?raw";
import workspaces3 from "../../multi-workspace/migrations/0003_two_factor_rule.sql?raw";
import approvals from "../../platform-admin/migrations/0001_platform_admin.sql?raw";
import { configuredSocialProviders, createAuthRoutes, sessionMiddleware } from "../src/index.ts";
import type { AuthEnv } from "../src/index.ts";
import { appleClientSecret, sameRefusal } from "../src/social-sign-in.ts";

// Story 14.9: Microsoft and Apple sign-in. Fixture provider answers and keys made here: nothing calls Microsoft or Apple.

const db = env.DB as unknown as D1Like;
const ORIGIN = "https://app.example.test";
const CONSUMERS = "9188040d-6c67-4c5b-b112-36a304b66dad";
const TENANT = "11111111-2222-4333-8444-555555555555";
const OTHER_TENANT = "99999999-2222-4333-8444-555555555555";
const OID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const ADA = "ada@example.com";

type Provider = "microsoft" | "apple";
type KeyPair = Record<"privateKey" | "publicKey", Parameters<typeof crypto.subtle.sign>[1]>;
type Claims = Record<string, unknown>;

const newPair = async (algorithm: object) => (await crypto.subtle.generateKey(algorithm as never, true, ["sign", "verify"])) as unknown as KeyPair;
const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const rsa = await newPair(RSA);
const tenantOwnKey = await newPair(RSA);
const p256 = await newPair({ name: "ECDSA", namedCurve: "P-256" });
const pkcs8 = btoa(String.fromCharCode(...new Uint8Array((await crypto.subtle.exportKey("pkcs8", p256.privateKey)) as ArrayBuffer)));
const P8 = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;

const BASE: AuthEnv = { DB: db, BETTER_AUTH_SECRET: "test-better-auth-secret-key-0123456789abcdef" };
const MICROSOFT = { MICROSOFT_CLIENT_ID: "ms-client", MICROSOFT_CLIENT_SECRET: "ms-secret" };
const APPLE = { APPLE_CLIENT_ID: "com.example.web", APPLE_TEAM_ID: "TEAM123456", APPLE_KEY_ID: "KEY1234567", APPLE_PRIVATE_KEY: P8 };
const BOTH: AuthEnv = { ...BASE, ...MICROSOFT, ...APPLE };

const app = new Hono<{ Bindings: AuthEnv }>();
// As the assembled app mounts them: the guard and the session middleware first.
app.use("/api/*", createHttpGuard());
app.use("/api/*", sessionMiddleware as never);
app.route("/api", createAuthRoutes() as never);
// Two routes of other bricks' rules: a workspace's two-factor rule, and platform-admin's approval of new users.
app.use("/api/in-workspace", workspaceMiddleware as never);
app.use("/api/approved-only", requireApprovedUser as never);
for (const path of ["/api/in-workspace", "/api/approved-only"]) app.get(path, (c) => c.json({ ok: true }));

beforeEach(async () => {
  for (const table of ["two_factor", "passkey", "verification", "account", "session", "user"]) await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
  for (const sql of [migration1, migration2, migration3, migration4]) await applyMigration(db, sql);
});
afterEach(() => {
  keyIssuer = "https://login.microsoftonline.com/{tenantid}/v2.0";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A browser: keeps cookies, and sends SameSite=Lax ones across sites only on a visit (GET). */
class Browser {
  jar = new Map<string, string>();
  readonly env: AuthEnv;
  constructor(env: AuthEnv = BOTH) {
    this.env = env;
  }
  async send(method: string, path: string, options: { body?: string; type?: string; crossSite?: string; workspace?: string } = {}) {
    const headers = new Headers();
    if (this.jar.size > 0 && !(options.crossSite && method !== "GET")) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    if (method !== "GET") headers.set("origin", options.crossSite ?? ORIGIN);
    if (options.crossSite) {
      headers.set("sec-fetch-site", "cross-site");
      headers.set("sec-fetch-mode", "navigate");
    }
    if (options.type) headers.set("content-type", options.type);
    if (options.workspace) headers.set("x-workspace-id", options.workspace);
    const res = await app.fetch(
      new Request(new URL(path, ORIGIN), { method, headers, redirect: "manual", ...(options.body ? { body: options.body } : {}) }),
      this.env,
    );
    for (const line of res.headers.getSetCookie()) {
      expect(line).toMatch(/SameSite=Lax/i);
      expect(line).toMatch(/Secure/);
      expect(line).toMatch(/HttpOnly/i);
      const [name, value] = line.split(";")[0]!.split(/=(.*)/s) as [string, string];
      if (value && !/Max-Age=0/i.test(line)) this.jar.set(name, value);
      else this.jar.delete(name);
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, text, json, location: res.headers.get("location") ?? "" };
  }
  post(path: string, body: unknown) {
    return this.send("POST", path, { body: JSON.stringify(body), type: "application/json" });
  }
  async userId(): Promise<string | null> {
    return (await this.send("GET", "/api/auth/me")).json?.user?.id ?? null;
  }
}

const b64url = (data: string | Uint8Array) =>
  btoa(typeof data === "string" ? data : String.fromCharCode(...data))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function idToken(claims: Claims, key: KeyPair = rsa): Promise<string> {
  const signed = `${b64url(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`;
  return `${signed}.${b64url(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.privateKey, new TextEncoder().encode(signed))))}`;
}

function baseClaims(provider: Provider, nonce: string): Claims {
  const now = Math.floor(Date.now() / 1000);
  const common = { iat: now, exp: now + 600, nonce, email: ADA };
  return provider === "microsoft"
    ? {
        ...common,
        iss: `https://login.microsoftonline.com/${TENANT}/v2.0`,
        aud: "ms-client",
        sub: "pairwise",
        tid: TENANT,
        oid: OID,
        name: "Ada",
        xms_edov: true,
      }
    : { ...common, iss: "https://appleid.apple.com", aud: "com.example.web", sub: "001.apple", email_verified: "true" };
}

/** Requests the app made to the provider's token endpoint. */
let tokenRequests: URLSearchParams[] = [];
/** The issuer Microsoft publishes its key for. */
let keyIssuer: string | undefined = "https://login.microsoftonline.com/{tenantid}/v2.0";

async function stubProvider(token: string) {
  const jwk = { ...((await crypto.subtle.exportKey("jwk", rsa.publicKey)) as object), kid: "k1", alg: "RS256", use: "sig" };
  tokenRequests = [];
  vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (/\/(oauth2\/v2\.0|auth)\/token$/.test(url.pathname)) {
      tokenRequests.push(new URLSearchParams(input instanceof Request ? await input.text() : String(init?.body)));
      return Response.json({ access_token: "at", refresh_token: "rt", token_type: "Bearer", expires_in: 3599, id_token: token });
    }
    if (/\/(discovery\/v2\.0|auth)\/keys$/.test(url.pathname))
      return Response.json({ keys: [url.hostname.includes("microsoft") ? { ...jwk, issuer: keyIssuer } : jwk] });
    throw new Error(`unexpected fetch ${url}`);
  });
}

interface Run {
  claims?: Claims;
  key?: KeyPair;
  user?: unknown;
  /** Changes what the provider sends back (`state`, `error`). */
  answer?: Record<string, string>;
  /** Runs instead of the sign-in, such as linking. */
  start?: string;
}

async function start(browser: Browser, provider: Provider, path = "/api/auth/sign-in/social") {
  const started = await browser.post(path, { provider, callbackURL: "/home", errorCallbackURL: "/" });
  expect(started.status, started.text).toBe(200);
  return new URL(started.json.url);
}

/** One whole sign-in: the start, the provider's answer as each provider sends it, and the callback. */
async function signIn(browser: Browser, provider: Provider, run: Run = {}) {
  const authorize = await start(browser, provider, run.start);
  await stubProvider(await idToken({ ...baseClaims(provider, authorize.searchParams.get("nonce")!), ...run.claims }, run.key));
  const answer = new URLSearchParams({ state: authorize.searchParams.get("state")!, ...(run.answer?.error ? {} : { code: "abc" }), ...run.answer });
  const path = `/api/auth/callback/${provider}`;
  if (provider === "microsoft") return browser.send("GET", `${path}?${answer}`, { crossSite: "https://login.microsoftonline.com" });
  answer.set("id_token", "front-channel-token");
  if (run.user) answer.set("user", JSON.stringify(run.user));
  const posted = await browser.send("POST", path, {
    body: answer.toString(),
    type: "application/x-www-form-urlencoded",
    crossSite: "https://appleid.apple.com",
  });
  expect(posted.status, posted.text).toBe(303);
  return browser.send("GET", posted.location, { crossSite: "https://appleid.apple.com" });
}

const refused = (res: { status: number; location: string }) => {
  expect(res.status).toBe(302);
  return new URL(res.location, ORIGIN).searchParams.get("error");
};
const count = async (table: string) => (await db.prepare(`SELECT count(*) AS n FROM "${table}"`).first<{ n: number }>())!.n;
const accounts = async () =>
  (await db.prepare('SELECT "providerId", "accountId", "userId" FROM "account"').all<{ providerId: string; accountId: string; userId: string }>()).results;
async function addUser(id: string, email: string, verified = true) {
  await db
    .prepare('INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, id, email, verified ? 1 : 0, new Date().toISOString(), new Date().toISOString())
    .run();
}
const unverified: Record<Provider, Claims> = { microsoft: { xms_edov: undefined }, apple: { email_verified: "false" } };

describe("not configured", () => {
  test.each(["microsoft", "apple"] as const)("%s: not offered, no sign-in and no callback, by GET or POST", async (provider) => {
    const browser = new Browser(BASE);
    expect((await browser.send("GET", "/api/auth/methods")).json.social).toEqual([]);
    expect((await browser.post("/api/auth/sign-in/social", { provider, callbackURL: "/" })).status).toBe(404);
    for (const method of ["GET", "POST"]) expect((await browser.send(method, `/api/auth/callback/${provider}?code=a&state=b`)).status, method).toBe(404);
  });

  test("a provider with only part of its settings, or a malformed one, is off and the log names the setting only", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const social = async (extra: Partial<AuthEnv>) => (await new Browser({ ...BASE, ...extra }).send("GET", "/api/auth/methods")).json.social;
    expect(await social({ ...MICROSOFT, ...APPLE })).toEqual(["apple", "microsoft"]);
    expect(await social({ ...MICROSOFT, MICROSOFT_CLIENT_SECRET: " " })).toEqual([]);
    expect(await social({ ...MICROSOFT, MICROSOFT_TENANT_ID: "contoso.onmicrosoft.com" })).toEqual([]);
    expect(await social({ ...APPLE, APPLE_KEY_ID: undefined })).toEqual([]);
    const cut = `-----BEGIN PRIVATE KEY-----${pkcs8.slice(0, 80)}-----END PRIVATE KEY-----`;
    expect(await social({ ...APPLE, APPLE_PRIVATE_KEY: cut })).toEqual([]);
    expect(await social({ ...APPLE, APPLE_PRIVATE_KEY: "s3cret-not-a-key" })).toEqual([]);
    const lines = log.mock.calls.flat().join("\n");
    for (const name of ["MICROSOFT_CLIENT_SECRET", "MICROSOFT_TENANT_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY"]) expect(lines).toContain(name);
    expect(lines).not.toContain("s3cret");
    expect(lines).not.toContain(pkcs8.slice(0, 40));
  });
});

describe.each(["microsoft", "apple"] as const)("%s", (provider) => {
  test("signs up a new user, then signs the same user in, by the provider's own id", async () => {
    const browser = new Browser();
    const first = await signIn(browser, provider);
    expect([first.status, first.location]).toEqual([302, "/home"]);
    const id = await browser.userId();
    expect(id).toBeTruthy();
    expect(await accounts()).toEqual([{ providerId: provider, accountId: provider === "microsoft" ? `${TENANT}.${OID}` : "001.apple", userId: id }]);
    const again = new Browser();
    await signIn(again, provider);
    expect(await again.userId()).toBe(id);
    expect(await count("user")).toBe(1);
  });

  test("joins an existing account by a verified email, but not an account whose own email is unproven", async () => {
    await addUser("u-ada", ADA);
    const browser = new Browser();
    expect((await signIn(browser, provider)).location).toBe("/home");
    expect(await browser.userId()).toBe("u-ada");

    await addUser("u-eve", "eve@example.com", false);
    const other = new Browser();
    const res = await signIn(other, provider, {
      claims: { email: "eve@example.com", ...(provider === "microsoft" ? { oid: "other" } : { sub: "002.other" }) },
    });
    expect(refused(res)).toBe("email_not_verified");
    expect(await other.userId()).toBeNull();
  });

  test("an unverified email neither joins an account nor starts one", async () => {
    await addUser("u-ada", ADA);
    const browser = new Browser();
    // The same answer whether or not the address has an account here: an organisation can put any address in its tokens.
    const known = await signIn(browser, provider, { claims: unverified[provider] });
    const unknown = await signIn(browser, provider, { claims: { ...unverified[provider], email: "new@example.com" } });
    expect(known.location).toBe("/?error=email_not_verified");
    expect(unknown.location).toBe(known.location);
    expect(refused(await signIn(browser, provider, { claims: { email: undefined } }))).toBe("email_not_found");
    expect(await browser.userId()).toBeNull();
    expect([await count("user"), await count("account"), await count("session")]).toEqual([1, 0, 0]);
  });

  test("a linked user stays the same user when the email changes, is another user's, is unverified or is gone", async () => {
    const browser = new Browser();
    await signIn(browser, provider);
    const id = await browser.userId();
    await addUser("u-bob", "bob@example.com");
    for (const claims of [
      { email: "moved@example.com" },
      { email: "bob@example.com" },
      { email: "bob@example.com", ...unverified[provider] },
      { email: undefined },
    ]) {
      const later = new Browser();
      expect((await signIn(later, provider, { claims })).location, JSON.stringify(claims)).toBe("/home");
      expect(await later.userId()).toBe(id);
    }
    expect(await db.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(id).first()).toEqual({ email: ADA });
    expect(await count("account")).toBe(1);
  });

  test("linking from a signed-in account needs the same, verified email, and an identity no other user has", async () => {
    const browser = new Browser();
    await signIn(browser, provider === "apple" ? "microsoft" : "apple");
    const id = await browser.userId();
    const link = (claims: Claims) => signIn(browser, provider, { claims, start: "/api/auth/link-social" });
    expect(refused(await link(unverified[provider]))).toBe("email_not_verified");
    expect(refused(await link({ email: "someone-else@example.com" }))).toMatch(/email_does(n't|_not)_match/);
    expect(await count("account")).toBe(1);
    expect((await link({})).location).toBe("/home");
    expect((await accounts()).every((a) => a.userId === id)).toBe(true);
    expect(await count("account")).toBe(2);
  });

  test("a token for another app, from another issuer, for another sign-in, expired, or signed by another key is refused", async () => {
    await addUser("u-ada", ADA);
    const past = Math.floor(Date.now() / 1000) - 7200;
    const cases: Array<[string, Run]> = [
      ["audience", { claims: { aud: "another-app" } }],
      ["issuer", { claims: { iss: "https://issuer.example" } }],
      ["nonce", { claims: { nonce: "from-another-sign-in" } }],
      ["no nonce", { claims: { nonce: undefined } }],
      ["expired", { claims: { iat: past, exp: past + 600 } }],
      ["key", { key: tenantOwnKey }],
    ];
    for (const [name, run] of cases) {
      const browser = new Browser();
      expect(refused(await signIn(browser, provider, run)), name).toBe("unable_to_get_user_info");
      expect(await browser.userId(), name).toBeNull();
    }
    expect([await count("account"), await count("session")]).toEqual([0, 0]);
  });

  test("another state, another browser and a provider error are refused before the code is used", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(refused(await signIn(new Browser(), provider, { answer: { state: "made-up" } }))).toBe("state_mismatch");
    expect(tokenRequests).toEqual([]);
    expect(refused(await signIn(new Browser(), provider, { answer: { error: "access_denied" } }))).toBe("access_denied");
    expect(tokenRequests).toEqual([]);
    // Login CSRF: an attacker's own code and state, opened in someone else's browser.
    const authorize = await start(new Browser(), provider);
    const res = await new Browser().send("GET", `/api/auth/callback/${provider}?code=abc&state=${authorize.searchParams.get("state")}`, {
      crossSite: "https://evil.example",
    });
    expect(refused(res)).toBe("state_mismatch");
    expect(tokenRequests).toEqual([]);
  });

  test("an ID token posted by a client is not a sign-in", async () => {
    await addUser("u-ada", ADA);
    const token = await idToken(baseClaims(provider, "n"));
    await stubProvider(token);
    const browser = new Browser();
    expect((await browser.post("/api/auth/sign-in/social", { provider, idToken: { token, nonce: "n" } })).status).toBe(404);
    expect(await count("session")).toBe(0);
  });

  test("no token is stored or handed out, and a client cannot ask for more scopes", async () => {
    const browser = new Browser();
    const started = await browser.post("/api/auth/sign-in/social", {
      provider,
      callbackURL: "/home",
      scopes: ["offline_access", "Mail.Read"],
      additionalParams: { domain_hint: "example.com" },
    });
    expect(started.status, started.text).toBe(200);
    expect(started.json.url).not.toMatch(/offline_access|Mail\.Read|domain_hint/);
    for (let i = 0; i < 2; i++) await signIn(browser, provider);
    const row = await db.prepare('SELECT "id", "accessToken", "refreshToken", "idToken" FROM "account"').first<Record<string, string | null>>();
    expect(row).toEqual({ id: expect.any(String), accessToken: null, refreshToken: null, idToken: null });
    for (const path of ["get-access-token", "refresh-token"]) {
      const res = await browser.post(`/api/auth/${path}`, { accountId: row!.id });
      expect(res.text, path).not.toMatch(/"(accessToken|refreshToken|idToken)":"[^"]/);
    }
    expect((await browser.send("GET", `/api/auth/account-info?accountId=${row!.id}`)).status).toBeGreaterThanOrEqual(400);
  });

  test("with two-factor on, a first sign-in with a provider does not link it", async () => {
    await addUser("u-ada", ADA);
    await db
      .prepare('INSERT INTO "two_factor" ("userId", "secret", "recoveryCodes", "lastUsedStep", "enabledAt", "createdAt") VALUES (?, ?, ?, ?, ?, ?)')
      .bind("u-ada", "x", "", 0, new Date().toISOString(), new Date().toISOString())
      .run();
    expect(refused(await signIn(new Browser(), provider))).toBe("link_while_signed_in");
    expect([await count("account"), await count("session")]).toEqual([0, 0]);
  });

  test("a user with two-factor on gets the challenge, not a session", async () => {
    await addUser("u-ada", ADA);
    await signIn(new Browser(), provider);
    await db.prepare('DELETE FROM "session"').run();
    await db
      .prepare('INSERT INTO "two_factor" ("userId", "secret", "recoveryCodes", "lastUsedStep", "enabledAt", "createdAt") VALUES (?, ?, ?, ?, ?, ?)')
      .bind("u-ada", "x", "", 0, new Date().toISOString(), new Date().toISOString())
      .run();
    const browser = new Browser();
    const res = await signIn(browser, provider);
    expect(res.location).toMatch(/\/home#two-factor=[A-Z2-7]{32}$/);
    expect(await count("session")).toBe(0);
    expect(await browser.userId()).toBeNull();
  });

  test("a workspace's two-factor rule and platform-admin's approval hold for these users", async () => {
    await db.prepare("DROP TABLE IF EXISTS pa_user_approvals").run();
    for (const table of ["mw_invites", "mw_members", "mw_workspaces"]) await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
    for (const sql of [workspaces1, workspaces2, workspaces3, approvals]) await applyMigration(db, sql);
    const browser = new Browser();
    await signIn(browser, provider);
    const id = await browser.userId();
    await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws', 'W', 'u-owner')").run();
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES ('ws', ?, 'member')").bind(id).run();
    const inWorkspace = () => browser.send("GET", "/api/in-workspace", { workspace: "ws" });
    expect((await inWorkspace()).status).toBe(200);
    await db.prepare("UPDATE mw_workspaces SET two_factor_rule = 'everyone' WHERE id = 'ws'").run();
    const covered = await inWorkspace();
    expect([covered.status, covered.json.code]).toEqual([403, "TWO_FACTOR_SETUP_REQUIRED"]);

    const waiting = await browser.send("GET", "/api/approved-only");
    expect([waiting.status, waiting.json.error.code]).toEqual([403, "USER_NOT_APPROVED"]);
    await db.prepare("UPDATE pa_user_approvals SET status = 'approved' WHERE user_id = ?").bind(id).run();
    expect((await browser.send("GET", "/api/approved-only")).status).toBe(200);
  });
});

describe("linked providers and the account's email", () => {
  const sent: Array<{ to: string; kind: string; text: string }> = [];
  const mailer = { send: async (_env: unknown, mail: (typeof sent)[number]) => (sent.push(mail), { status: "sent" }) };
  const withMail = new Hono<{ Bindings: AuthEnv }>();
  withMail.use("/api/*", sessionMiddleware as never);
  withMail.route("/api", createAuthRoutes({ mailer: mailer as never }) as never);
  const call = async (browser: Browser, path: string, body: unknown = {}, settings: AuthEnv = BOTH, to = withMail) => {
    const headers = { cookie: [...browser.jar].map(([k, v]) => `${k}=${v}`).join("; "), origin: ORIGIN, "content-type": "application/json" };
    return to.fetch(new Request(ORIGIN + path, { method: "POST", headers, body: JSON.stringify(body) }), settings);
  };
  /** A user signed up by an emailed code. */
  const emailUser = async () => {
    const browser = new Browser();
    await call(browser, "/api/auth/email-otp/send-verification-otp", { email: ADA, type: "sign-in" });
    const res = await call(browser, "/api/auth/sign-in/email-otp", { email: ADA, otp: /\d{6}/.exec(sent.at(-1)!.text)![0] });
    expect(res.status).toBe(200);
    for (const line of res.headers.getSetCookie()) browser.jar.set(...(line.split(";")[0]!.split(/=(.*)/s).slice(0, 2) as [string, string]));
    sent.length = 0;
    return browser;
  };
  const changeEmail = async (browser: Browser, newEmail = "ada@home.example") => {
    expect((await call(browser, "/api/auth/email-change/request", { newEmail })).status).toBe(200);
    const code = /\d{6}/.exec(sent.at(-1)!.text)![0];
    const res = await call(browser, "/api/auth/email-change/confirm", { newEmail, code });
    expect(res.status).toBe(200);
    return res.json();
  };
  const twoFactorFor = (id: string) =>
    db
      .prepare('INSERT INTO "two_factor" ("userId", "secret", "recoveryCodes", "lastUsedStep", "enabledAt", "createdAt") VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, "x", "", 0, new Date().toISOString(), new Date().toISOString())
      .run();
  /** The database, with `hook` run once right before the first statement that matches. */
  const holdBefore = (match: RegExp, hook: () => Promise<unknown>): AuthEnv => {
    let done = false;
    const passThrough = (target: any, key: string | symbol) => (typeof target[key] === "function" ? target[key].bind(target) : target[key]);
    const held = (statement: any): any =>
      new Proxy(statement, {
        get: (target, key) => {
          if (key === "bind") return (...values: unknown[]) => held(target.bind(...values));
          if (!["all", "run", "first", "raw"].includes(String(key))) return passThrough(target, key);
          return async (...args: unknown[]) => {
            if (!done) {
              done = true;
              await hook();
            }
            return target[key](...args);
          };
        },
      });
    const prepare = (sql: string) => (match.test(sql) ? held((db as any).prepare(sql)) : (db as any).prepare(sql));
    return { ...BOTH, DB: new Proxy(db as any, { get: (target, key) => (key === "prepare" ? prepare : passThrough(target, key)) }) };
  };
  const GOOGLE: AuthEnv = { ...BASE, GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "gs" };
  const google = async (claims: Claims = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const token = await idToken({
      iss: "https://accounts.google.com",
      aud: "g",
      sub: "g1",
      email: ADA,
      email_verified: true,
      name: "Ada",
      iat: now,
      exp: now + 600,
      ...claims,
    });
    const jwk = { ...((await crypto.subtle.exportKey("jwk", rsa.publicKey)) as object), kid: "k1", alg: "RS256", use: "sig" };
    vi.stubGlobal("fetch", async (input: Request | string | URL) =>
      String(input instanceof Request ? input.url : input).endsWith("/token")
        ? Response.json({ access_token: "at", token_type: "Bearer", expires_in: 3599, id_token: token })
        : Response.json({ keys: [jwk] }),
    );
    return token;
  };
  const googleIn = async (browser: Browser) => {
    const started = await browser.post("/api/auth/sign-in/social", { provider: "google", callbackURL: "/home", errorCallbackURL: "/" });
    return browser.send("GET", `/api/auth/callback/google?code=a&state=${new URL(started.json.url).searchParams.get("state")}`);
  };
  beforeEach(() => void (sent.length = 0));

  test("a link started before an email change is not finished after it", async () => {
    const browser = await emailUser();
    const waiting = await start(browser, "microsoft", "/api/auth/link-social");
    await changeEmail(browser);
    await stubProvider(await idToken(baseClaims("microsoft", waiting.searchParams.get("nonce")!)));
    const finish = () => browser.send("GET", `/api/auth/callback/microsoft?code=a&state=${waiting.searchParams.get("state")}`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(refused(await finish())).toBe("state_mismatch");
    // Even where a waiting link is still there, the user's email now decides, not the one it was started with.
    const again = await start(browser, "microsoft", "/api/auth/link-social");
    await db.prepare('UPDATE "verification" SET "value" = replace("value", ?, ?)').bind("ada@home.example", ADA).run();
    await stubProvider(await idToken(baseClaims("microsoft", again.searchParams.get("nonce")!)));
    expect(refused(await browser.send("GET", `/api/auth/callback/microsoft?code=a&state=${again.searchParams.get("state")}`))).toBe("email_does_not_match");
    expect(await count("account")).toBe(0);
  });

  test.each([
    ["account", false],
    ["session", true],
  ] as const)("a provider sign-in that is under way during an email change does not outlive it (before its %s is stored)", async (table, linkedBefore) => {
    const browser = await emailUser();
    if (linkedBefore) await signIn(new Browser(), "microsoft");
    let ran = false;
    const held = holdBefore(new RegExp(`insert into "${table}"`, "i"), async () => {
      ran = true;
      await changeEmail(browser);
    });
    const employer = new Browser(held);
    expect(refused(await signIn(employer, "microsoft"))).toBe(linkedBefore ? "unable_to_link_account" : "email_does_not_match");
    expect(ran).toBe(true);
    expect(await employer.userId()).toBeNull();
    expect([await count("account"), await count("session")]).toEqual([0, 1]);
  });

  test("a link under way during an email change is dropped, from the provider's page or with a posted token", async () => {
    for (const posted of [true, false]) {
      await db.prepare('DELETE FROM "user"').run();
      const browser = await emailUser();
      const held = holdBefore(/insert into "account"/i, () => changeEmail(browser));
      if (posted) {
        const token = await google();
        const res = await call(browser, "/api/auth/link-social", { provider: "google", idToken: { token } }, { ...GOOGLE, DB: held.DB });
        expect(res.status).toBe(417);
      } else {
        const waiting = await start(browser, "microsoft", "/api/auth/link-social");
        await stubProvider(await idToken(baseClaims("microsoft", waiting.searchParams.get("nonce")!)));
        const query = new URLSearchParams({ code: "a", state: waiting.searchParams.get("state")! });
        const headers = { cookie: [...browser.jar].map(([k, v]) => `${k}=${v}`).join("; ") };
        const res = await withMail.fetch(new Request(`${ORIGIN}/api/auth/callback/microsoft?${query}`, { headers, redirect: "manual" }), held);
        expect([res.status, res.headers.get("location")]).toEqual([302, "/?error=email_does_not_match"]);
      }
      expect(await count("account"), String(posted)).toBe(0);
      expect(sent.map((m) => m.kind)).not.toContain("sign-in-method-added");
    }
  });

  test("a second step that a provider's sign-in was asked for opens nothing once the provider is unlinked", async () => {
    for (const unlinked of [true, false]) {
      await db.prepare('DELETE FROM "user"').run();
      const browser = await emailUser();
      await signIn(new Browser(), "microsoft");
      await twoFactorFor((await browser.userId())!);
      const held = holdBefore(/"two_factor"/, async () => unlinked && (await db.prepare('DELETE FROM "account"').run()));
      const res = await signIn(new Browser(held), "microsoft");
      expect(res.location).toContain("#two-factor=");
      const waiting = await db.prepare(`SELECT count(*) AS n FROM "verification" WHERE "identifier" LIKE 'two-factor:%'`).first<{ n: number }>();
      expect(waiting!.n).toBe(unlinked ? 0 : 1);
    }
  });

  test("an account that cannot be checked after linking is not kept", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const browser = await emailUser();
    const failing = holdBefore(/NOT EXISTS/, () => Promise.reject(new Error("the check failed")));
    const link = (settings: AuthEnv) => google().then((token) => call(browser, "/api/auth/link-social", { provider: "google", idToken: { token } }, settings));
    expect((await link({ ...GOOGLE, DB: failing.DB })).status).toBe(417);
    expect(await count("account")).toBe(0);
    expect((await link(GOOGLE)).status).toBe(200);
    expect(sent.map((m) => m.kind)).toEqual(["sign-in-method-added"]);
  });

  test("when the clean-up after an email change fails, the answer and the email say so", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const browser = await emailUser();
    await signIn(new Browser(), "microsoft");
    await db.prepare(`CREATE TRIGGER stop_it BEFORE DELETE ON "account" BEGIN SELECT RAISE(ABORT, 'no'); END`).run();
    const failed = await changeEmail(browser);
    await db.prepare("DROP TRIGGER stop_it").run();
    expect(failed).toEqual({ ok: true, email: "ada@home.example", otherSessionsRevoked: false, providersUnlinked: false });
    expect(sent.at(-1)!.text).not.toMatch(/was signed out|was unlinked/);
    // The old mailbox may be someone else's by now: it is not told what still works.
    expect(sent.at(-1)!.text).not.toMatch(/session|provider/i);
    expect(await changeEmail(browser, "ada@third.example")).toMatchObject({ otherSessionsRevoked: true, providersUnlinked: true });
    expect(sent.at(-1)!.text).toMatch(/was signed out.*was unlinked/s);
  });

  test("linking with a posted ID token tells the user once, and needs their own session and email", async () => {
    const browser = await emailUser();
    const link = async (who: Browser, claims: Claims = {}) =>
      (await call(who, "/api/auth/link-social", { provider: "google", idToken: { token: await google(claims) } }, GOOGLE)).status;
    expect(await link(new Browser())).toBe(401);
    expect(await link(browser, { email: "else@example.com" })).toBe(401);
    expect(sent).toEqual([]);
    expect(await link(browser)).toBe(200);
    expect(await link(browser)).toBe(200);
    expect(await count("account")).toBe(1);
    expect(sent.map((m) => [m.to, m.kind])).toEqual([[ADA, "sign-in-method-added"]]);
  });

  test("with two-factor on, a posted ID token links only from a signed-in session", async () => {
    const browser = await emailUser();
    await twoFactorFor((await browser.userId())!);
    const token = await google();
    const first = await call(new Browser(), "/api/auth/sign-in/social", { provider: "google", idToken: { token } }, GOOGLE);
    expect(first.status).toBeGreaterThanOrEqual(400);
    expect(await count("account")).toBe(0);
    expect((await call(browser, "/api/auth/link-social", { provider: "google", idToken: { token } }, GOOGLE)).status).toBe(200);
    expect(await count("account")).toBe(1);
  });

  test("with two-factor on, a link is finished only while the session that started it lives", async () => {
    for (const ended of [false, true]) {
      await db.prepare('DELETE FROM "user"').run();
      const browser = await emailUser();
      await twoFactorFor((await browser.userId())!);
      const waiting = await start(browser, "microsoft", "/api/auth/link-social");
      if (ended) await db.prepare('DELETE FROM "session"').run();
      await stubProvider(await idToken(baseClaims("microsoft", waiting.searchParams.get("nonce")!)));
      const res = await browser.send("GET", `/api/auth/callback/microsoft?code=a&state=${waiting.searchParams.get("state")}`);
      expect([refused(res), await count("account")]).toEqual(ended ? ["unable_to_link_account", 0] : [null, 1]);
    }
  });

  test("the last way in stays unless the user can get in by email", async () => {
    const outbox = new Hono<{ Bindings: AuthEnv }>();
    outbox.route("/api", createAuthRoutes({ mailer: { ...mailer, readiness: () => ({ provider: "outbox", delivered: false }) } as never }) as never);
    const unlink = async (browser: Browser, to = withMail, settings = GOOGLE) => {
      const { id } = (await db.prepare(`SELECT "id" FROM "account" WHERE "providerId" = 'google'`).first<{ id: string }>())!;
      const res = await call(browser, "/api/auth/unlink-account", { accountId: id }, settings, to);
      return [res.status, ((await res.json()) as { code?: string }).code];
    };
    const last = [400, "FAILED_TO_UNLINK_LAST_ACCOUNT"];
    // An email nobody proved: a code sign-in to it is not certain to be this user's.
    await google({ email_verified: false });
    const browser = new Browser(GOOGLE);
    expect((await googleIn(browser)).location).toBe("/home");
    expect(await unlink(browser)).toEqual(last);
    expect((await googleIn(new Browser(GOOGLE))).location).toBe("/home");
    const id = (await browser.userId())!;
    const at = new Date().toISOString();
    // A passkey will do in place of a proven email.
    const google1 = (await db.prepare('SELECT * FROM "account"').first<Record<string, unknown>>())!;
    await db
      .prepare(
        'INSERT INTO "passkey" ("id", "publicKey", "userId", "credentialID", "counter", "deviceType", "backedUp", "createdAt") VALUES (?, ?, ?, ?, 0, ?, 0, ?)',
      )
      .bind("pk", "x", id, "x", "singleDevice", at)
      .run();
    expect(await unlink(browser)).toEqual([200, undefined]);
    await db.prepare('DELETE FROM "passkey"').run();
    const columns = Object.keys(google1);
    await db
      .prepare(`INSERT INTO "account" (${columns.map((name) => `"${name}"`).join()}) VALUES (${columns.map(() => "?").join()})`)
      .bind(...Object.values(google1))
      .run();
    // Another provider counts only while this app offers it.
    await db
      .prepare('INSERT INTO "account" ("id", "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)')
      .bind("ms", "ms", "microsoft", id, at, at)
      .run();
    expect(await unlink(browser)).toEqual(last);
    // A proven email, but no mail that arrives; then mail that does.
    await db.prepare('UPDATE "user" SET "emailVerified" = 1').run();
    expect(await unlink(browser, outbox)).toEqual(last);
    expect(await unlink(browser)).toEqual([200, undefined]);
    expect((await call(browser, "/api/auth/unlink-account", { accountId: "made-up" }, GOOGLE)).status).toBe(400);
  });

  test("a confirmed email change unlinks every provider but not the password; signing others out does not", async () => {
    const browser = new Browser();
    await signIn(browser, "microsoft");
    const id = await browser.userId();
    for (const other of ["github", "google", "credential"]) {
      const at = new Date().toISOString();
      await db
        .prepare('INSERT INTO "account" ("id", "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)')
        .bind(other, other, other, id, at, at)
        .run();
    }
    expect((await call(browser, "/api/auth/sessions/revoke-others")).status).toBe(200);
    expect(await count("account")).toBe(4);
    const newEmail = "ada@home.example";
    expect((await call(browser, "/api/auth/email-change/request", { newEmail })).status).toBe(200);
    const code = /\d{6}/.exec(sent.at(-1)!.text)![0];
    expect((await call(browser, "/api/auth/email-change/confirm", { newEmail, code })).status).toBe(200);
    expect((await accounts()).map((a) => a.providerId)).toEqual(["credential"]);
    expect(sent.at(-1)).toMatchObject({ to: ADA, kind: "email-changed", text: expect.stringContaining("unlinked") });
    // The old identity starts an account of its own.
    const employer = new Browser();
    await signIn(employer, "microsoft");
    expect(await employer.userId()).toBeTruthy();
    expect(await employer.userId()).not.toBe(id);
    expect(await browser.userId()).toBe(id);
  });

  test("the user is told of a provider added to their account, not of the one they signed up with; the last one can go", async () => {
    const viaMail = async (browser: Browser) => {
      const authorize = await start(browser, "microsoft");
      await stubProvider(await idToken(baseClaims("microsoft", authorize.searchParams.get("nonce")!)));
      const headers = { cookie: [...browser.jar].map(([k, v]) => `${k}=${v}`).join("; ") };
      const url = `${ORIGIN}/api/auth/callback/microsoft?code=a&state=${authorize.searchParams.get("state")}`;
      const res = await withMail.fetch(new Request(url, { headers, redirect: "manual" }), BOTH);
      expect(res.headers.get("location")).toBe("/home");
      for (const line of res.headers.getSetCookie()) browser.jar.set(...(line.split(";")[0]!.split(/=(.*)/s).slice(0, 2) as [string, string]));
    };
    await viaMail(new Browser());
    expect(sent).toEqual([]);
    await db.prepare('DELETE FROM "user"').run();
    await db.prepare('DELETE FROM "account"').run();
    await addUser("u-ada", ADA);
    const browser = new Browser();
    await viaMail(browser);
    expect(sent.map((m) => [m.to, m.kind])).toEqual([[ADA, "sign-in-method-added"]]);
    const { id } = (await db.prepare('SELECT "id" FROM "account"').first<{ id: string }>())!;
    expect((await call(browser, "/api/auth/unlink-account", { accountId: id })).status).toBe(200);
    expect(await count("account")).toBe(0);
  });
});

describe("where a sign-in returns to", () => {
  test("the whole answer to a refusal is the same whoever has the address, headers included", async () => {
    await addUser("u-ada", ADA);
    const ask = async (email: string) => {
      const browser = new Browser();
      const authorize = await start(browser, "microsoft");
      await stubProvider(await idToken({ ...baseClaims("microsoft", authorize.searchParams.get("nonce")!), xms_edov: undefined, email }));
      const headers = { cookie: [...browser.jar].map(([k, v]) => `${k}=${v}`).join("; ") };
      const url = `${ORIGIN}/api/auth/callback/microsoft?code=a&state=${authorize.searchParams.get("state")}`;
      const res = await app.fetch(new Request(url, { headers, redirect: "manual" }), BOTH);
      return { status: res.status, headers: [...res.headers], body: await res.text() };
    };
    expect(await ask(ADA)).toEqual(await ask("nobody@example.com"));
  });

  test("a return address that could be read as another site is refused at the start, wherever one is taken", async () => {
    for (const address of ["/.//evil.example", "/%2e//evil.example", "/a/..//evil.example", "/.//evil.example?error=email_not_verified"]) {
      for (const name of ["callbackURL", "errorCallbackURL", "newUserCallbackURL"]) {
        const browser = new Browser();
        const res = await browser.post("/api/auth/sign-in/social", { provider: "microsoft", callbackURL: "/home", [name]: address });
        expect([res.status, res.json.error?.code], `${name} ${address}`).toEqual([400, "VALIDATION_ERROR"]);
      }
      const others: Array<[string, unknown]> = [
        ["link-social", { provider: "microsoft", callbackURL: address }],
        ["sign-in/magic-link", { email: ADA, callbackURL: address }],
        ["request-password-reset", { email: ADA, redirectTo: address }],
      ];
      const paid = createAuthRoutes({ authProfile: "paid" });
      for (const [path, body] of others) {
        const request = new Request(`${ORIGIN}/auth/${path}`, {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        expect((await paid.fetch(request, BOTH)).status, path).toBe(400);
      }
      const query = new URLSearchParams({ token: "x", callbackURL: address });
      for (const path of ["magic-link/verify", "verify-email"]) expect((await new Browser().send("GET", `/api/auth/${path}?${query}`)).status, path).toBe(400);
    }
    expect((await new Browser().post("/api/auth/sign-in/social", { provider: "microsoft", callbackURL: "/", x: "x".repeat(70_000) })).status).toBe(413);
    for (const fine of ["/home", "/a//b", "/?next=//x", `${ORIGIN}//a`]) {
      const res = await new Browser().post("/api/auth/sign-in/social", { provider: "microsoft", callbackURL: fine });
      expect(res.status, fine).toBe(200);
    }
  });

  test("a refusal is the same whoever has the address, with an error of the page's own in the return address too", async () => {
    await addUser("u-ada", ADA);
    const ask = async (email: string, errorCallbackURL: string) => {
      const browser = new Browser();
      const started = await browser.post("/api/auth/sign-in/social", { provider: "microsoft", callbackURL: "/", errorCallbackURL });
      const authorize = new URL(started.json.url);
      await stubProvider(await idToken({ ...baseClaims("microsoft", authorize.searchParams.get("nonce")!), xms_edov: undefined, email }));
      return (await browser.send("GET", `/api/auth/callback/microsoft?code=a&state=${authorize.searchParams.get("state")}`)).location;
    };
    for (const address of ["/?error=x", "/?error=x&error=y#z", `${ORIGIN}/in?error=x`]) {
      const known = await ask(ADA, address);
      expect(known).toBe(await ask("nobody@example.com", address));
      expect(new URL(known, ORIGIN).searchParams.getAll("error")).toEqual(["email_not_verified"]);
    }
  });

  test("a refusal's address never starts with two slashes", () => {
    for (const from of ["//evil.example/?error=account_not_linked", "/.//evil.example?error=account_not_linked"]) {
      expect(new URL(sameRefusal(from, ORIGIN), ORIGIN).origin, from).toBe(ORIGIN);
    }
  });
});

describe("microsoft: what counts as verified", () => {
  test("an email a tenant administrator made up is refused, whatever other claims say", async () => {
    await addUser("u-ada", ADA);
    const forged: Claims[] = [
      { xms_edov: false },
      { xms_edov: "0" },
      { xms_edov: undefined, email_verified: true },
      { xms_edov: undefined, verified_primary_email: [ADA], verified_secondary_email: [ADA] },
      { xms_edov: undefined, preferred_username: ADA, upn: ADA },
      { xms_edov: undefined, tid: CONSUMERS, iss: `https://login.microsoftonline.com/${CONSUMERS}/v2.0` },
    ];
    forged.push({ acct: 1 }, { acct: "1" }); // a guest
    const anyone = { ...BOTH, MICROSOFT_TENANT_ID: "common" };
    for (const claims of forged) expect(refused(await signIn(new Browser(anyone), "microsoft", { claims })), JSON.stringify(claims)).toBe("email_not_verified");
    // Claims mapping can add any claim, xms_edov too, but only to tokens signed with the tenant's own key.
    expect(refused(await signIn(new Browser(), "microsoft", { claims: { xms_edov: true }, key: tenantOwnKey }))).toBe("unable_to_get_user_info");
    expect([await count("account"), await count("session")]).toEqual([0, 0]);
  });

  test("a key signs only for the issuer Microsoft publishes it for, and the tenant is a GUID", async () => {
    for (const issuer of [`https://login.microsoftonline.com/${CONSUMERS}/v2.0`, undefined]) {
      keyIssuer = issuer;
      expect(refused(await signIn(new Browser(), "microsoft")), String(issuer)).toBe("unable_to_get_user_info");
    }
    keyIssuer = "https://login.microsoftonline.com/{tenantid}/v2.0";
    const claims = { tid: "contoso", iss: "https://login.microsoftonline.com/contoso/v2.0" };
    expect(refused(await signIn(new Browser(), "microsoft", { claims }))).toBe("unable_to_get_user_info");
  });

  test("the same object id in another tenant is another user, and the issuer must be the token's own tenant", async () => {
    const browser = new Browser();
    await signIn(browser, "microsoft");
    const other = new Browser();
    const claims = { tid: OTHER_TENANT, iss: `https://login.microsoftonline.com/${OTHER_TENANT}/v2.0`, email: "x@other.example" };
    await signIn(other, "microsoft", { claims });
    expect(await other.userId()).toBeTruthy();
    expect(await other.userId()).not.toBe(await browser.userId());
    expect(refused(await signIn(new Browser(), "microsoft", { claims: { tid: OTHER_TENANT } }))).toBe("unable_to_get_user_info");
  });

  test("a single tenant, `organizations` and `consumers` keep the others out", async () => {
    const as = (tenant: string, tid: string) =>
      signIn(new Browser({ ...BOTH, MICROSOFT_TENANT_ID: tenant }), "microsoft", { claims: { tid, iss: `https://login.microsoftonline.com/${tid}/v2.0` } });
    expect((await as(TENANT.toUpperCase(), TENANT)).location).toBe("/home");
    expect(refused(await as(TENANT, OTHER_TENANT))).toBe("unable_to_get_user_info");
    expect(refused(await as("organizations", CONSUMERS))).toBe("unable_to_get_user_info");
    expect(refused(await as("consumers", TENANT))).toBe("unable_to_get_user_info");
  });

  test("asks only for the identity, with PKCE and a nonce", async () => {
    const url = await start(new Browser(), "microsoft");
    expect(url.origin + url.pathname).toBe("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize");
    expect(url.searchParams.get("scope")).toBe("openid profile email");
    expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/microsoft`);
    expect(url.searchParams.get("nonce")).toHaveLength(32);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });
});

describe("apple: the form post, the name and the client secret", () => {
  test("the name comes with the first sign-in only, and a relay address signs up like any other", async () => {
    const relay = "x7f@privaterelay.appleid.com";
    const browser = new Browser();
    await signIn(browser, "apple", {
      claims: { email: relay, is_private_email: "true" },
      user: { name: { firstName: "Ada", lastName: "Love\u0007lace" }, email: "spoof@example.com" },
    });
    await signIn(new Browser(), "apple", { claims: { email: relay } });
    await signIn(new Browser(), "apple", { claims: { email: relay }, user: { name: { firstName: "Mallory" } } });
    expect((await db.prepare('SELECT "name", "email", "emailVerified" FROM "user"').all()).results).toEqual([
      { name: "Ada Love lace", email: relay, emailVerified: 1 },
    ]);
    expect([...browser.jar.keys()].filter((name) => name.includes("apple-name"))).toEqual([]);
  });

  test("a name in the callback's address is not read, and a broken name cookie is no name", async () => {
    const browser = new Browser();
    const authorize = await start(browser, "apple");
    await stubProvider(await idToken(baseClaims("apple", authorize.searchParams.get("nonce")!)));
    browser.jar.set("core-auth.apple-name", "%");
    const user = encodeURIComponent(JSON.stringify({ name: { firstName: "Mallory" } }));
    const res = await browser.send("GET", `/api/auth/callback/apple?code=abc&state=${authorize.searchParams.get("state")}&user=${user}`);
    expect(res.location).toBe("/home");
    expect((await db.prepare('SELECT "name" FROM "user"').first<{ name: string }>())?.name).not.toContain("Mallory");
  });

  test("names in odd shapes fit in the cookie, and a cookie planted before the sign-in is only a label", async () => {
    for (const [n, char] of ["\u0939", "\u{1F600}", '"', "\\", ";,\r\n"].entries()) {
      const user = { name: { firstName: char.repeat(300), lastName: `x${char.repeat(300)}` } };
      const body = new URLSearchParams({ code: "c", state: "s", user: JSON.stringify(user) }).toString();
      const headers = { "content-type": "application/x-www-form-urlencoded" };
      const posted = await app.fetch(new Request(`${ORIGIN}/api/auth/callback/apple`, { method: "POST", body, headers }), BOTH);
      expect(posted.headers.getSetCookie()[0]!.length, char).toBeLessThan(4096);
      expect((await signIn(new Browser(), "apple", { user, claims: { sub: `s${n}`, email: `u${n}@example.com` } })).location, char).toBe("/home");
    }
    for (const planted of ["null", "5", '{"name":null}', '{"name":["a"]}', '{"email":"evil@example.com","name":{"firstName":"<b>x</b>"}}']) {
      await db.prepare('DELETE FROM "user"').run();
      const browser = new Browser();
      const authorize = await start(browser, "apple");
      await stubProvider(await idToken(baseClaims("apple", authorize.searchParams.get("nonce")!)));
      browser.jar.set("core-auth.apple-name", encodeURIComponent(planted));
      expect((await browser.send("GET", `/api/auth/callback/apple?code=a&state=${authorize.searchParams.get("state")}`)).location, planted).toBe("/home");
      expect((await db.prepare('SELECT "email" FROM "user"').first<{ email: string }>())!.email, planted).toBe(ADA);
      expect([...browser.jar.keys()].filter((name) => name.includes("apple"))).toEqual([]);
    }
  });

  test("the post only becomes a visit: no token, email or name in its address, the name in a cookie for that visit, the body bounded", async () => {
    const browser = new Browser();
    const post = (body: string) =>
      browser.send("POST", "/api/auth/callback/apple?next=https://evil.example", {
        body,
        type: "application/x-www-form-urlencoded",
        crossSite: "https://appleid.apple.com",
      });
    const res = await post(
      new URLSearchParams({ code: "c", state: "s", id_token: "tok", user: JSON.stringify({ name: { firstName: "A" }, email: ADA }) }).toString(),
    );
    expect(res.status).toBe(303);
    expect(res.location).toBe("/api/auth/callback/apple?code=c&state=s");
    expect([...browser.jar]).toEqual([["core-auth.apple-name", encodeURIComponent('{"name":{"firstName":"A","lastName":""}}')]]);
    // The next post has no name: an earlier one does not stay.
    expect((await post("user=not-json&state=s")).location).toBe("/api/auth/callback/apple?state=s");
    expect(browser.jar.size).toBe(0);
    expect((await post(`code=${"x".repeat(20_000)}`)).status).toBe(400);
    // Without a length: reading stops soon after the limit.
    let pulled = 0;
    const endless = new ReadableStream({
      pull(controller) {
        if (pulled > 20_000_000) return controller.close();
        pulled += 65_536;
        controller.enqueue(new Uint8Array(65_536).fill(97));
      },
    });
    const headers = { "content-type": "application/x-www-form-urlencoded" };
    expect((await app.fetch(new Request(`${ORIGIN}/api/auth/callback/apple`, { method: "POST", body: endless, headers }), BOTH)).status).toBe(400);
    expect(pulled).toBeLessThan(1_000_000);
  });

  test("the CSRF guard still refuses a cross-site post that carries a session, on this address and others", async () => {
    for (const path of ["/api/auth/callback/apple", "/api/auth/sign-out"]) {
      const headers = { origin: "https://appleid.apple.com", cookie: "better-auth.session_token=x", "content-type": "application/x-www-form-urlencoded" };
      const res = await app.fetch(new Request(ORIGIN + path, { method: "POST", headers, body: "code=c&state=s" }), BOTH);
      expect([res.status, ((await res.json()) as any).error.code], path).toEqual([403, "CSRF_ORIGIN_MISMATCH"]);
    }
  });

  test("the client secret is signed for each use with the app's key, for five minutes, and never logged", async () => {
    const logs = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level));
    await signIn(new Browser(), "apple");
    const secret = tokenRequests[0]!.get("client_secret")!;
    const [head, body, signature] = secret.split(".") as [string, string, string];
    const bytes = (part: string) => Uint8Array.from(atob(part.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const parse = (part: string) => JSON.parse(new TextDecoder().decode(bytes(part)));
    expect(parse(head)).toEqual({ alg: "ES256", kid: "KEY1234567" });
    const claims = parse(body);
    expect(claims).toMatchObject({ iss: "TEAM123456", aud: "https://appleid.apple.com", sub: "com.example.web" });
    expect(claims.exp - claims.iat).toBe(300);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, p256.publicKey, bytes(signature), new TextEncoder().encode(`${head}.${body}`))).toBe(
      true,
    );
    // A key that reads as one but does not import: refused, and nothing of it in the log.
    const zeroed = Uint8Array.from(atob(pkcs8), (char) => char.charCodeAt(0)).fill(0, 36, 68);
    const broken = `-----BEGIN PRIVATE KEY-----${btoa(String.fromCharCode(...zeroed))}-----END PRIVATE KEY-----`;
    const res = await signIn(new Browser({ ...BOTH, APPLE_PRIVATE_KEY: broken }), "apple");
    expect(refused(res)).toBe("invalid_code");
    const lines = logs.flatMap((log) => log.mock.calls.flat().map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : JSON.stringify(x)))).join("\n");
    for (const leak of [secret, signature, pkcs8.slice(0, 40)]) expect(lines).not.toContain(leak);
  });

  test("the key is found after a note that names its marker lines", async () => {
    for (const note of ["END PRIVATE KEY\n", "paste from BEGIN PRIVATE KEY on\n"]) {
      expect((await new Browser({ ...BASE, ...APPLE, APPLE_PRIVATE_KEY: note + P8 }).send("GET", "/api/auth/methods")).json.social).toEqual(["apple"]);
    }
  });

  test("the key may be pasted without its line breaks, or with them written as \\n", async () => {
    for (const privateKey of [P8.replace(/\n/g, ""), P8.replace(/\n/g, "\\n"), P8.replace(/\n/g, "\r\n")]) {
      const settings = configuredSocialProviders({ ...BOTH, APPLE_PRIVATE_KEY: privateKey }).apple!;
      expect((await appleClientSecret(settings)).split(".")).toHaveLength(3);
    }
  });
});
