import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, expect, it } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration } from "@tangebricks/sdk";
import type { AuthUser, D1Like, TransactionalEmail, TransactionalEmailSender } from "@tangebricks/sdk";
import { declaredRoutes } from "./support/declared-routes.ts";
import manifest from "../bricks/core-auth/brick.manifest.json";
import migration1 from "../bricks/core-auth/migrations/0001_core_auth.sql?raw";
import migration2 from "../bricks/core-auth/migrations/0002_passkeys.sql?raw";
import migration3 from "../bricks/core-auth/migrations/0003_two_factor.sql?raw";
import migration4 from "../bricks/core-auth/migrations/0004_one_account_per_provider_identity.sql?raw";
import { createAuthRoutes, sessionMiddleware } from "../bricks/core-auth/src/index.ts";
import type { AuthEnv, AuthRoutesOptions } from "../bricks/core-auth/src/index.ts";
import { totpCode, totpStep } from "../bricks/core-auth/src/totp.ts";

// Story 15.12: what the manifest says about each route is what the route takes and answers.
const db = env.DB as unknown as D1Like;
const TEST_ENV: AuthEnv = {
  DB: db,
  BETTER_AUTH_SECRET: "test-better-auth-secret-key-0123456789abcdef",
  GITHUB_CLIENT_ID: "github-test-client-id",
  GITHUB_CLIENT_SECRET: "github-test-client-secret",
};
const PASSWORD = "correct horse battery";
let mails: TransactionalEmail[];

beforeEach(async () => {
  expect.hasAssertions();
  mails = [];
  for (const table of ["two_factor", "passkey", "verification", "account", "session", "user", "px_rate_limits"])
    await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
  for (const sql of [migration1, migration2, migration3, migration4, PX_RATE_LIMITS_DDL]) await applyMigration(db, sql);
});

function appWith(options: AuthRoutesOptions = {}) {
  const app = new Hono<{ Bindings: AuthEnv }>();
  app.use("/api/*", sessionMiddleware);
  return app.route("/api", createAuthRoutes(options));
}
const mailer: TransactionalEmailSender = {
  send: async (_env, mail) => {
    mails.push(mail);
    return { status: "stored", id: String(mails.length), delivered: false };
  },
};

it("every route takes and answers what the manifest declares", async () => {
  const declared = declaredRoutes(manifest, {
    unseen: { "POST /auth/magic-link/confirm 200 answer.user.displayName: null": "a user always has a name in the database, an empty one when none was given" },
  });
  declared.sameAs(createAuthRoutes());
  const app = appWith({ authProfile: "paid", mailer, turnstileSiteKey: "site-key" });
  const call = declared.sender(app, TEST_ENV, "/api");
  const page = { origin: "http://localhost" };
  const as = (token: string) => ({ authorization: `Bearer ${token}` });
  /** One request to the library's own part of the API, which is not declared. */
  const library = async (path: string, body: object): Promise<{ status: number; json: any }> => {
    const headers = { ...page, "content-type": "application/json" };
    const response = await app.request(`http://localhost/api/auth${path}`, { method: "POST", headers, body: JSON.stringify(body) }, TEST_ENV);
    return { status: response.status, json: await response.json() };
  };
  const mailed = (kind: string, to: string, pattern: RegExp) =>
    decodeURIComponent(pattern.exec(mails.findLast((mail) => mail.kind === kind && mail.to === to)?.text ?? "")?.[1] ?? `no ${kind} mail`);
  /** Signs in, or up, with an emailed code. */
  const byCode = async (email: string) => {
    await library("/email-otp/send-verification-otp", { email, type: "sign-in" });
    return library("/sign-in/email-otp", { email, otp: mailed("email-otp", email, /\b(\d{6})\b/), name: "Ann" });
  };

  /** A code of the authenticator app that works now: the used one is forgotten first, as if time had passed. */
  const appCode = async (secret: string) => {
    await db.prepare('UPDATE "two_factor" SET "lastUsedStep" = 0').run();
    return totpCode(secret, totpStep(Date.now()));
  };

  await call("GET /auth/methods", {});
  await declared.sender(appWith(), TEST_ENV, "/api")("GET /auth/methods", {});

  // Accounts with a password: the name in either field, or none. Each is deleted in the end.
  const eve = { email: "eve@example.test", password: PASSWORD };
  const named = await call("POST /auth/signup", page, { body: { ...eve, displayName: "Eve" } });
  const finn = await call("POST /auth/signup", page, { body: { email: "finn@example.test", password: PASSWORD, name: "Finn" } });
  const nameless = await call("POST /auth/signup", page, { body: { email: "gus@example.test", password: PASSWORD } });
  expect([named, finn, nameless].map((made) => made.user.displayName)).toEqual(["Eve", "Finn", "gus"]);
  const login = await call("POST /auth/login", page, { body: eve });
  await call("POST /auth/logout", as(login.token));
  await call("POST /auth/account/delete", as(finn.token));
  await call("POST /auth/account/delete", as(nameless.token), { body: {} });

  // Who is signed in; and a user that another identity of the app set, who has no session here and maybe no email.
  await call("GET /auth/me", as(named.token));
  const other = new Hono<{ Bindings: AuthEnv; Variables: { user?: AuthUser } }>();
  other.use("*", async (c, next) => {
    c.set("user", { uid: "usr_other" });
    await next();
  });
  other.route("/api", createAuthRoutes());
  await declared.sender(other, TEST_ENV, "/api")("GET /auth/me", {});

  // A sign-in link, and the sessions of one user: one from a browser with an address, and one that sent neither.
  await byCode("ann@example.test");
  await library("/sign-in/magic-link", { email: "ann@example.test" });
  const token = mailed("magic-link", "ann@example.test", /#magic-token=(\S+)/);
  await call("POST /auth/magic-link/confirm", { ...page, "user-agent": "Mozilla/5.0", "cf-connecting-ip": "203.0.113.7" }, { body: { token } });
  const ann = (await byCode("ann@example.test")).json.token as string;
  const { sessions } = await call("GET /auth/sessions", as(ann));
  expect(sessions).toHaveLength(3);
  await call("DELETE /auth/sessions/:id", as(ann), { values: { id: sessions[1].id } });
  expect((await call("POST /auth/sessions/revoke-others", as(ann))).revoked).toBe(1);

  // A new email, without a second factor.
  const changeEmail = async (newEmail: string, more: { twoFactorCode?: string } = {}) => {
    await call("POST /auth/email-change/request", as(ann), { body: { newEmail } });
    const code = mailed("email-change", newEmail, /\b(\d{6})\b/);
    await call("POST /auth/email-change/confirm", as(ann), { body: { newEmail, code, ...more } });
  };
  await changeEmail("ann.two@example.test");

  // Two-factor sign-in: turned on, used, and needed for what follows.
  await call("GET /auth/two-factor", as(ann));
  const { secret } = await call("POST /auth/two-factor/setup", as(ann));
  await call("POST /auth/two-factor/enable", as(ann), { body: { code: await appCode(secret) } });
  await call("GET /auth/two-factor", as(ann));
  await call("POST /auth/two-factor/recovery-codes", as(ann), { body: { code: await appCode(secret) } });
  await changeEmail("ann.three@example.test", { twoFactorCode: await appCode(secret) });
  const stopped = await byCode("ann.three@example.test");
  expect(stopped).toMatchObject({ status: 403, json: { code: "TWO_FACTOR_REQUIRED" } });
  const { challenge } = stopped.json.twoFactor;
  const second = await call("POST /auth/two-factor/verify", page, { body: { challenge, code: await appCode(secret) } });
  await call("POST /auth/two-factor/disable", as(second.token), { body: { code: await appCode(secret) } });
  const again = await call("POST /auth/two-factor/setup", as(ann));
  await call("POST /auth/two-factor/enable", as(ann), { body: { code: await appCode(again.secret) } });
  await call("POST /auth/account/delete", as(ann), { body: { twoFactorCode: await appCode(again.secret) } });
  declared.finish();
});
