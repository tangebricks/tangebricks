import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import migration1 from "../migrations/0001_core_auth.sql?raw";
import migration2 from "../migrations/0002_passkeys.sql?raw";
import migration3 from "../migrations/0003_two_factor.sql?raw";
import migration4 from "../migrations/0004_one_account_per_provider_identity.sql?raw";
import { createAuthRoutes, sessionMiddleware } from "../src/index.ts";
import type { AuthEnv } from "../src/index.ts";
import { SoftwareAuthenticator } from "./support/software-authenticator.ts";

// Story 14.36: a sign-in belongs to the email it was started for. Each test holds one sign-in at a chosen statement, runs a
// whole email change through the routes, and lets the sign-in go on. (Provider sign-ins: microsoft-apple.test.ts.)

const db = env.DB as unknown as D1Like;
const ORIGIN = "https://app.example.test";
const OLD = "ada@example.com";
const NEW = "ada@home.example";
const PASSWORD = "correct horse battery";
const ENV: AuthEnv = { DB: db, BETTER_AUTH_SECRET: "test-better-auth-secret-key-0123456789abcdef", PX_ALLOWED_ORIGINS: ORIGIN };

const sent: Array<{ to: string; kind: string; text: string }> = [];
const mailer = { send: async (_env: unknown, mail: (typeof sent)[number]) => (sent.push(mail), { status: "sent" }) };
const app = new Hono<{ Bindings: AuthEnv }>();
app.use("/api/*", sessionMiddleware as never);
app.route("/api", createAuthRoutes({ authProfile: "paid", mailer: mailer as never }) as never);

class Browser {
  jar = new Map<string, string>();
  readonly settings: AuthEnv;
  constructor(settings: AuthEnv = ENV) {
    this.settings = settings;
  }
  async call(method: "GET" | "POST", path: string, body?: unknown) {
    const headers = new Headers({ origin: ORIGIN, cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") });
    if (body) headers.set("content-type", "application/json");
    const res = await app.fetch(
      new Request(ORIGIN + path, { method, headers, redirect: "manual", ...(body ? { body: JSON.stringify(body) } : {}) }),
      this.settings,
    );
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(";")[0]!.split(/=(.*)/s) as [string, string];
      if (value) this.jar.set(name, value);
      else this.jar.delete(name);
    }
    const text = await res.text();
    return { status: res.status, text, json: text.startsWith("{") ? JSON.parse(text) : null };
  }
  async signedIn() {
    return (await this.call("GET", "/api/auth/me")).status === 200;
  }
}

const count = async (table: string, where = "1") => (await db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE ${where}`).first<{ n: number }>())!.n;
const mailed = (to: string, pattern: RegExp) => decodeURIComponent(pattern.exec(sent.findLast((mail) => mail.to === to)!.text)![1]!);

async function codeFor(email: string): Promise<string> {
  await new Browser().call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  return mailed(email, /\b(\d{6})\b/);
}
async function linkFor(email: string): Promise<string> {
  await new Browser().call("POST", "/api/auth/sign-in/magic-link", { email });
  return mailed(email, /#magic-token=(\S+)/);
}
async function byCode(browser: Browser, email = OLD) {
  const res = await browser.call("POST", "/api/auth/sign-in/email-otp", { email, otp: await codeFor(email), name: "Ada" });
  expect(res.status, res.text).toBe(200);
  return browser;
}

/** The whole change, its clean-up included, in the signed-in user's own browser. */
async function changeEmail(browser: Browser): Promise<void> {
  expect((await browser.call("POST", "/api/auth/email-change/request", { newEmail: NEW })).status).toBe(200);
  const res = await browser.call("POST", "/api/auth/email-change/confirm", { newEmail: NEW, code: mailed(NEW, /\b(\d{6})\b/) });
  expect(res.json).toMatchObject({ ok: true, otherSessionsRevoked: true });
}

/** The database, with `hook` run once right before (or after) the first statement that matches. */
function holding(match: RegExp, hook: () => Promise<unknown>, when: "before" | "after" = "before"): AuthEnv & { ran: () => boolean } {
  let done = false;
  const passThrough = (target: any, key: string | symbol) => (typeof target[key] === "function" ? target[key].bind(target) : target[key]);
  const once = async () => {
    if (done) return;
    done = true;
    await hook();
  };
  const held = (statement: any): any =>
    new Proxy(statement, {
      get: (target, key) => {
        if (key === "bind") return (...values: unknown[]) => held(target.bind(...values));
        if (!["all", "run", "first", "raw"].includes(String(key))) return passThrough(target, key);
        return async (...args: unknown[]) => {
          if (when === "before") await once();
          const result = await target[key](...args);
          if (when === "after") await once();
          return result;
        };
      },
    });
  const prepare = (sql: string) => (match.test(sql) ? held((db as any).prepare(sql)) : (db as any).prepare(sql));
  return { ...ENV, DB: new Proxy(db as any, { get: (target, key) => (key === "prepare" ? prepare : passThrough(target, key)) }), ran: () => done };
}

beforeEach(async () => {
  expect.hasAssertions();
  sent.length = 0;
  for (const table of ["two_factor", "passkey", "verification", "account", "session", "user", "px_rate_limits"])
    await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
  for (const sql of [migration1, migration2, migration3, migration4, PX_RATE_LIMITS_DDL]) await applyMigration(db, sql);
});
afterEach(() => void vi.restoreAllMocks());

const NEW_SESSION = /insert into "session"/i;

async function setPassword(): Promise<void> {
  await new Browser().call("POST", "/api/auth/request-password-reset", { email: OLD, redirectTo: "/" });
  const token = mailed(OLD, /#reset-token=(\S+)/);
  expect((await new Browser().call("POST", "/api/auth/reset-password", { token, newPassword: PASSWORD })).status).toBe(200);
}

/** Prepares each way to sign in with the old email; the answer is the request that finishes it. */
const METHODS: Record<string, { prepare: () => Promise<(browser: Browser) => ReturnType<Browser["call"]>>; refusal: number }> = {
  "an emailed code": {
    refusal: 401,
    prepare: async () => {
      const otp = await codeFor(OLD);
      return (browser) => browser.call("POST", "/api/auth/sign-in/email-otp", { email: OLD, otp });
    },
  },
  "an emailed link": {
    refusal: 400,
    prepare: async () => {
      const token = await linkFor(OLD);
      return (browser) => browser.call("POST", "/api/auth/magic-link/confirm", { token });
    },
  },
  "a password": {
    refusal: 401,
    prepare: async () => (browser) => browser.call("POST", "/api/auth/login", { email: OLD, password: PASSWORD }),
  },
  "a password at Better Auth's own address": {
    refusal: 401,
    prepare: async () => (browser) => browser.call("POST", "/api/auth/sign-in/email", { email: OLD, password: PASSWORD }),
  },
};

describe.each(Object.keys(METHODS))("a sign-in with %s", (method) => {
  const { prepare, refusal } = METHODS[method]!;
  const user = async () => {
    await byCode(new Browser());
    await setPassword(); // Ends that session.
    return byCode(new Browser());
  };

  test("started for the old email gives no session once the email has changed", async () => {
    const owner = await user();
    const go = await prepare();
    const held = holding(NEW_SESSION, () => changeEmail(owner));
    const other = new Browser(held);
    const res = await go(other);
    expect(held.ran()).toBe(true);
    expect(res.status, res.text).toBe(refusal);
    expect([await other.signedIn(), await owner.signedIn(), await count("session")]).toEqual([false, true, 1]);
  });

  test("whose session was stored just before the change does not outlive it", async () => {
    const owner = await user();
    const go = await prepare();
    const held = holding(NEW_SESSION, () => changeEmail(owner), "after");
    const other = new Browser(held);
    await go(other);
    expect(held.ran()).toBe(true);
    expect([await other.signedIn(), await owner.signedIn(), await count("session")]).toEqual([false, true, 1]);
  });

  test("works as before when nothing changes meanwhile", async () => {
    await user();
    const browser = new Browser();
    expect((await (await prepare())(browser)).status).toBe(200);
    expect([await browser.signedIn(), await count("session")]).toEqual([true, 2]);
  });

  test("that cannot be checked leaves no session behind", async () => {
    await user();
    const go = await prepare();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const held = holding(/^DELETE FROM "session" WHERE "id" = \? AND NOT EXISTS/, () => Promise.reject(new Error("D1_ERROR: internal error")));
    const other = new Browser(held);
    expect((await go(other)).status).toBeGreaterThanOrEqual(400);
    expect(held.ran()).toBe(true);
    expect([await other.signedIn(), await count("session")]).toEqual([false, 1]);
  });
});

test("a user with two-factor on: a first step for the old email starts no second one once the email has changed", async () => {
  const owner = await byCode(new Browser());
  const otp = await codeFor(OLD);
  // The first step has read the user; the change runs before it asks whether two-factor is on.
  const during = holding(/SELECT 1 AS "on" FROM "two_factor"/, async () => {
    await changeEmail(owner);
    await db
      .prepare(`INSERT INTO "two_factor" ("userId", "secret", "recoveryCodes", "enabledAt", "createdAt") SELECT "id", 'x', '', '2026', '2026' FROM "user"`)
      .run();
  });
  const res = await new Browser(during).call("POST", "/api/auth/sign-in/email-otp", { email: OLD, otp });
  expect([during.ran(), res.status]).toEqual([true, 403]);
  expect(await count("verification", `"identifier" LIKE 'two-factor:%'`)).toBe(0);
});

test("a passkey is not tied to the email: its sign-in goes on through a change", async () => {
  const owner = await byCode(new Browser());
  const authenticator = new SoftwareAuthenticator();
  const register = await owner.call("GET", "/api/auth/passkey/generate-register-options");
  const added = await owner.call("POST", "/api/auth/passkey/verify-registration", { response: await authenticator.create(register.json, ORIGIN), name: "Key" });
  expect(added.status, added.text).toBe(200);
  const held = holding(NEW_SESSION, () => changeEmail(owner));
  const phone = new Browser(held);
  const options = await phone.call("GET", "/api/auth/passkey/generate-authenticate-options");
  const res = await phone.call("POST", "/api/auth/passkey/verify-authentication", { response: await authenticator.get(options.json, ORIGIN) });
  expect([held.ran(), res.status, await phone.signedIn()]).toEqual([true, 200, true]);
});

test("a password change that signs the others out gives its new session only while the email is the same", async () => {
  await byCode(new Browser());
  await setPassword();
  const owner = await byCode(new Browser());
  // Better Auth ends every session first, the owner's too: they sign in again before the change.
  const held = holding(NEW_SESSION, async () => changeEmail(await byCode(owner)));
  const other = new Browser(held);
  other.jar = (await byCode(new Browser())).jar;
  await other.call("POST", "/api/auth/change-password", { currentPassword: PASSWORD, newPassword: `${PASSWORD} 2`, revokeOtherSessions: true });
  expect([held.ran(), await other.signedIn(), await owner.signedIn()]).toEqual([true, false, true]);
});

test.each(["their own", "someone else's"])("a browser that already has %s session follows the same rule", async (whose) => {
  const owner = await byCode(new Browser());
  const signedIn = await byCode(new Browser(), whose === "their own" ? OLD : "bob@example.com");
  const otp = await codeFor(OLD);
  const held = holding(NEW_SESSION, () => changeEmail(owner));
  const other = new Browser(held);
  other.jar = signedIn.jar;
  expect((await other.call("POST", "/api/auth/sign-in/email-otp", { email: OLD, otp })).status).toBe(401);
  expect(held.ran()).toBe(true);
  // Bob's own session has nothing to do with it; Ada's old one ended with the change.
  expect([await other.signedIn(), await owner.signedIn()]).toEqual([whose !== "their own", true]);
});

test("a check whose answer was lost says so when it is asked again", async () => {
  const owner = await byCode(new Browser());
  const otp = await codeFor(OLD);
  // The change comes before the session; then the check runs, and its first answer is lost on the way.
  const lost = holding(/^DELETE FROM "session" WHERE "id" = \? AND NOT EXISTS/, () => Promise.reject(new Error("D1_ERROR: Network connection lost.")), "after");
  const changing = holding(NEW_SESSION, () => changeEmail(owner));
  const DB = new Proxy(db as any, {
    get: (_target, key) => (key === "prepare" ? (sql: string) => (NEW_SESSION.test(sql) ? changing.DB : lost.DB).prepare(sql) : (db as any)[key].bind(db)),
  });
  const other = new Browser({ ...ENV, DB });
  expect((await other.call("POST", "/api/auth/sign-in/email-otp", { email: OLD, otp })).status).toBe(401);
  expect([changing.ran(), lost.ran(), await count("session")]).toEqual([true, true, 1]);
});

test("a first sign-in by emailed code still makes the account", async () => {
  const browser = await byCode(new Browser(), "new@example.com");
  expect([await browser.signedIn(), await count("user"), await count("session")]).toEqual([true, 1, 1]);
});
