import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyMigration, createHttpGuard } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import migration1 from "../migrations/0001_core_auth.sql?raw";
import migration2 from "../migrations/0002_passkeys.sql?raw";
import migration3 from "../migrations/0003_two_factor.sql?raw";
import { configuredSocialProviders, createAuthRoutes, sessionMiddleware } from "../src/index.ts";
import type { AuthEnv } from "../src/index.ts";
import { appleClientSecret } from "../src/social-sign-in.ts";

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

beforeEach(async () => {
  for (const table of ["two_factor", "passkey", "verification", "account", "session", "user"]) await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
  for (const sql of [migration1, migration2, migration3]) await applyMigration(db, sql);
});
afterEach(() => {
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
  async send(method: string, path: string, options: { body?: string; type?: string; crossSite?: string } = {}) {
    const headers = new Headers();
    if (this.jar.size > 0 && !(options.crossSite && method !== "GET")) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    if (method !== "GET") headers.set("origin", options.crossSite ?? ORIGIN);
    if (options.crossSite) {
      headers.set("sec-fetch-site", "cross-site");
      headers.set("sec-fetch-mode", "navigate");
    }
    if (options.type) headers.set("content-type", options.type);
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

async function stubProvider(token: string) {
  const jwk = { ...((await crypto.subtle.exportKey("jwk", rsa.publicKey)) as object), kid: "k1", alg: "RS256", use: "sig" };
  tokenRequests = [];
  vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (/\/(oauth2\/v2\.0|auth)\/token$/.test(url.pathname)) {
      tokenRequests.push(new URLSearchParams(input instanceof Request ? await input.text() : String(init?.body)));
      return Response.json({ access_token: "at", token_type: "Bearer", expires_in: 3599, id_token: token });
    }
    if (/\/(discovery\/v2\.0|auth)\/keys$/.test(url.pathname)) return Response.json({ keys: [jwk] });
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
    expect(await social({ ...APPLE, APPLE_PRIVATE_KEY: "s3cret-not-a-key" })).toEqual([]);
    const lines = log.mock.calls.flat().join("\n");
    for (const name of ["MICROSOFT_CLIENT_SECRET", "MICROSOFT_TENANT_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY"]) expect(lines).toContain(name);
    expect(lines).not.toContain("s3cret");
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
    expect(refused(res)).toBe("account_not_linked");
    expect(await other.userId()).toBeNull();
  });

  test("an unverified email neither joins an account nor starts one", async () => {
    await addUser("u-ada", ADA);
    const browser = new Browser();
    expect(refused(await signIn(browser, provider, { claims: unverified[provider] }))).toBe("account_not_linked");
    expect(refused(await signIn(browser, provider, { claims: { ...unverified[provider], email: "new@example.com" } }))).toBe("email_not_verified");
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

  test("a user with two-factor on gets the challenge, not a session", async () => {
    await addUser("u-ada", ADA);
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
    for (const claims of forged) expect(refused(await signIn(new Browser(), "microsoft", { claims })), JSON.stringify(claims)).toBe("account_not_linked");
    // Claims mapping can add any claim, xms_edov too, but only to tokens signed with the tenant's own key.
    expect(refused(await signIn(new Browser(), "microsoft", { claims: { xms_edov: true }, key: tenantOwnKey }))).toBe("unable_to_get_user_info");
    expect([await count("account"), await count("session")]).toEqual([0, 0]);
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
    expect(url.origin + url.pathname).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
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
  });

  test("the post only becomes a visit: no cookie set, no token or email passed on, the body bounded", async () => {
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
    expect(res.location).toMatch(/^\/api\/auth\/callback\/apple\?code=c&state=s&user=/);
    expect(res.location).not.toMatch(/tok|ada|evil/);
    expect((await post("user=not-json&state=s")).location).toBe("/api/auth/callback/apple?state=s");
    expect((await post(`code=${"x".repeat(20_000)}`)).status).toBe(400);
    expect(browser.jar.size).toBe(0);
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
    const broken = `-----BEGIN PRIVATE KEY-----${pkcs8.slice(0, 80)}-----END PRIVATE KEY-----`;
    const res = await signIn(new Browser({ ...BOTH, APPLE_PRIVATE_KEY: broken }), "apple");
    expect(refused(res)).toBe("invalid_code");
    const lines = logs.flatMap((log) => log.mock.calls.flat().map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : JSON.stringify(x)))).join("\n");
    for (const leak of [secret, signature, pkcs8.slice(0, 40)]) expect(lines).not.toContain(leak);
  });

  test("the key may be pasted without its line breaks, or with them written as \\n", async () => {
    for (const privateKey of [P8.replace(/\n/g, ""), P8.replace(/\n/g, "\\n"), P8.replace(/\n/g, "\r\n")]) {
      const settings = configuredSocialProviders({ ...BOTH, APPLE_PRIVATE_KEY: privateKey }).apple!;
      expect((await appleClientSecret(settings)).split(".")).toHaveLength(3);
    }
  });
});
