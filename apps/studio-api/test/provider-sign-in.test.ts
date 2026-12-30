import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";

// Story 14.23: Studio's own GitHub sign-in. No GitHub token is kept, and a GitHub account signs in one user. The answers of
// GitHub are made up here: nothing calls it.

const rawEnv = env as unknown as StudioApiEnv;
const db = rawEnv.STUDIO_DB as D1Like;
const ORIGIN = "https://studio.example.test";
const ADA = "ada@example.com";
const BOB = "bob@example.com";
const PASSWORD = "a-long-test-password-1";
const ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  GITHUB_CLIENT_ID: "gh",
  GITHUB_CLIENT_SECRET: "gh-secret",
};

class Browser {
  jar = new Map<string, string>();
  async send(method: "GET" | "POST", path: string, body?: unknown, settings: StudioApiEnv = ENV) {
    const headers = new Headers({
      cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "),
      ...(method === "POST" ? { origin: ORIGIN, "content-type": "application/json" } : {}),
    });
    const res = await studioApp.fetch(
      new Request(ORIGIN + path, { method, headers, redirect: "manual", ...(body ? { body: JSON.stringify(body) } : {}) }),
      settings,
    );
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(";")[0]!.split(/=(.*)/s) as [string, string];
      if (value) this.jar.set(name, value);
      else this.jar.delete(name);
    }
    const text = await res.text();
    return { status: res.status, text, json: /^[[{]/.test(text) ? JSON.parse(text) : null, location: res.headers.get("location") };
  }
  async userId(): Promise<string | null> {
    return (await this.send("GET", "/api/auth/me")).json?.user?.id ?? null;
  }
}

let github = { id: 4242, email: ADA };
beforeEach(async () => {
  github = { id: 4242, email: ADA };
  for (const table of ["verification", "account", "session", "user"]) await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
  // The tables as every Studio before this story made them.
  await applyMigration(db, studioAuthOrgsSql);
  vi.stubGlobal("fetch", async (input: Request | string | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("github.com/login/oauth/access_token"))
      return Response.json({
        access_token: "gho_clear",
        refresh_token: "ghr_clear",
        expires_in: 3600,
        refresh_token_expires_in: 7200,
        token_type: "bearer",
        scope: "user:email",
      });
    if (url.endsWith("api.github.com/user")) return Response.json({ id: github.id, login: "ada", name: "Ada", email: github.email });
    if (url.endsWith("api.github.com/user/emails")) return Response.json([{ email: github.email, primary: true, verified: true }]);
    throw new Error(`unexpected fetch ${url}`);
  });
});
afterEach(() => vi.unstubAllGlobals());

async function start(browser: Browser, more: object = {}, path = "/api/auth/sign-in/social") {
  const res = await browser.send("POST", path, { provider: "github", callbackURL: "/home", errorCallbackURL: "/", ...more });
  expect(res.status, res.text).toBe(200);
  return new URL(res.json.url);
}
const finish = (browser: Browser, authorize: URL, settings: StudioApiEnv = ENV) =>
  browser.send("GET", `/api/auth/callback/github?code=abc&state=${authorize.searchParams.get("state")}`, undefined, settings);
const signIn = async (browser: Browser) => finish(browser, await start(browser));

const TOKENS = ["accessToken", "refreshToken", "idToken", "accessTokenExpiresAt", "refreshTokenExpiresAt"] as const;
const NO_TOKENS = Object.fromEntries(TOKENS.map((name) => [name, null]));
type AccountRow = { id: string; userId: string; providerId: string; accountId: string; password: string | null } & Record<
  (typeof TOKENS)[number],
  string | null
>;
const accounts = async () => (await db.prepare('SELECT * FROM "account" ORDER BY rowid').all<AccountRow>()).results!;
const count = async (table: string) => (await db.prepare(`SELECT count(*) AS n FROM "${table}"`).first<{ n: number }>())!.n;
const addUser = (id: string, email: string) =>
  db
    .prepare(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?1, ?1, ?2, 1, '2026', '2026')`)
    .bind(id, email)
    .run();
const addAccount = (id: string, userId: string, accountId = "4242", providerId = "github", password: string | null = null) =>
  db
    .prepare(
      `INSERT INTO "account" ("id", "userId", "accountId", "providerId", "accessToken", "refreshToken", "idToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "scope", "password", "createdAt", "updatedAt") VALUES (?1, ?2, ?3, ?4, 'gho_old', 'ghr_old', 'old', '2026', '2026', 'user:email', ?5, '2026', '2026')`,
    )
    .bind(id, userId, accountId, providerId, password)
    .run();
/** Writes as a database from before this story takes them. */
async function dropTriggers(...names: string[]) {
  for (const name of names) await db.prepare(`DROP TRIGGER IF EXISTS "${name}"`).run();
}
const TOKEN_TRIGGERS = ["account_no_tokens_insert", "account_no_tokens_update"];
/** Runs Studio's schema step (a caller without a session gets its 401 from /api/auth/me before that). */
const anyRequest = async () => expect((await new Browser().send("GET", "/api/auth/get-session")).status).toBe(200);
async function signUp(email: string) {
  const browser = new Browser();
  const res = await browser.send("POST", "/api/auth/sign-up/email", { email, password: PASSWORD, name: "Someone" });
  expect(res.status, res.text).toBe(200);
  return browser;
}

/** The database, with `hook` awaited before each statement that matches. */
function holding(match: RegExp, hook: () => Promise<unknown>): StudioApiEnv {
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
  return { ...ENV, STUDIO_DB: new Proxy(db as any, { get: (target, key) => (key === "prepare" ? prepare : passThrough(target, key)) }) };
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

describe("GitHub's tokens", () => {
  test("a sign-in stores none, the first time and later, and no endpoint hands one out", async () => {
    const browser = new Browser();
    for (let visit = 0; visit < 2; visit++) {
      expect((await signIn(browser)).location).toBe("/home");
      expect(await accounts()).toMatchObject([{ providerId: "github", accountId: "4242", ...NO_TOKENS }]);
      // As a Studio before this one left it. Without the triggers, so that this is about what the Worker itself writes.
      await dropTriggers(...TOKEN_TRIGGERS);
      await db.prepare(`UPDATE "account" SET "accessToken" = 'gho_old', "refreshToken" = 'ghr_old'`).run();
    }
    const [{ id }] = (await accounts()) as [AccountRow];
    for (const path of ["get-access-token", "/get-access-token/", "refresh-token"]) {
      const res = await browser.send("POST", `/api/auth/${path}`, { accountId: id });
      expect([res.status, res.text], path).toEqual([404, expect.not.stringContaining("gho_")]);
    }
    expect((await browser.send("GET", `/api/auth/account-info?accountId=${id}`)).status).toBe(404);
    expect((await browser.send("GET", "/api/auth/list-accounts")).text).not.toMatch(/gho_|ghr_|token/i);
  });

  test("a client adds no scope to a sign-in or a link; how GitHub's page looks is still its own", async () => {
    const browser = await signUp(ADA);
    const more = { scopes: ["repo"], additionalParams: { login: "ada", audience: "x" } };
    for (const path of ["/api/auth/sign-in/social", "/api/auth/link-social"]) {
      const asked = (await start(browser, more, path)).searchParams;
      expect(asked.get("scope")!.split(/[ ,]/).sort()).toEqual(["read:user", "user:email"]);
      expect([asked.get("login"), asked.get("audience")]).toEqual(["ada", null]);
    }
  });
});

test.each(["callbackURL", "errorCallbackURL", "newUserCallbackURL"])("a %s that could be read as another site is refused", async (name) => {
  const ask = (address: string) => new Browser().send("POST", "/api/auth/sign-in/social", { provider: "github", [name]: address });
  for (const address of ["/.//evil.example", "/x/..//evil.example", "/%2e//evil.example"]) expect((await ask(address)).status, address).toBe(400);
  expect((await ask("https://evil.example/")).status).toBe(403);
  for (const address of ["/", "/projects?tab=1#//x", `${ORIGIN}/home`]) expect((await ask(address)).status, address).toBe(200);
});

test("the check of return addresses covers the query and every name", async () => {
  const query = await new Browser().send("GET", "/api/auth/verify-email?token=x&callbackURL=/.//evil.example");
  const named = await new Browser().send("POST", "/api/auth/request-password-reset", { email: ADA, redirectTo: "/.//evil.example" });
  for (const res of [query, named]) expect([res.status, res.json.code]).toEqual([400, "INVALID_CALLBACK_URL"]);
});

describe("one GitHub account, one user", () => {
  test.each([
    ["a new user", /insert into "user"/i, false],
    ["a user who is there already", /insert into "account"/i, true],
  ])("two first sign-ins at the same moment both work: %s", async (_name, match, exists) => {
    if (exists) await addUser("u1", ADA);
    const [one, two] = [new Browser(), new Browser()];
    const [first, second] = [await start(one), await start(two)];
    const held = holding(match, meeting(2));
    const answers = await Promise.all([finish(one, first, held), finish(two, second, held)]);
    expect(answers.map((a) => a.location)).toEqual(["/home", "/home"]);
    expect(await one.userId()).toBeTruthy();
    expect(await one.userId()).toBe(await two.userId());
    expect([await count("user"), await count("account"), await count("session")]).toEqual([1, 1, 2]);
    expect((await signIn(new Browser())).location).toBe("/home");
  });

  test("a sign-up whose email someone else takes at that moment does not become that user", async () => {
    const browser = new Browser();
    const authorize = await start(browser);
    expect(
      (
        await finish(
          browser,
          authorize,
          holding(/insert into "user"/i, () => addUser("u-other", ADA)),
        )
      ).location,
    ).toBe("/?error=unable_to_create_user");
    expect(await browser.userId()).toBeNull();
    expect(await count("account")).toBe(0);
  });

  test("nor does it become the user the GitHub account was linked to when that is not who signs up", async () => {
    const browser = new Browser();
    const authorize = await start(browser);
    const meanwhile = async () => {
      await addUser("u-email", ADA);
      await addUser("u-linked", "other@example.com");
      await addAccount("a-linked", "u-linked");
    };
    expect((await finish(browser, authorize, holding(/insert into "user"/i, meanwhile))).location).toBe("/?error=unable_to_create_user");
    expect(await browser.userId()).toBeNull();
  });

  test("an account another user links at that moment stays theirs, and the answer is Studio's page", async () => {
    await addUser("u-other", "other@example.com");
    const ada = await signUp(ADA);
    for (const [who, path] of [
      [ada, "/api/auth/link-social"],
      [new Browser(), "/api/auth/sign-in/social"],
    ] as const) {
      await db.prepare(`DELETE FROM "account" WHERE "providerId" = 'github'`).run();
      github.email = who === ada ? ADA : "new@example.com";
      const before = await who.userId();
      const authorize = await start(who, { errorCallbackURL: "/account?tab=2" }, path);
      const res = await finish(
        who,
        authorize,
        holding(/insert into "account"/i, () => addAccount("a-other", "u-other")),
      );
      expect([res.status, res.location], res.text).toEqual([302, expect.stringMatching(/^\/account\?tab=2&error=/)]);
      expect((await accounts()).filter((row) => row.providerId === "github").map((row) => row.userId)).toEqual(["u-other"]);
      expect(await who.userId()).toBe(before);
      // The refused newcomer leaves nothing behind that keeps the email taken.
      expect(await db.prepare(`SELECT "id" FROM "user" WHERE "email" = 'new@example.com'`).first()).toBeNull();
    }
  });

  test("GitHub does not sign in to a password account whose email was never proven", async () => {
    const ada = await signUp(ADA);
    const github = new Browser();
    expect((await signIn(github)).location).toBe("/?error=account_not_linked");
    expect(await github.userId()).toBeNull();
    expect(await ada.userId()).toBeTruthy();
  });
});

describe("a Studio database from before", () => {
  test("the first request clears stored tokens and merges a user's copies; passwords, sessions and links stay", async () => {
    // A user who signed up with a password, on the old tables.
    const bob = await signUp(BOB);
    const bobId = (await bob.userId())!;
    await dropTriggers("account_identity_once", ...TOKEN_TRIGGERS);
    await addUser("u1", ADA);
    await addAccount("a1", "u1");
    await addAccount("a2", "u1");
    await addAccount("a3", bobId, "77");
    await addAccount("p1", "u1", "u1", "credential", "hash-1");
    await addAccount("p2", "u1", "u1", "credential", "hash-2");
    const passwords = (await accounts()).filter((row) => row.providerId === "credential").map((row) => row.password);

    expect(await bob.userId()).toBe(bobId);
    const rows = await accounts();
    expect(rows.filter((row) => row.providerId === "github").map((row) => row.id)).toEqual(["a1", "a3"]);
    expect(rows.filter((row) => row.providerId === "credential").map((row) => row.password)).toEqual(passwords);
    for (const row of rows) expect(row).toMatchObject(NO_TOKENS);
    const ada = new Browser();
    expect((await signIn(ada)).location).toBe("/home");
    expect(await ada.userId()).toBe("u1");
    expect((await new Browser().send("POST", "/api/auth/sign-in/email", { email: BOB, password: PASSWORD })).status).toBe(200);
  });

  test("it happens once: a later step on the same database changes no account", async () => {
    await anyRequest();
    await addUser("u1", ADA);
    await addAccount("a1", "u1");
    // What the clean-up would change again if it ran again.
    await dropTriggers(...TOKEN_TRIGGERS);
    await db.prepare(`UPDATE "account" SET "accessToken" = 'gho_old'`).run();
    // Another table changes, so the whole step runs again.
    await db.prepare("CREATE TABLE story_14_23_other (id TEXT)").run();
    await anyRequest();
    await db.prepare("DROP TABLE story_14_23_other").run();
    expect(await accounts()).toMatchObject([{ id: "a1", accessToken: "gho_old" }]);
  });

  test("a token an older Worker writes afterwards does not stay", async () => {
    await anyRequest();
    await addUser("u1", ADA);
    await addAccount("a1", "u1");
    expect(await accounts()).toMatchObject([{ id: "a1", ...NO_TOKENS }]);
    await db.prepare(`UPDATE "account" SET "accessToken" = 'gho_new', "accessTokenExpiresAt" = '2027', "password" = 'kept'`).run();
    expect(await accounts()).toMatchObject([{ id: "a1", ...NO_TOKENS, password: "kept" }]);
  });

  test("a GitHub account of two users: both rows stay, it signs in neither, and unlinking settles it", async () => {
    const bob = await signUp(BOB);
    const bobId = (await bob.userId())!;
    await dropTriggers("account_identity_once", ...TOKEN_TRIGGERS);
    await addUser("u1", ADA);
    await addAccount("a1", "u1");
    await addAccount("a2", bobId);
    await addAccount("a3", bobId);
    const refused = new Browser();
    expect((await signIn(refused)).location).toContain("error=internal_server_error");
    expect(await refused.userId()).toBeNull();
    expect((await accounts()).filter((row) => row.providerId === "github").map((row) => [row.id, row.userId])).toEqual([
      ["a1", "u1"],
      ["a2", bobId],
    ]);
    expect(await bob.userId()).toBe(bobId);
    expect((await bob.send("POST", "/api/auth/unlink-account", { accountId: "a2" })).status).toBe(200);
    const ada = new Browser();
    expect((await signIn(ada)).location).toBe("/home");
    expect(await ada.userId()).toBe("u1");
  });
});

test("Studio says whether it has GitHub sign-in, and a sign-in that lost its state ends on the sign-in page", async () => {
  const methods = async (settings: StudioApiEnv) => (await new Browser().send("GET", "/api/auth/methods", undefined, settings)).json;
  expect(await methods(ENV)).toEqual({ social: ["github"] });
  expect(await methods({ ...ENV, GITHUB_CLIENT_SECRET: " " })).toEqual({ social: [] });
  for (const query of ["code=abc&state=gone", "error=access_denied"])
    expect((await new Browser().send("GET", `/api/auth/callback/github?${query}`)).location, query).toMatch(/^\/sign-in\?error=/);
});
