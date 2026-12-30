import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration, sha256HexString } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import migration1 from "../migrations/0001_core_auth.sql?raw";
import migration2 from "../migrations/0002_passkeys.sql?raw";
import migration3 from "../migrations/0003_two_factor.sql?raw";
import migration4 from "../migrations/0004_one_account_per_provider_identity.sql?raw";
import { endAccessStatements } from "../src/end-access.ts";
import { createAuthRoutes, providerAccessToken, sessionMiddleware } from "../src/index.ts";
import type { AuthEnv, ProviderTokenOptions } from "../src/index.ts";

// Story 14.21: GitHub and Google sign-in. No provider token is kept unless the app asks, one provider account is one user,
// and what a client may ask for. Fixture answers and keys made here: nothing calls GitHub or Google.

const db = env.DB as unknown as D1Like;
const ORIGIN = "https://app.example.test";
const ADA = "ada@example.com";
type Provider = "github" | "google";

const ENV: AuthEnv = {
  DB: db,
  BETTER_AUTH_SECRET: "test-better-auth-secret-key-0123456789abcdef",
  GITHUB_CLIENT_ID: "gh",
  GITHUB_CLIENT_SECRET: "gh-secret",
  GOOGLE_CLIENT_ID: "g",
  GOOGLE_CLIENT_SECRET: "g-secret",
};
const BOTH_KEPT: ProviderTokenOptions = {
  github: { scopes: ["repo"] },
  google: { scopes: ["https://www.googleapis.com/auth/calendar.readonly"], offline: true },
};

const sent: Array<{ to: string; kind: string; text: string }> = [];
const mailer = { send: async (_env: unknown, mail: (typeof sent)[number]) => (sent.push(mail), { status: "sent" }) };
function appWith(providerTokens?: ProviderTokenOptions) {
  const app = new Hono<{ Bindings: AuthEnv }>();
  app.use("/api/*", sessionMiddleware as never);
  app.route("/api", createAuthRoutes({ mailer: mailer as never, ...(providerTokens ? { providerTokens } : {}) }) as never);
  return app;
}
type App = ReturnType<typeof appWith>;
const plain = appWith();
const keeping = appWith(BOTH_KEPT);

class Browser {
  jar = new Map<string, string>();
  async send(method: "GET" | "POST", path: string, body?: unknown, app: App = plain, settings: AuthEnv = ENV) {
    const headers = new Headers({
      cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "),
      ...(method === "POST" ? { origin: ORIGIN, "content-type": "application/json" } : {}),
    });
    const res = await app.fetch(new Request(ORIGIN + path, { method, headers, redirect: "manual", ...(body ? { body: JSON.stringify(body) } : {}) }), settings);
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(";")[0]!.split(/=(.*)/s) as [string, string];
      if (value) this.jar.set(name, value);
      else this.jar.delete(name);
    }
    const text = await res.text();
    return { status: res.status, text, json: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : null, location: res.headers.get("location") };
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
const rsa = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" } as never,
  true,
  ["sign", "verify"],
)) as unknown as Record<"privateKey" | "publicKey", Parameters<typeof crypto.subtle.sign>[1]>;
async function googleToken(claims: Record<string, unknown> = {}): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const payload = { iss: "https://accounts.google.com", aud: "g", sub: "g1", email: ADA, email_verified: true, name: "Ada", iat, exp: iat + 600, ...claims };
  const signed = `${b64url(JSON.stringify({ alg: "RS256", kid: "k1" }))}.${b64url(JSON.stringify(payload))}`;
  return `${signed}.${b64url(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", rsa.privateKey, new TextEncoder().encode(signed))))}`;
}

let expiresIn = 3600;
beforeEach(async () => {
  sent.length = 0;
  expiresIn = 3600;
  for (const table of ["two_factor", "passkey", "verification", "account", "session", "user"]) await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
  for (const sql of [migration1, migration2, migration3, migration4]) await applyMigration(db, sql);
  const jwk = { ...((await crypto.subtle.exportKey("jwk", rsa.publicKey)) as object), kid: "k1", alg: "RS256", use: "sig" };
  vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("github.com/login/oauth/access_token"))
      return Response.json({ access_token: "gho_clear", token_type: "bearer", scope: "user:email,repo" });
    if (url.endsWith("api.github.com/user")) return Response.json({ id: 4242, login: "ada", name: "Ada", email: ADA });
    if (url.endsWith("api.github.com/user/emails")) return Response.json([{ email: ADA, primary: true, verified: true }]);
    if (url.includes("googleapis.com/oauth2/v3/certs")) return Response.json({ keys: [jwk] });
    if (url.includes("oauth2.googleapis.com/token")) {
      const refresh = String(input instanceof Request ? await input.text() : init?.body).includes("grant_type=refresh_token");
      return Response.json({
        access_token: refresh ? "ya29.second" : "ya29.clear",
        refresh_token: "1//clear",
        token_type: "Bearer",
        expires_in: refresh ? 3600 : expiresIn,
        id_token: await googleToken(),
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
});
afterEach(() => vi.unstubAllGlobals());

async function start(browser: Browser, provider: Provider, more: object = {}, app: App = plain, path = "/api/auth/sign-in/social") {
  const res = await browser.send("POST", path, { provider, callbackURL: "/home", errorCallbackURL: "/", ...more }, app);
  expect(res.status, res.text).toBe(200);
  return new URL(res.json.url);
}
const finish = (browser: Browser, provider: Provider, authorize: URL, app: App = plain, settings: AuthEnv = ENV) =>
  browser.send("GET", `/api/auth/callback/${provider}?code=abc&state=${authorize.searchParams.get("state")}`, undefined, app, settings);
const signIn = async (browser: Browser, provider: Provider, app: App = plain) => finish(browser, provider, await start(browser, provider, {}, app), app);

interface AccountRow {
  id: string;
  userId: string;
  providerId: string;
  accountId: string;
  accessToken: string | null;
  refreshToken: string | null;
  idToken: string | null;
  accessTokenExpiresAt: string | null;
  scope: string | null;
}
const accounts = async () => (await db.prepare('SELECT * FROM "account" ORDER BY rowid').all<AccountRow>()).results!;
const count = async (table: string) => (await db.prepare(`SELECT count(*) AS n FROM "${table}"`).first<{ n: number }>())!.n;
async function addUser(id: string, email: string) {
  await db
    .prepare(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?1, ?1, ?2, 1, '2026', '2026')`)
    .bind(id, email)
    .run();
}
const addAccount = (id: string, userId: string, accountId = "4242", providerId = "github", extra = "") =>
  db
    .prepare(
      `INSERT INTO "account" ("id", "userId", "accountId", "providerId", "accessToken", "refreshToken", "idToken", "scope", "password", "createdAt", "updatedAt") VALUES (?1, ?2, ?3, ?4, 'gho_old', 'r', 'i', 'user:email', ?5, '2026', '2026')`,
    )
    .bind(id, userId, accountId, providerId, extra || null)
    .run();

/** The database, with `hook` awaited before each statement that matches. */
function holding(match: RegExp, hook: () => Promise<unknown>): AuthEnv {
  const passThrough = (target: any, key: string | symbol) => (typeof target[key] === "function" ? target[key].bind(target) : target[key]);
  const held = (statement: any): any =>
    new Proxy(statement, {
      get: (target, key) => {
        if (key === "bind") return (...values: unknown[]) => held(target.bind(...values));
        if (!["all", "run", "first", "raw"].includes(String(key))) return passThrough(target, key);
        return async (...args: unknown[]) => (await hook(), target[key](...args));
      },
    });
  const prepare = (sql: string) => (match.test(sql) ? held((db as any).prepare(sql)) : (db as any).prepare(sql));
  return { ...ENV, DB: new Proxy(db as any, { get: (target, key) => (key === "prepare" ? prepare : passThrough(target, key)) }) };
}
/** Lets nobody through until `n` have arrived. */
function meeting(n: number) {
  let release = () => {};
  const all = new Promise<void>((resolve) => (release = resolve));
  return async () => {
    if (--n <= 0) release();
    await all;
  };
}

describe("provider tokens", () => {
  test.each(["github", "google"] as const)("a %s sign-in stores none, the first time and later, and no endpoint hands one out", async (provider) => {
    const browser = new Browser();
    for (let visit = 0; visit < 2; visit++) {
      expect((await signIn(browser, provider)).location).toBe("/home");
      expect(await accounts()).toMatchObject([{ providerId: provider, accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null }]);
      // As a release before this one left it. No random id has a dash or an underscore, so none looks like one of these.
      await db.prepare(`UPDATE "account" SET "accessToken" = 'gho_old', "refreshToken" = 'old-refresh', "idToken" = 'old-id'`).run();
    }
    const [{ id }] = (await accounts()) as [AccountRow];
    for (const app of [plain, keeping]) {
      expect((await browser.send("POST", "/api/auth/get-access-token", { accountId: id }, app)).status).toBe(404);
      expect((await browser.send("POST", "/api/auth//get-access-token/", { accountId: id }, app)).status).toBe(404);
      expect((await browser.send("POST", "/api/auth/refresh-token", { accountId: id }, app)).status).toBe(404);
      expect((await browser.send("GET", `/api/auth/account-info?accountId=${id}`, undefined, app)).status).toBe(404);
      expect((await browser.send("GET", "/api/auth/list-accounts", undefined, app)).text).not.toMatch(/gho_|old-|token"/i);
    }
    expect(await providerAccessToken(ENV, {}, (await browser.userId())!, provider)).toBeNull();
  });

  test("tokens a client posts with an ID token are not stored either, signing in or linking", async () => {
    const browser = new Browser();
    const idToken = { token: await googleToken(), accessToken: "posted", refreshToken: "posted" };
    expect((await browser.send("POST", "/api/auth/sign-in/social", { provider: "google", idToken })).status).toBe(200);
    expect((await browser.send("POST", "/api/auth/link-social", { provider: "google", idToken })).status).toBe(200);
    expect(await accounts()).toMatchObject([{ accessToken: null, refreshToken: null, idToken: null }]);
  });

  test("a client adds no scope and no offline access; how the provider's page looks is still its own", async () => {
    const more = { scopes: ["repo", "https://mail.google.com/"], additionalParams: { access_type: "offline", prompt: "select_account" } };
    await addUser("u1", ADA);
    const browser = new Browser();
    expect((await signIn(browser, "google")).location).toBe("/home");
    for (const path of ["/api/auth/sign-in/social", "/api/auth/link-social"]) {
      const github = (await start(browser, "github", more, plain, path)).searchParams;
      expect(github.get("scope")!.split(/[ ,]/).sort()).toEqual(["read:user", "user:email"]);
      const google = (await start(browser, "google", more, plain, path)).searchParams;
      expect(google.get("scope")!.split(" ").sort()).toEqual(["email", "openid", "profile"]);
      expect([google.get("access_type"), google.get("prompt")]).toEqual([null, "select_account"]);
    }
  });

  test("an app that asks for them has them encrypted, with its own scopes, and reads them on the server", async () => {
    const browser = new Browser();
    const authorize = await start(browser, "google", { scopes: ["https://mail.google.com/"] }, keeping);
    expect(authorize.searchParams.get("scope")).toContain("calendar.readonly");
    expect(authorize.searchParams.get("scope")).not.toContain("mail.google.com");
    expect([authorize.searchParams.get("access_type"), authorize.searchParams.get("prompt")]).toEqual(["offline", "consent"]);
    expect((await finish(browser, "google", authorize, keeping)).location).toBe("/home");
    const userId = (await browser.userId())!;
    const [row] = (await accounts()) as [AccountRow];
    expect(row.idToken).toBeNull();
    expect(row.accessToken).toBeTruthy();
    expect(row.refreshToken).toBeTruthy();
    expect(JSON.stringify(row)).not.toMatch(/ya29\.|1\/\/clear/);
    expect((await providerAccessToken(ENV, BOTH_KEPT, userId, "google"))?.accessToken).toBe("ya29.clear");
    expect(await providerAccessToken(ENV, BOTH_KEPT, "someone-else", "google")).toBeNull();
    expect(await providerAccessToken(ENV, BOTH_KEPT, userId, "github")).toBeNull();
    // A key that no longer opens it: no token, and no error.
    expect(await providerAccessToken({ ...ENV, BETTER_AUTH_SECRET: "another-secret-key-0123456789abcdefghij" }, BOTH_KEPT, userId, "google")).toBeNull();

    // Google fails once: asked again.
    await db.prepare(`UPDATE "account" SET "accessTokenExpiresAt" = '2020-01-01T00:00:00.000Z'`).run();
    const answers = globalThis.fetch;
    let failed = 0;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => (failed++ === 0 ? new Response("busy", { status: 503 }) : answers(...args)));
    expect((await providerAccessToken(ENV, BOTH_KEPT, userId, "google"))?.accessToken).toBe("ya29.second");
    vi.stubGlobal("fetch", answers);

    // Run out: refreshed, and stored encrypted again, still without the ID token that came with it.
    await db.prepare(`UPDATE "account" SET "accessTokenExpiresAt" = '2020-01-01T00:00:00.000Z'`).run();
    expect((await providerAccessToken(ENV, BOTH_KEPT, userId, "google"))?.accessToken).toBe("ya29.second");
    const [refreshed] = (await accounts()) as [AccountRow];
    expect(refreshed.idToken).toBeNull();
    expect(JSON.stringify(refreshed)).not.toMatch(/ya29\.|1\/\/clear/);
    // Run out with nothing to refresh it.
    await db.prepare(`UPDATE "account" SET "accessTokenExpiresAt" = '2020-01-01T00:00:00.000Z', "refreshToken" = NULL`).run();
    expect(await providerAccessToken(ENV, BOTH_KEPT, userId, "google")).toBeNull();
  });

  test("a token that a client posts is not taken for the provider's, and does not replace one", async () => {
    const browser = new Browser();
    const idToken = { token: await googleToken(), accessToken: "posted", refreshToken: "posted" };
    const post = async (path: string) => expect((await browser.send("POST", path, { provider: "google", idToken }, keeping)).status).toBe(200);
    await post("/api/auth/sign-in/social");
    await post("/api/auth/link-social");
    expect(await accounts()).toMatchObject([{ accessToken: null, refreshToken: null, idToken: null }]);
    await signIn(browser, "google", keeping);
    await post("/api/auth/sign-in/social");
    await post("/api/auth/link-social");
    expect((await providerAccessToken(ENV, BOTH_KEPT, (await browser.userId())!, "google"))?.accessToken).toBe("ya29.clear");
    expect((await accounts())[0]!.idToken).toBeNull();
  });

  test("with offline access the consent page is not a client's to skip", async () => {
    const url = await start(new Browser(), "google", { additionalParams: { prompt: "none" } }, keeping);
    expect(url.searchParams.get("prompt")).toBe("consent");
  });

  test("keeping one provider's tokens does not keep the other's", async () => {
    const app = appWith({ github: { scopes: ["repo"] } });
    const browser = new Browser();
    await signIn(browser, "github", app);
    await signIn(browser, "google", app);
    expect((await accounts()).map((row) => [row.providerId, row.accessToken === null])).toEqual([
      ["github", false],
      ["google", true],
    ]);
  });
});

describe("a Google ID token posted by a client", () => {
  test.each([
    ["without a nonce, as Google's sign-in sends it unless the app sets one", {}, undefined, 200],
    ["with the nonce the app set", { nonce: "n1" }, "n1", 200],
    ["with another nonce", { nonce: "n1" }, "n2", 401],
    ["with a nonce the token does not have", {}, "n1", 401],
    ["made for another app", { aud: "other" }, undefined, 401],
    ["older than an hour", { iat: Math.floor(Date.now() / 1000) - 3700 }, undefined, 401],
  ])("%s", async (_name, claims, nonce, status) => {
    const idToken = { token: await googleToken(claims), ...(nonce ? { nonce } : {}) };
    expect((await new Browser().send("POST", "/api/auth/sign-in/social", { provider: "google", idToken })).status).toBe(status);
    expect(await count("user")).toBe(status === 200 ? 1 : 0);
  });
});

describe("one provider account, one user", () => {
  test.each([
    ["a new user", /insert into "user"/i, false],
    ["a user who is there already", /insert into "account"/i, true],
  ])("two first sign-ins at the same moment both work: %s", async (_name, match, exists) => {
    if (exists) await addUser("u1", ADA);
    const [one, two] = [new Browser(), new Browser()];
    const [first, second] = [await start(one, "github"), await start(two, "github")];
    const held = holding(match, meeting(2));
    const answers = await Promise.all([finish(one, "github", first, plain, held), finish(two, "github", second, plain, held)]);
    expect(answers.map((a) => a.location)).toEqual(["/home", "/home"]);
    expect(await one.userId()).toBeTruthy();
    expect(await one.userId()).toBe(await two.userId());
    expect([await count("user"), await count("account"), await count("session")]).toEqual([1, 1, 2]);
    expect((await signIn(new Browser(), "github")).location).toBe("/home");
  });

  test("a sign-up whose email someone else takes at that moment does not become that user", async () => {
    const browser = new Browser();
    const authorize = await start(browser, "github");
    const held = holding(/insert into "user"/i, () => addUser("u-other", ADA));
    expect((await finish(browser, "github", authorize, plain, held)).location).toBe("/?error=unable_to_create_user");
    expect(await browser.userId()).toBeNull();
    expect(await count("account")).toBe(0);
  });

  test("an account another user links at that moment stays theirs, and the answer is the app's page", async () => {
    await addUser("u-other", "other@example.com");
    const browser = new Browser();
    await signIn(browser, "google");
    const me = await browser.userId();
    for (const path of ["/api/auth/link-social", "/api/auth/sign-in/social"]) {
      await db.prepare(`DELETE FROM "account" WHERE "providerId" = 'github'`).run();
      const who = path.endsWith("link-social") ? browser : new Browser();
      const authorize = await start(who, "github", { errorCallbackURL: "/account?tab=2#top" }, plain, path);
      const held = holding(/insert into "account"/i, () => addAccount("a-other", "u-other"));
      const res = await finish(who, "github", authorize, plain, held);
      expect(res.status, `${path} ${res.text}`).toBe(302);
      const page = new URL(res.location!, ORIGIN);
      expect([page.pathname, page.searchParams.get("tab"), page.searchParams.get("error"), page.hash]).toEqual([
        "/account",
        "2",
        "account_already_linked_to_different_user",
        "#top",
      ]);
      expect((await accounts()).filter((row) => row.providerId === "github").map((row) => row.userId)).toEqual(["u-other"]);
      expect(await who.userId()).toBe(who === browser ? me : null);
    }
  });

  test("a link shared with another user does not count as a way in", async () => {
    const noMail = new Hono<{ Bindings: AuthEnv }>();
    noMail.route("/api", createAuthRoutes() as never);
    const browser = new Browser();
    await signIn(browser, "google");
    await db.prepare('DROP TRIGGER "account_identity_once"').run();
    await addUser("u-other", "other@example.com");
    await addAccount("mine", (await browser.userId())!);
    await addAccount("theirs", "u-other");
    const google = (await accounts()).find((row) => row.providerId === "google")!;
    const res = await browser.send("POST", "/api/auth/unlink-account", { accountId: google.id }, noMail as never);
    expect([res.status, res.json.code]).toEqual([400, "FAILED_TO_UNLINK_LAST_ACCOUNT"]);
  });

  test("of two unlinks at the same moment one is refused when nothing else signs the user in", async () => {
    const noMail = new Hono<{ Bindings: AuthEnv }>();
    noMail.route("/api", createAuthRoutes() as never);
    const browser = new Browser();
    await signIn(browser, "github");
    await signIn(browser, "google");
    const [a, b] = (await accounts()) as [AccountRow, AccountRow];
    const held = holding(/^delete from "account"/i, meeting(2));
    const answers = await Promise.all([a, b].map(({ id }) => browser.send("POST", "/api/auth/unlink-account", { accountId: id }, noMail as never, held)));
    expect(answers.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(answers.find((r) => r.status === 400)!.json.code).toBe("FAILED_TO_UNLINK_LAST_ACCOUNT");
    expect(await count("account")).toBe(1);
  });
});

const CODES = ["ABCDEFGHIJKLMNOP", "PONMLKJIHGFEDCBA"] as const;
/** A user with two-factor on whose emailed code was right: what is left is the second step. */
async function halfSignedIn(browser: Browser) {
  await applyMigration(db, PX_RATE_LIMITS_DDL);
  await addUser("u1", ADA);
  const digests = await Promise.all(CODES.map((code) => sha256HexString(`core-auth-recovery-v1:u1:${code}`)));
  await db
    .prepare(`INSERT INTO "two_factor" ("userId", "secret", "recoveryCodes", "enabledAt", "createdAt") VALUES ('u1', 'x', ?, '2026', '2026')`)
    .bind(digests.join(" "))
    .run();
  await browser.send("POST", "/api/auth/email-otp/send-verification-otp", { email: ADA, type: "sign-in" });
  const first = await browser.send("POST", "/api/auth/sign-in/email-otp", { email: ADA, otp: /\d{6}/.exec(sent.at(-1)!.text)![0] });
  expect(first.status).toBe(403);
  return first.json.twoFactor.challenge as string;
}

test("a two-factor code confirmed while the email changes gives no session", async () => {
  const browser = new Browser();
  const challenge = await halfSignedIn(browser);
  // The whole change, its clean-up included, between the code's check and the new session.
  const held = holding(/insert into "session"/i, async () => {
    await db.prepare(`UPDATE "user" SET "email" = 'ada@home.example'`).run();
    await db.prepare('DELETE FROM "session"').run();
  });
  const res = await browser.send("POST", "/api/auth/two-factor/verify", { challenge, code: CODES[0] }, plain, held);
  expect([res.status, res.json.error?.code]).toEqual([401, "CHALLENGE_EXPIRED"]);
  expect(await count("session")).toBe(0);
});

test.each(["an email change", "a password reset"])("a sign-in waiting for its second step that %s ends gives no session, at whatever moment", async (what) => {
  const browser = new Browser();
  const challenge = await halfSignedIn(browser);
  // The email is written before the code is sent, and what ends the user's access runs just before the new session.
  if (what === "an email change") await db.prepare(`UPDATE "user" SET "email" = 'ada@home.example'`).run();
  const held = holding(/insert into "session"/i, () => db.batch(endAccessStatements(db, "u1", "") as never));
  const res = await browser.send("POST", "/api/auth/two-factor/verify", { challenge, code: CODES[0] }, plain, held);
  expect([res.status, res.json.error?.code]).toEqual([401, "CHALLENGE_EXPIRED"]);
  expect([await count("session"), await browser.userId()]).toEqual([0, null]);
});

test("a second step that fails half-way leaves no session, and another code finishes the sign-in", async () => {
  const challenge = await halfSignedIn(new Browser());
  let batches = 0;
  const failing = new Proxy(db as any, {
    get: (target, key) => {
      if (key === "batch") return async () => (batches++, Promise.reject(new Error("D1_ERROR: internal error")));
      return typeof target[key] === "function" ? target[key].bind(target) : target[key];
    },
  });
  const verify = (code: string, DB = db) => new Browser().send("POST", "/api/auth/two-factor/verify", { challenge, code }, plain, { ...ENV, DB });
  expect((await verify(CODES[0], failing)).status).toBeGreaterThanOrEqual(400);
  expect([batches, await count("session")]).toEqual([1, 0]);
  expect((await verify(CODES[1])).status).toBe(200);
  expect(await count("session")).toBe(1);
});

test("one waiting sign-in gives one session, also with two right codes at the same moment", async () => {
  const challenge = await halfSignedIn(new Browser());
  const held = holding(/insert into "session"/i, meeting(2));
  const verify = (code: string) => new Browser().send("POST", "/api/auth/two-factor/verify", { challenge, code }, plain, held);
  const answers = await Promise.all(CODES.map(verify));
  expect(answers.map((res) => res.status).sort()).toEqual([200, 401]);
  expect(await count("session")).toBe(1);
});

describe("migration 0004", () => {
  const before = async () => {
    for (const table of ["two_factor", "passkey", "verification", "account", "session", "user"]) await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
    for (const sql of [migration1, migration2, migration3]) await applyMigration(db, sql);
    await addUser("u1", ADA);
    await addUser("u2", "bob@example.com");
  };

  test("clears stored tokens, merges a user's copies, and leaves passwords alone", async () => {
    await before();
    await addAccount("a1", "u1");
    await addAccount("a2", "u1");
    await addAccount("a3", "u1", "g1", "google");
    await addAccount("a4", "u2", "77");
    await addAccount("p1", "u1", "u1", "credential", "hash-1");
    await addAccount("p2", "u1", "u1", "credential", "hash-2");
    await applyMigration(db, migration4);
    const rows = await accounts();
    expect(rows.map((row) => row.id)).toEqual(["a1", "a3", "a4", "p1", "p2"]);
    for (const row of rows) expect(row).toMatchObject({ accessToken: null, refreshToken: null, idToken: null, scope: "user:email" });
    const browser = new Browser();
    expect((await signIn(browser, "github")).location).toBe("/home");
    expect(await browser.userId()).toBe("u1");
  });

  test("a provider account of two users is given to neither, and signs in once one of them unlinks it", async () => {
    await before();
    await addAccount("a1", "u1");
    await addAccount("a2", "u2");
    await addAccount("a3", "u2");
    await applyMigration(db, migration4);
    expect((await accounts()).map((row) => [row.id, row.userId])).toEqual([
      ["a1", "u1"],
      ["a2", "u2"],
    ]);
    const refused = new Browser();
    expect((await signIn(refused, "github")).location).toContain("error=internal_server_error");
    expect(await refused.userId()).toBeNull();
    // The other user signs in by email and unlinks it.
    const bob = new Browser();
    await bob.send("POST", "/api/auth/email-otp/send-verification-otp", { email: "bob@example.com", type: "sign-in" });
    await bob.send("POST", "/api/auth/sign-in/email-otp", { email: "bob@example.com", otp: /\d{6}/.exec(sent.at(-1)!.text)![0] });
    expect((await bob.send("POST", "/api/auth/unlink-account", { accountId: "a2" })).status).toBe(200);
    const ada = new Browser();
    expect((await signIn(ada, "github")).location).toBe("/home");
    expect(await ada.userId()).toBe("u1");
  });
});
