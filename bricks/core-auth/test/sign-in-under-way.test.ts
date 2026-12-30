import { AsyncLocalStorage } from "node:async_hooks";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import migration1 from "../migrations/0001_core_auth.sql?raw";
import migration2 from "../migrations/0002_passkeys.sql?raw";
import migration3 from "../migrations/0003_two_factor.sql?raw";
import migration4 from "../migrations/0004_one_account_per_provider_identity.sql?raw";
import { createAuthRoutes, sessionMiddleware } from "../src/index.ts";
import type { AuthEnv } from "../src/index.ts";
import { SoftwareAuthenticator } from "./support/software-authenticator.ts";

// A real hash takes most of a second, and these tests store hundreds. Hashes in the older format are checked for real.
vi.mock("../src/password.ts", async (original) => {
  const real = await original<typeof import("../src/password.ts")>();
  return {
    ...real,
    hashPassword: async (password: string) => `v2$test$${crypto.randomUUID()}$${password}`,
    verifyPasswordHash: async (stored: string, password: string) =>
      stored.startsWith("v2$test$") ? { ok: stored.slice(45) === password, needsRehash: false } : real.verifyPasswordHash(stored, password),
  };
});

// Story 14.39: what is under way when an account changes ends with it. Two requests run against each other in every order
// of their database steps, or one is held at a chosen step.

const db = env.DB as unknown as D1Like;
const ORIGIN = "https://app.example.test";
const ADA = "ada@example.com";
const NEW = "ada@home.example";
const FIRST = "the first password";
const SECOND = "the second password";
const THIRD = "the third password";
const ENV: AuthEnv = {
  DB: db,
  BETTER_AUTH_SECRET: "test-better-auth-secret-key-0123456789abcdef",
  PX_ALLOWED_ORIGINS: ORIGIN,
  GITHUB_CLIENT_ID: "gh",
  GITHUB_CLIENT_SECRET: "gh-secret",
};

const sent: Array<{ to: string; kind: string; text: string }> = [];
const mailer = { send: async (_env: unknown, mail: (typeof sent)[number]) => (sent.push(mail), { status: "sent" }) };
const app = new Hono<{ Bindings: AuthEnv }>();
app.use("/api/*", sessionMiddleware as never);
app.route("/api", createAuthRoutes({ authProfile: "paid", mailer: mailer as never }) as never);

class Browser {
  jar = new Map<string, string>();
  async call(method: "GET" | "POST", path: string, body?: unknown, DB: D1Like = db) {
    const headers = new Headers({ origin: ORIGIN, cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") });
    if (body) headers.set("content-type", "application/json");
    const request = new Request(`${ORIGIN}/api/auth${path}`, { method, headers, redirect: "manual", ...(body ? { body: JSON.stringify(body) } : {}) });
    const res = await app.fetch(request, { ...ENV, DB });
    for (const line of res.headers.getSetCookie()) {
      const [name, value] = line.split(";")[0]!.split(/=(.*)/s) as [string, string];
      if (value) this.jar.set(name, value);
      else this.jar.delete(name);
    }
    const text = await res.text();
    return { status: res.status, text, json: text.startsWith("{") ? JSON.parse(text) : null, location: res.headers.get("location") };
  }
  async signedIn() {
    return (await this.call("GET", "/me")).status === 200;
  }
}
type Step = (DB: D1Like) => Promise<{ status: number; text: string }>;

const run = (sql: string, ...values: unknown[]) =>
  db
    .prepare(sql)
    .bind(...values)
    .run();
const count = async (table: string, where = "1") => (await db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE ${where}`).first<{ n: number }>())!.n;
const mailed = (to: string, pattern: RegExp) => decodeURIComponent(pattern.exec(sent.findLast((mail) => mail.to === to)!.text)![1]!);
async function codeFor(email: string): Promise<string> {
  await new Browser().call("POST", "/email-otp/send-verification-otp", { email, type: "sign-in" });
  return mailed(email, /\b(\d{6})\b/);
}
async function linkFor(email: string): Promise<string> {
  await new Browser().call("POST", "/sign-in/magic-link", { email });
  return mailed(email, /#magic-token=(\S+)/);
}
async function byCode(email = ADA): Promise<Browser> {
  const browser = new Browser();
  const res = await browser.call("POST", "/sign-in/email-otp", { email, otp: await codeFor(email), name: "Ada" });
  expect(res.status, res.text).toBe(200);
  return browser;
}
const login = (password: string, email = ADA, browser = new Browser()) => browser.call("POST", "/login", { email, password });
async function resetToken(): Promise<string> {
  await new Browser().call("POST", "/request-password-reset", { email: ADA, redirectTo: "/" });
  return mailed(ADA, /#reset-token=(\S+)/);
}
/** Ada, proven, with the first password and no session. */
async function withPassword(): Promise<void> {
  await byCode();
  const res = await new Browser().call("POST", "/reset-password", { token: await resetToken(), newPassword: FIRST });
  expect(res.status, res.text).toBe(200);
}

/** The database, told before each step (a statement or a batch). */
function stepping(before: (sql: string) => Promise<void>, after: (sql: string) => Promise<void> = async () => {}): D1Like {
  const plain = (target: any, key: string | symbol) => (typeof target[key] === "function" ? target[key].bind(target) : target[key]);
  const raw = new WeakMap<object, object>();
  const watched = (statement: any, sql: string): any => {
    const proxy = new Proxy(statement, {
      get: (target, key) => {
        if (key === "bind") return (...values: unknown[]) => watched(target.bind(...values), sql);
        if (!["all", "run", "first", "raw"].includes(String(key))) return plain(target, key);
        return async (...args: unknown[]) => {
          await before(sql);
          const result = await target[key](...args);
          await after(sql);
          return result;
        };
      },
    });
    raw.set(proxy, statement);
    return proxy;
  };
  return new Proxy(db as any, {
    get: (target, key) => {
      if (key === "prepare") return (sql: string) => watched(target.prepare(sql), sql);
      if (key !== "batch") return plain(target, key);
      return async (statements: object[]) => {
        await before("batch");
        return target.batch(statements.map((statement) => raw.get(statement) ?? statement));
      };
    },
  });
}

/** Holds a request once, right before (or after) the first statement that matches, while `meanwhile` runs. */
function holding(match: RegExp, meanwhile: () => Promise<unknown>, when: "before" | "after" = "before"): { DB: D1Like; ran: () => boolean } {
  let ran = false;
  // Better Auth keeps a request's state in async storage: the other request must not find this one's.
  const outside = AsyncLocalStorage.snapshot();
  const once = async (sql: string) => {
    if (ran || !match.test(sql)) return;
    ran = true;
    await outside(meanwhile);
  };
  return { DB: when === "before" ? stepping(once) : stepping(async () => {}, once), ran: () => ran };
}

/** Where a request stops: before the nth of its steps that `counts`. */
interface Stop {
  nth: number;
  counts: (sql: string) => boolean;
}
const anyStep = () => true;
const aWrite = (sql: string) => /^\s*(insert|update|delete|batch)/i.test(sql);

/**
 * `one` runs until its stop, then `two` until its own (or its end), then `one` to its end and `two` to its end. Says whether
 * each has that stop.
 */
async function interleave(one: Step, two: Step, oneStop: Stop, twoStop: Stop | null) {
  const signal = () => {
    let give = () => {};
    const given = new Promise<void>((resolve) => (give = resolve));
    return { given, give };
  };
  const [oneStopped, twoStopped, oneDone] = [signal(), signal(), signal()];
  const reached = [false, false];
  const stopping = (which: 0 | 1, stop: Stop | null, stopped: () => void, resume: Promise<void>) => {
    let steps = 0;
    return stepping(async (sql) => {
      if (!stop?.counts(sql) || ++steps !== stop.nth) return;
      reached[which] = true;
      stopped();
      await resume;
    });
  };
  const first = one(stopping(0, oneStop, oneStopped.give, twoStopped.given)).finally(() => (oneStopped.give(), oneDone.give()));
  await oneStopped.given;
  const second = two(stopping(1, twoStop, twoStopped.give, oneDone.given)).finally(twoStopped.give);
  const [a, b] = await Promise.all([first, second]);
  return { a, b, reached };
}

/** Before every step of one request the whole of the other. */
const WHOLE = { one: anyStep, two: null };
/** Stopped at every write, one half of each in turn. */
const HALVES = { one: aWrite, two: aWrite };

/** Every such order of two requests, either one first. `prepare` starts from an empty database and gives both, and the check. */
async function everyOrder(
  prepare: () => Promise<{ one: Step; two: Step; check: (one: number, two: number) => Promise<void> }>,
  orderings: Array<{ one: Stop["counts"]; two: Stop["counts"] | null }> = [WHOLE],
): Promise<number> {
  let orders = 0;
  for (const swapped of [false, true]) {
    for (const held of orderings) {
      for (let i = 1, more = true; more; i++) {
        for (let j = 1; ; j++) {
          await empty();
          const { one, two, check } = await prepare();
          const stops = [{ nth: i, counts: held.one }, held.two && { nth: j, counts: held.two }] as const;
          const { a, b, reached } = await (swapped ? interleave(two, one, ...stops) : interleave(one, two, ...stops));
          const [first, second] = swapped ? [b, a] : [a, b];
          try {
            await check(first.status, second.status);
          } catch (error) {
            const where = `${swapped ? "two" : "one"} first, held at ${i} and ${held.two ? j : "its end"}`;
            throw new Error(`${where} (${first.status} ${first.text} / ${second.status} ${second.text}): ${String(error)}`, { cause: error });
          }
          orders++;
          more = reached[0]!;
          if (!reached[1] || !more) break;
        }
      }
    }
  }
  return orders;
}

const TABLES = ["two_factor", "passkey", "verification", "account", "session", "user", "px_rate_limits"];
async function empty(): Promise<void> {
  sent.length = 0;
  await db.batch(TABLES.map((table) => db.prepare(`DELETE FROM "${table}"`)));
}
beforeAll(async () => {
  for (const table of TABLES) await run(`DROP TABLE IF EXISTS "${table}"`);
  for (const sql of [migration1, migration2, migration3, migration4, PX_RATE_LIMITS_DDL]) await applyMigration(db, sql);
});
beforeEach(async () => {
  expect.hasAssertions();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await empty();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const MINUTES = 120_000;

test.each([
  ["an emailed code", async () => ({ path: "/sign-in/email-otp", body: { email: ADA, otp: await codeFor(ADA) } })],
  ["an emailed link", async () => ({ path: "/magic-link/confirm", body: { token: await linkFor(ADA) } })],
  ["a password reset", async () => ({ path: "/reset-password", body: { token: await resetToken(), newPassword: SECOND } })],
] as const)(
  "a sign-up leaves neither a session nor a password on an account whose email %s proves, in every order",
  async (what, start) => {
    // The sign-up is held once the user is there: a link and a reset are only sent to an email that has one.
    for (const [match, when] of [
      [/insert into "user"/i, "after"],
      [/insert (or ignore )?into "account"/i, "before"],
      [/insert (or ignore )?into "account"/i, "after"],
      [/insert into "session"/i, "before"],
      [/insert into "session"/i, "after"],
      [/^DELETE FROM "session" WHERE "id" = \? AND NOT EXISTS/, "after"],
    ] as const) {
      await empty();
      const [signingUp, owner] = [new Browser(), new Browser()];
      const held = holding(
        match,
        async () => {
          const { path, body } = await start();
          const res = await owner.call("POST", path, body);
          expect(res.status, res.text).toBe(200);
        },
        when,
      );
      await signingUp.call("POST", "/signup", { email: ADA, password: FIRST }, held.DB);
      const at = `${match} ${when}`;
      expect(held.ran(), at).toBe(true);
      expect([await signingUp.signedIn(), (await login(FIRST)).status], at).toEqual([false, 401]);
      if (what === "a password reset") expect((await login(SECOND, ADA, owner)).status, at).toBe(200);
      expect([await owner.signedIn(), await count("session"), await count("user")], at).toEqual([true, 1, 1]);
    }
  },
  MINUTES,
);

test(
  "a sign-up and a first sign-in by emailed code, in every order of their steps",
  async () => {
    const orders = await everyOrder(async () => {
      const [signingUp, owner] = [new Browser(), new Browser()];
      const otp = await codeFor(ADA);
      return {
        one: (DB) => signingUp.call("POST", "/signup", { email: ADA, password: FIRST }, DB),
        two: (DB) => owner.call("POST", "/sign-in/email-otp", { email: ADA, otp }, DB),
        check: async (_signUp, code) => {
          // Both looked for the user before either made it: the code is used up, and the next one works.
          if (code !== 200) await owner.call("POST", "/sign-in/email-otp", { email: ADA, otp: await codeFor(ADA) });
          expect([await signingUp.signedIn(), (await login(FIRST)).status, await owner.signedIn()]).toEqual([false, 401, true]);
          expect([await count("account"), await count("session")]).toEqual([0, 1]);
        },
      };
    }, [WHOLE, HALVES]);
    expect(orders).toBeGreaterThan(20);
  },
  MINUTES,
);

test(
  "a sign-in with the old password and a password reset, in every order of their steps",
  async () => {
    const orders = await everyOrder(async () => {
      await withPassword();
      const other = new Browser();
      const token = await resetToken();
      return {
        one: (DB) => other.call("POST", "/login", { email: ADA, password: FIRST }, DB),
        two: (DB) => new Browser().call("POST", "/reset-password", { token, newPassword: SECOND }, DB),
        check: async (_login, reset) => {
          expect([reset, await other.signedIn(), await count("session")]).toEqual([200, false, 0]);
          expect([(await login(FIRST)).status, (await login(SECOND)).status]).toEqual([401, 200]);
        },
      };
    });
    expect(orders).toBeGreaterThan(20);
  },
  MINUTES,
);

test(
  "a sign-in with the old password and a password change that signs the others out, in every order of their steps",
  async () => {
    const orders = await everyOrder(async () => {
      await withPassword();
      const [other, owner] = [new Browser(), await byCode()];
      return {
        one: (DB) => other.call("POST", "/login", { email: ADA, password: FIRST }, DB),
        two: (DB) => owner.call("POST", "/change-password", { currentPassword: FIRST, newPassword: SECOND, revokeOtherSessions: true }, DB),
        check: async (_login, change) => {
          expect([change, await other.signedIn(), await owner.signedIn(), await count("session")]).toEqual([200, false, true, 1]);
          expect([(await login(FIRST)).status, (await login(SECOND)).status]).toEqual([401, 200]);
        },
      };
    });
    expect(orders).toBeGreaterThan(20);
  },
  MINUTES,
);

test.each([true, false])(
  "a password change under way does not outlive a password reset, in every order of their steps (others signed out: %s)",
  async (revokeOtherSessions) => {
    const orders = await everyOrder(async () => {
      await withPassword();
      const other = await byCode();
      const token = await resetToken();
      return {
        one: (DB) => other.call("POST", "/change-password", { currentPassword: FIRST, newPassword: THIRD, revokeOtherSessions }, DB),
        two: (DB) => new Browser().call("POST", "/reset-password", { token, newPassword: SECOND }, DB),
        check: async (_change, reset) => {
          // The change ends reset links too, when it signs the others out: the user asks for another.
          if (reset !== 200) {
            expect([reset, revokeOtherSessions]).toEqual([400, true]);
            expect((await new Browser().call("POST", "/reset-password", { token: await resetToken(), newPassword: SECOND })).status).toBe(200);
          }
          expect([await other.signedIn(), await count("session")]).toEqual([false, 0]);
          expect([(await login(FIRST)).status, (await login(THIRD)).status, (await login(SECOND)).status]).toEqual([401, 401, 200]);
        },
      };
    });
    expect(orders).toBeGreaterThan(20);
  },
  MINUTES,
);

test.each([
  [
    "a password change that signs the others out",
    async (other: Browser, DB: D1Like) => other.call("POST", "/change-password", { currentPassword: FIRST, newPassword: THIRD, revokeOtherSessions: true }, DB),
  ],
  [
    "a password reset from the old mailbox",
    async (_other: Browser, DB: D1Like, token: string) => new Browser().call("POST", "/reset-password", { token, newPassword: THIRD }, DB),
  ],
] as const)(
  "%s and an email change: only one of them happens, in every order of their steps",
  async (_what, start) => {
    const orders = await everyOrder(async () => {
      await withPassword();
      const [other, owner] = [await byCode(), await byCode()];
      const token = await resetToken();
      await owner.call("POST", "/email-change/request", { newEmail: NEW });
      const code = mailed(NEW, /\b(\d{6})\b/);
      return {
        one: (DB) => start(other, DB, token),
        two: (DB) => owner.call("POST", "/email-change/confirm", { newEmail: NEW, code }, DB),
        check: async (_one, change) => {
          const changed = (await count("user", `"email" = '${NEW}'`)) === 1;
          expect(changed).toBe(change === 200);
          // Changed: nobody else stays, and the password is still the one from before. The other request may have signed the
          // owner out just before it was refused; the new email signs in.
          if (changed) {
            expect([await other.signedIn(), await count("session")]).toEqual([false, (await owner.signedIn()) ? 1 : 0]);
            await byCode(NEW);
            expect((await login(FIRST, NEW)).status).toBe(200);
          }
          expect((await login(changed ? THIRD : FIRST, changed ? NEW : ADA)).status).toBe(401);
        },
      };
    });
    expect(orders).toBeGreaterThan(20);
  },
  MINUTES,
);

const CHALLENGES = `"identifier" LIKE 'two-factor:%'`;
const turnOnTwoFactor = () =>
  run(`INSERT INTO "two_factor" ("userId", "secret", "recoveryCodes", "enabledAt", "createdAt") SELECT "id", 'x', '', '2026', '2026' FROM "user"`);

test("with two-factor on, a first step with the old password starts no second one once the password was reset", async () => {
  await withPassword();
  await turnOnTwoFactor();
  const token = await resetToken();
  const reset = () => new Browser().call("POST", "/reset-password", { token, newPassword: SECOND });
  const held = holding(/SELECT 1 AS "on" FROM "two_factor"/, reset);
  const res = await new Browser().call("POST", "/login", { email: ADA, password: FIRST }, held.DB);
  expect([held.ran(), res.status, await count("verification", CHALLENGES)]).toEqual([true, 403, 0]);
  expect((await login(SECOND)).status).toBe(403);
  expect(await count("verification", CHALLENGES)).toBe(1);
});

/** Stores the first password in the format of Better Auth itself, which a sign-in replaces. */
async function inTheOldFormat(): Promise<void> {
  const { hashPassword } = await import("better-auth/crypto");
  await run(`UPDATE "account" SET "password" = ?`, await hashPassword(FIRST));
}

test("two sign-ins at once with a password in an older format both work, whichever stores it again first", async () => {
  await withPassword();
  for (const when of ["before", "after"] as const) {
    await inTheOldFormat();
    const [one, two] = [new Browser(), new Browser()];
    const held = holding(/insert into "session"/i, () => login(FIRST, ADA, two), when);
    const res = await one.call("POST", "/login", { email: ADA, password: FIRST }, held.DB);
    expect([held.ran(), res.status, await one.signedIn(), await two.signedIn()], when).toEqual([true, 200, true, true]);
    expect(await count("account", `"password" LIKE 'v2$%'`)).toBe(1);
  }
});

test("a sign-in with an old password in an older format ends with a password reset too", async () => {
  await withPassword();
  await inTheOldFormat();
  const token = await resetToken();
  const other = new Browser();
  const held = holding(/insert into "session"/i, () => new Browser().call("POST", "/reset-password", { token, newPassword: SECOND }));
  const res = await other.call("POST", "/login", { email: ADA, password: FIRST }, held.DB);
  expect([held.ran(), res.status, await other.signedIn(), await count("session")]).toEqual([true, 401, false, 0]);
  expect((await login(SECOND)).status).toBe(200);
});

const lost = () => Promise.reject(new Error("D1_ERROR: Network connection lost."));

test("a password written by a statement whose answer was lost counts as written", async () => {
  const signUp = holding(/^INSERT OR IGNORE INTO "account"/, lost, "after");
  const browser = new Browser();
  expect((await browser.call("POST", "/signup", { email: ADA, password: FIRST }, signUp.DB)).status).toBe(201);
  const change = holding(/^UPDATE "account" SET "password"/, lost, "after");
  expect((await browser.call("POST", "/change-password", { currentPassword: FIRST, newPassword: SECOND }, change.DB)).status).toBe(200);
  expect([signUp.ran(), change.ran(), await browser.signedIn(), await count("account"), (await login(SECOND)).status]).toEqual([true, true, true, 1, 200]);
});

test("a password change that signs the others out keeps the user signed in, and one with a wrong password changes nothing", async () => {
  await withPassword();
  const [owner, phone] = [await byCode(), await byCode()];
  const change = (currentPassword: string) => owner.call("POST", "/change-password", { currentPassword, newPassword: SECOND, revokeOtherSessions: true });
  expect([(await change(THIRD)).status, await owner.signedIn(), await phone.signedIn()]).toEqual([400, true, true]);
  expect([(await change(FIRST)).status, await owner.signedIn(), await phone.signedIn()]).toEqual([200, true, false]);
});

test("a proven account keeps its password and its other sessions when its user signs in by code or link", async () => {
  await withPassword();
  const phone = await byCode();
  await byCode();
  expect((await new Browser().call("POST", "/magic-link/confirm", { token: await linkFor(ADA) })).status).toBe(200);
  expect([await phone.signedIn(), await count("session"), (await login(FIRST)).status]).toEqual([true, 3, 200]);
});

test("an email change asked in a session that ends meanwhile changes nothing", async () => {
  await withPassword();
  const other = await byCode();
  await other.call("POST", "/email-change/request", { newEmail: NEW });
  const token = await resetToken();
  const held = holding(/from "user" where "user"."email"|from "user" where "email"/i, () =>
    new Browser().call("POST", "/reset-password", { token, newPassword: SECOND }),
  );
  const res = await other.call("POST", "/email-change/confirm", { newEmail: NEW, code: mailed(NEW, /\b(\d{6})\b/) }, held.DB);
  expect([held.ran(), res.status, await count("user", `"email" = '${ADA}'`), (await login(SECOND)).status]).toEqual([true, 401, 1, 200]);
});

test("a sign-in with a passkey that is removed meanwhile gives no session", async () => {
  const owner = await byCode();
  const authenticator = new SoftwareAuthenticator();
  const register = await owner.call("GET", "/passkey/generate-register-options");
  const added = await owner.call("POST", "/passkey/verify-registration", { response: await authenticator.create(register.json, ORIGIN), name: "Key" });
  expect(added.status, added.text).toBe(200);
  const signIn = async (DB: D1Like) => {
    const phone = new Browser();
    const options = await phone.call("GET", "/passkey/generate-authenticate-options");
    const res = await phone.call("POST", "/passkey/verify-authentication", { response: await authenticator.get(options.json, ORIGIN) }, DB);
    return [res.status, await phone.signedIn()];
  };
  expect(await signIn(db)).toEqual([200, true]);
  const held = holding(/insert into "session"/i, () => owner.call("POST", "/passkey/delete-passkey", { id: added.json.id }));
  expect(await signIn(held.DB)).toEqual([401, false]);
  expect([held.ran(), await owner.signedIn(), await count("passkey")]).toEqual([true, true, 0]);
});

/** GitHub, for a user whose email it has not verified, or has. */
function answersOfGithub(verified = false): void {
  vi.stubGlobal("fetch", async (input: Request | string | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/login/oauth/access_token")) return Response.json({ access_token: "gho_x", token_type: "bearer", scope: "user:email" });
    if (url.endsWith("api.github.com/user")) return Response.json({ id: 4242, login: "someone", name: "Someone", email: ADA });
    if (url.endsWith("api.github.com/user/emails")) return Response.json([{ email: ADA, primary: true, verified }]);
    throw new Error(`unexpected fetch ${url}`);
  });
}
async function github(browser: Browser, DB: D1Like = db) {
  const start = await browser.call("POST", "/sign-in/social", { provider: "github", callbackURL: "/", errorCallbackURL: "/" });
  return browser.call("GET", `/callback/github?code=abc&state=${new URL(start.json.url).searchParams.get("state")}`, undefined, DB);
}

test("a first sign-in with a provider that did not verify the email leaves nothing on an account whose email is proven meanwhile", async () => {
  answersOfGithub();
  for (const [match, when] of [
    [/insert into "user"/i, "after"],
    [/insert into "account"/i, "after"],
    [/insert into "session"/i, "before"],
    [/insert into "session"/i, "after"],
  ] as const) {
    await empty();
    const other = new Browser();
    let owner = new Browser();
    const held = holding(match, async () => (owner = await byCode()), when);
    await github(other, held.DB);
    const at = `${match} ${when}`;
    expect([held.ran(), await other.signedIn(), await owner.signedIn()], at).toEqual([true, false, true]);
    expect([await count("account"), await count("session")], at).toEqual([0, 1]);
    const again = new Browser();
    await github(again);
    expect(await again.signedIn(), at).toBe(false);
  }
});

test("a provider's sign-in whose check was answered late says that the provider is no longer linked", async () => {
  answersOfGithub(true);
  await github(new Browser());
  expect(await count("account")).toBe(1);
  // The provider is unlinked before the session is stored; the check removes the session, and its first answer is lost.
  let answers = 0;
  const DB = stepping(
    async (sql) => void (/insert into "session"/i.test(sql) && (await run('DELETE FROM "account"'))),
    async (sql) => {
      if (sql.startsWith('DELETE FROM "session" WHERE "id" = ? AND NOT EXISTS') && ++answers === 1) await lost();
    },
  );
  const browser = new Browser();
  const res = await github(browser, DB);
  expect([answers, await browser.signedIn(), await count("session")]).toEqual([2, false, 1]);
  expect(res.location).toMatch(/error=unable_to_link_account/);
});

test("a password reset that proves the email leaves only the new password, as a first emailed code leaves nothing", async () => {
  answersOfGithub();
  const other = new Browser();
  await github(other);
  expect(await other.signedIn()).toBe(true);
  expect((await new Browser().call("POST", "/reset-password", { token: await resetToken(), newPassword: SECOND })).status).toBe(200);
  const again = new Browser();
  await github(again);
  expect([await other.signedIn(), await again.signedIn(), await count("account"), (await login(SECOND)).status]).toEqual([false, false, 1, 200]);
});

test("a sign-in that its account's deletion overtakes gives no session", async () => {
  await withPassword();
  const owner = await byCode();
  const held = holding(/insert into "session"/i, () => owner.call("POST", "/account/delete", {}));
  const other = new Browser();
  const res = await other.call("POST", "/login", { email: ADA, password: FIRST }, held.DB);
  expect([held.ran(), res.status >= 400, await other.signedIn(), await count("user"), await count("session")]).toEqual([true, true, false, 0, 0]);
});

test("of two first sign-ins with a provider that did not verify the email, neither stays once the email is proven", async () => {
  answersOfGithub();
  const [one, two] = [new Browser(), new Browser()];
  let owner = new Browser();
  // The second looked for the user before the first made it, so it goes on with that one.
  let step = 0;
  const DB = stepping(async (sql) => {
    if (step === 0 && /insert into "user"/i.test(sql)) {
      step = 1;
      await github(one);
    } else if (step === 1 && /insert into "account"/i.test(sql)) {
      step = 2;
      owner = await byCode();
    }
  });
  await github(two, DB);
  const again = new Browser();
  await github(again);
  expect([step, await one.signedIn(), await two.signedIn(), await again.signedIn(), await owner.signedIn()]).toEqual([2, false, false, false, true]);
  expect([await count("account"), await count("session")]).toEqual([0, 1]);
});

test("a provider's sign-in rests on the account it came with, not on another one of that provider", async () => {
  answersOfGithub(true);
  const owner = new Browser();
  await github(owner);
  const replaced = () => run(`UPDATE "account" SET "accountId" = '777'`);
  const held = holding(/insert into "session"/i, replaced);
  const other = new Browser();
  await github(other, held.DB);
  expect([held.ran(), await other.signedIn(), await owner.signedIn(), await count("session")]).toEqual([true, false, true, 1]);
});

test("with two-factor on, a waiting sign-in ends with its provider, and one with an older hash with its password", async () => {
  answersOfGithub(true);
  await withPassword();
  await github(new Browser());
  const owner = await byCode();
  await turnOnTwoFactor();
  await github(new Browser());
  expect(await count("verification", CHALLENGES)).toBe(1);
  const linked = await db.prepare(`SELECT "id" FROM "account" WHERE "providerId" = 'github'`).first<{ id: string }>();
  const res = await owner.call("POST", "/unlink-account", { providerId: "github", accountId: linked!.id });
  expect([res.status, await count("verification", CHALLENGES)], res.text).toEqual([200, 0]);

  await inTheOldFormat();
  const token = await resetToken();
  const reset = () => new Browser().call("POST", "/reset-password", { token, newPassword: SECOND });
  const held = holding(/^batch$/, reset);
  expect((await new Browser().call("POST", "/login", { email: ADA, password: FIRST }, held.DB)).status).toBe(403);
  expect([held.ran(), await count("verification", CHALLENGES)]).toEqual([true, 0]);
});

test.each([true, false])(
  "a password change goes on when a sign-in renews the format of the old hash meanwhile (others signed out: %s)",
  async (revokeOtherSessions) => {
    await withPassword();
    await inTheOldFormat();
    const owner = await byCode();
    const held = holding(/^(batch$|UPDATE "account" SET "password" = )/, () => login(FIRST));
    const res = await owner.call("POST", "/change-password", { currentPassword: FIRST, newPassword: SECOND, revokeOtherSessions }, held.DB);
    expect([held.ran(), res.status, await owner.signedIn()], res.text).toEqual([true, 200, true]);
    expect([(await login(FIRST)).status, (await login(SECOND)).status]).toEqual([401, 200]);
  },
);

test(
  "the same password change sent twice keeps the user signed in, in every order of the steps",
  async () => {
    const orders = await everyOrder(async () => {
      await withPassword();
      const owner = await byCode();
      const change: Step = (DB) => owner.call("POST", "/change-password", { currentPassword: FIRST, newPassword: SECOND, revokeOtherSessions: true }, DB);
      return {
        one: change,
        two: change,
        check: async (one, two) => {
          expect([one, two]).toContain(200);
          // One that reads its session only after the other replaced it is told to sign in, and clears the cookie.
          if (one === 200 && two === 200) expect(await owner.signedIn()).toBe(true);
          expect([await count("session"), (await login(SECOND)).status]).toEqual([1, 200]);
        },
      };
    });
    expect(orders).toBeGreaterThan(20);
  },
  MINUTES,
);

test("a password change that finds itself done still signs the others out", async () => {
  await withPassword();
  const [owner, phone, other] = [await byCode(), await byCode(), new Browser()];
  const change = (browser: Browser, revokeOtherSessions: boolean, DB?: D1Like) =>
    browser.call("POST", "/change-password", { currentPassword: FIRST, newPassword: SECOND, revokeOtherSessions }, DB);
  // The phone's change is about to write when the owner's ends the sessions; a sign-in with the old password comes between.
  let ownersWrite = () => {};
  const phoneWrote = new Promise<void>((resolve) => (ownersWrite = resolve));
  let owners: ReturnType<typeof change> | undefined;
  const phones = holding(
    /^UPDATE "account" SET "password" = /,
    () =>
      new Promise<void>((resolve) => {
        const held = holding(/^batch$/, async () => {
          expect((await login(FIRST, ADA, other)).status).toBe(200);
          resolve();
          await phoneWrote;
        });
        owners = change(owner, true, held.DB);
      }),
  );
  expect((await change(phone, false, phones.DB)).status).toBe(200);
  ownersWrite();
  expect((await owners!).status).toBe(200);
  expect([await other.signedIn(), await owner.signedIn(), await count("session")]).toEqual([false, true, 1]);
});

test("an email change whose answer was lost is finished, also when its session ended since", async () => {
  await withPassword();
  const owner = await byCode();
  await owner.call("POST", "/email-change/request", { newEmail: NEW });
  let writes = 0;
  const DB = new Proxy(db as any, {
    get: (target, key) => {
      if (key !== "batch") return typeof target[key] === "function" ? target[key].bind(target) : target[key];
      return async (statements: object[]) => {
        const answer = await target.batch(statements);
        if (statements.length !== 3 || ++writes > 1) return answer;
        await run('DELETE FROM "session"');
        return lost();
      };
    },
  });
  const res = await owner.call("POST", "/email-change/confirm", { newEmail: NEW, code: mailed(NEW, /\b(\d{6})\b/) }, DB);
  expect([writes, res.status, await count("user", `"email" = '${NEW}'`), sent.at(-1)!.kind], res.text).toEqual([2, 200, 1, "email-changed"]);
});
