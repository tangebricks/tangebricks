import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, test } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration } from "@tangebricks/sdk";
import type { AccountDeletionGuard, D1Like } from "@tangebricks/sdk";
import { accountDeletionGuard, createWorkspaceRoutes } from "@tangebricks/multi-workspace";
import { createMessageRoutes, transactionalEmail } from "@tangebricks/omnichannel-outbound";
import outbox1 from "../../omnichannel-outbound/migrations/0001_omnichannel_outbound.sql?raw";
import outbox2 from "../../omnichannel-outbound/migrations/0002_sender_verification_and_credentials.sql?raw";
import outbox3 from "../../omnichannel-outbound/migrations/0003_outbox.sql?raw";
import workspaces1 from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import workspaces2 from "../../multi-workspace/migrations/0002_invite_email_expiry.sql?raw";
import authMigrationSql from "../migrations/0001_core_auth.sql?raw";
import passkeyMigrationSql from "../migrations/0002_passkeys.sql?raw";
import manifest from "../brick.manifest.json";
import { deviceLabel } from "../src/device-label.ts";
import { SESSION_TOUCH_SECONDS, STEP_UP_CHECKS, STEP_UP_SECONDS, createAuthRoutes, requireStepUp, sessionMiddleware, signedInRecently } from "../src/index.ts";
import type { AuthEnv, StepUpCheck } from "../src/index.ts";

// Story 14.7: a user's own sessions, and the step-up in front of the email change and account deletion.

const db = env.DB as unknown as D1Like;
const ORIGIN = "https://app.example.test";
const ACCESS_KEY = "sessions-access-key-0123456789";
const TEST_ENV: AuthEnv & { POC_ACCESS_KEY: string } = {
  DB: db,
  BETTER_AUTH_SECRET: "test-better-auth-secret-key-0123456789abcdef",
  POC_ACCESS_KEY: ACCESS_KEY,
  PX_ALLOWED_ORIGINS: ORIGIN,
};
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of [
    "mw_invites",
    "mw_members",
    "mw_workspaces",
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
  for (const sql of [authMigrationSql, passkeyMigrationSql, outbox1, outbox2, outbox3, workspaces1, workspaces2, PX_RATE_LIMITS_DDL])
    await applyMigration(db, sql);
});

function buildApp(options: { mailer?: boolean; guard?: AccountDeletionGuard } = {}) {
  const app = new Hono<{ Bindings: AuthEnv }>();
  app.use("/api/*", sessionMiddleware);
  app.route(
    "/api",
    createAuthRoutes({
      authProfile: "paid",
      accountDeletionGuard: options.guard ?? accountDeletionGuard,
      ...(options.mailer === false ? {} : { mailer: transactionalEmail }),
    }),
  );
  app.route("/api", createMessageRoutes());
  app.route("/api", createWorkspaceRoutes());
  return app;
}
type App = ReturnType<typeof buildApp>;

async function call(
  app: App,
  method: string,
  path: string,
  init: { token?: string; cookie?: string; body?: unknown; agent?: string; origin?: string; ip?: string; env?: AuthEnv; expected?: string } = {},
) {
  const headers = new Headers({ origin: init.origin ?? ORIGIN });
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  if (init.cookie) headers.set("cookie", init.cookie);
  if (init.ip) headers.set("cf-connecting-ip", init.ip);
  if (init.agent) headers.set("user-agent", init.agent);
  if (init.expected !== undefined) headers.set("x-expected-user", init.expected);
  if (init.body !== undefined) headers.set("content-type", "application/json");
  const res = await app.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) }),
    init.env ?? TEST_ENV,
  );
  const text = await res.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = {};
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function mails(app: App, recipient: string): Promise<Array<{ kind: string; body: string }>> {
  const res = await app.fetch(
    new Request(`${ORIGIN}/api/message-outbox?recipient=${encodeURIComponent(recipient)}`, { headers: { "x-poc-key": ACCESS_KEY } }),
    TEST_ENV,
  );
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { messages: Array<{ kind: string; body: string }> }).messages;
}
const codeIn = (body: string | undefined) => /\b(\d{6})\b/.exec(body ?? "")?.[1] ?? "";

/** Signs in (or up) by emailed code. */
async function signIn(app: App, email: string, agent = CHROME): Promise<{ token: string; userId: string; cookie: string }> {
  expect((await call(app, "POST", "/api/auth/email-otp/send-verification-otp", { body: { email, type: "sign-in" } })).status).toBe(200);
  const otp = codeIn((await mails(app, email)).find((m) => m.kind === "email-otp")?.body);
  const res = await call(app, "POST", "/api/auth/sign-in/email-otp", { body: { email, otp, name: "Test User" }, agent });
  expect(res.status).toBe(200);
  return { token: res.json.token, userId: res.json.user.id, cookie: (res.headers.get("set-cookie") ?? "").split(";")[0]! };
}

const sessionsOf = async (app: App, token: string) => (await call(app, "GET", "/api/auth/sessions", { token })).json.sessions as Array<Record<string, any>>;
const currentId = async (app: App, token: string) => (await sessionsOf(app, token)).find((s) => s.current)!.id as string;
const alive = async (app: App, token: string) => (await call(app, "GET", "/api/auth/me", { token })).status === 200;
/** Moves a session's sign-in time into the past. */
const age = async (app: App, token: string, seconds: number) => {
  const id = await currentId(app, token);
  await db
    .prepare('UPDATE "session" SET "createdAt" = ? WHERE "id" = ?')
    .bind(new Date(Date.now() - seconds * 1000).toISOString(), id)
    .run();
};
const count = async (table: string, where = "1=1") =>
  Number((await db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${where}`).first<{ n: number }>())!.n);
const emailOf = async (userId: string) => (await db.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(userId).first<{ email: string }>())?.email;

/** The database with statements that match `pattern` handed to `run` instead. */
function intercept(pattern: RegExp, run: (execute: () => Promise<any>) => Promise<unknown>): D1Like {
  return {
    batch: (statements: never[]) => db.batch(statements),
    exec: () => Promise.reject(new Error("not used")), // Better Auth knows a D1 database by batch, exec and prepare.
    prepare: (sqlText: string) => {
      const statement = db.prepare(sqlText);
      if (!pattern.test(sqlText)) return statement;
      return {
        bind: (...values: unknown[]) => {
          const hooked = () => run(() => statement.bind(...values).run());
          return { run: hooked, all: hooked, first: hooked, raw: hooked };
        },
      };
    },
  } as unknown as D1Like;
}

describe("list and revoke your own sessions (story 14.7)", () => {
  test("lists only the caller's live sessions, with device, last use and which is current, and no token in any form", async () => {
    const app = buildApp();
    const laptop = await signIn(app, "alice@example.test", CHROME);
    const phone = await signIn(app, "alice@example.test", IPHONE);
    const expired = await signIn(app, "alice@example.test");
    const bob = await signIn(app, "bob@example.test");
    await db
      .prepare('UPDATE "session" SET "expiresAt" = ? WHERE "id" = ?')
      .bind(new Date(Date.now() - 1000).toISOString(), await currentId(app, expired.token))
      .run();

    const res = await call(app, "GET", "/api/auth/sessions", { token: laptop.token });
    expect(res.status).toBe(200);
    const sessions = res.json.sessions as Array<Record<string, any>>;
    expect(sessions).toHaveLength(2);
    expect(sessions.map((s) => [s.device, s.current])).toEqual([
      ["Chrome on Windows", true],
      ["Safari on iPhone", false],
    ]);
    for (const s of sessions) {
      expect(Object.keys(s).sort()).toEqual(["current", "device", "expiresAt", "id", "ipAddress", "lastUsedAt", "signedInAt", "userAgent"]);
      expect(Number.isFinite(Date.parse(s.lastUsedAt))).toBe(true);
    }
    const stored = await db.prepare('SELECT "token" FROM "session"').all<{ token: string }>();
    for (const secret of [laptop.token, phone.token, bob.token, ...stored.results!.map((r) => r.token)]) expect(res.text).not.toContain(secret);
  });

  test("a listed id is not a credential, as a bearer token or as a cookie", async () => {
    const app = buildApp();
    const alice = await signIn(app, "alice@example.test");
    const id = await currentId(app, alice.token);
    expect((await call(app, "GET", "/api/auth/me", { token: id })).status).toBe(401);
    expect((await call(app, "GET", "/api/auth/me", { cookie: `better-auth.session_token=${id}` })).status).toBe(401);
  });

  test("a revoked session is refused on its very next request, as a bearer token and as a cookie", async () => {
    const app = buildApp();
    const keep = await signIn(app, "alice@example.test");
    const stolen = await signIn(app, "alice@example.test");
    expect((await call(app, "GET", "/api/auth/me", { cookie: stolen.cookie })).status).toBe(200);
    const res = await call(app, "DELETE", `/api/auth/sessions/${await currentId(app, stolen.token)}`, { token: keep.token });
    expect(res).toMatchObject({ status: 200, json: { ok: true } });
    expect((await call(app, "GET", "/api/auth/me", { cookie: stolen.cookie })).status).toBe(401);
    expect((await call(app, "GET", "/api/workspaces", { token: stolen.token })).status).toBe(401);
    expect(await alive(app, keep.token)).toBe(true);
  });

  test("another user's session: not listed, 404 on revoke like an unknown id, and it keeps working", async () => {
    const app = buildApp();
    const alice = await signIn(app, "alice@example.test");
    const bob = await signIn(app, "bob@example.test");
    const bobId = await currentId(app, bob.token);
    expect((await sessionsOf(app, alice.token)).map((s) => s.id)).not.toContain(bobId);
    const foreign = await call(app, "DELETE", `/api/auth/sessions/${bobId}`, { token: alice.token });
    const unknown = await call(app, "DELETE", "/api/auth/sessions/no-such-session", { token: alice.token });
    expect(foreign.status).toBe(404);
    expect(foreign.text).toBe(unknown.text);
    expect((await call(app, "POST", "/api/auth/sessions/revoke-others", { token: alice.token })).json).toEqual({ ok: true, revoked: 0 });
    expect(await alive(app, bob.token)).toBe(true);
  });

  test("revoke-others signs out all but the caller, even from an old session; revoking the current one clears its cookie", async () => {
    const app = buildApp();
    const [a, b, c] = [await signIn(app, "alice@example.test"), await signIn(app, "alice@example.test"), await signIn(app, "alice@example.test")];
    await age(app, a.token, STEP_UP_SECONDS + 60);
    expect((await call(app, "POST", "/api/auth/sessions/revoke-others", { token: a.token })).json).toEqual({ ok: true, revoked: 2 });
    expect([await alive(app, a.token), await alive(app, b.token), await alive(app, c.token)]).toEqual([true, false, false]);
    const own = await call(app, "DELETE", `/api/auth/sessions/${await currentId(app, a.token)}`, { cookie: a.cookie });
    expect(own.status).toBe(200);
    expect(own.headers.get("set-cookie")).toMatch(/better-auth\.session_token=;.*Max-Age=0/i);
    expect(await alive(app, a.token)).toBe(false);
  });

  test("last use moves at most once per SESSION_TOUCH_SECONDS, and never the sign-in time", async () => {
    const app = buildApp();
    const alice = await signIn(app, "alice@example.test");
    const id = await currentId(app, alice.token);
    const row = () => db.prepare('SELECT "updatedAt", "createdAt" FROM "session" WHERE "id" = ?').bind(id).first<{ updatedAt: string; createdAt: string }>();
    const set = (secondsAgo: number) => {
      const at = new Date(Date.now() - secondsAgo * 1000).toISOString();
      return db
        .prepare('UPDATE "session" SET "updatedAt" = ? WHERE "id" = ?')
        .bind(at, id)
        .run()
        .then(() => at);
    };
    const before = (await row())!;
    const recent = await set(SESSION_TOUCH_SECONDS - 30);
    await alive(app, alice.token);
    expect((await row())!.updatedAt).toBe(recent);
    await set(SESSION_TOUCH_SECONDS + 1);
    await alive(app, alice.token);
    const after = (await row())!;
    expect(Date.now() - Date.parse(after.updatedAt)).toBeLessThan(30_000);
    expect(after.createdAt).toBe(before.createdAt);
    // Several requests at once: only one of them writes.
    await set(SESSION_TOUCH_SECONDS + 1);
    let writes = 0;
    const DB = intercept(/^UPDATE "session" SET "updatedAt"/, async (execute) => {
      const result = await execute();
      writes += Number(result.meta?.changes ?? 0);
    });
    await Promise.all(Array.from({ length: 5 }, () => call(app, "GET", "/api/workspaces", { token: alice.token, env: { ...TEST_ENV, DB } })));
    expect(writes).toBe(1);
  });

  test("no session, a forged one, and a user another identity set are all refused on every route", async () => {
    const app = buildApp();
    const foreign = new Hono<{ Bindings: AuthEnv }>();
    foreign.use("*", async (c, next) => {
      c.set("user" as never, { uid: "someone", email: "someone@example.test" } as never);
      await next();
    });
    foreign.route("/api", createAuthRoutes({ mailer: transactionalEmail }));
    const routes = manifest.httpRoutes.filter((r) => /^\/auth\/(sessions|email-change|account)/.test(r.path));
    expect(routes).toHaveLength(6);
    for (const { method, path } of routes) {
      const url = `/api${path.replace(":id", "x")}`;
      const body = method === "POST" ? { body: { newEmail: "x@example.test", code: "123456" } } : {};
      expect((await call(app, method, url, body)).status, url).toBe(401);
      expect((await call(app, method, url, { ...body, token: "forged" })).status, url).toBe(401);
      expect((await call(foreign as unknown as App, method, url, body)).status, url).toBe(401);
    }
  });

  test("a cookie write from another origin is refused", async () => {
    const app = buildApp();
    const alice = await signIn(app, "alice@example.test");
    for (const path of ["/api/auth/account/delete", "/api/auth/sessions/revoke-others"]) {
      expect((await call(app, "POST", path, { cookie: alice.cookie, origin: "https://evil.example" })).status).toBe(403);
    }
    expect(await alive(app, alice.token)).toBe(true);
  });

  test("device labels", () => {
    expect(deviceLabel(CHROME.replace("Safari/537.36", "Safari/537.36 Edg/140.0"))).toBe("Edge on Windows");
    expect(deviceLabel("curl/8.0")).toBe("Unknown device");
    expect(deviceLabel(null)).toBe("Unknown device");
  });
});

describe("step-up (story 14.7)", () => {
  const old = STEP_UP_SECONDS + 60;

  test("an old session is refused the email change and the deletion; a fresh sign-in by emailed code (no passkey) is let through", async () => {
    const app = buildApp();
    const alice = await signIn(app, "alice@example.test");
    // A code asked for while fresh does not help once the session is old.
    expect((await call(app, "POST", "/api/auth/email-change/request", { token: alice.token, body: { newEmail: "new@example.test" } })).status).toBe(200);
    const code = codeIn((await mails(app, "new@example.test"))[0]?.body);
    await age(app, alice.token, old);
    for (const [path, body] of [
      ["/api/auth/email-change/request", { newEmail: "new@example.test" }],
      ["/api/auth/email-change/confirm", { newEmail: "new@example.test", code }],
      ["/api/auth/account/delete", undefined],
    ] as const) {
      const res = await call(app, "POST", path, { token: alice.token, ...(body ? { body } : {}) });
      expect([res.status, res.json.error.code], path).toEqual([403, "SIGN_IN_AGAIN"]);
    }
    expect(await emailOf(alice.userId)).toBe("alice@example.test");
    const fresh = await signIn(app, "alice@example.test");
    expect((await call(app, "POST", "/api/auth/account/delete", { token: fresh.token })).status).toBe(200);
  });

  test("Better Auth's own email-change and delete endpoints stay off, so they are no way around it", async () => {
    const app = buildApp();
    const alice = await signIn(app, "alice@example.test");
    for (const [path, body, status] of [
      ["/api/auth/change-email", { newEmail: "new@example.test" }, 400],
      ["/api/auth/email-otp/request-email-change", { newEmail: "new@example.test" }, 404],
      ["/api/auth/email-otp//change-email", { newEmail: "new@example.test", otp: "123456" }, 404],
      ["/api/auth/update-user", { email: "new@example.test" }, 400],
      ["/api/auth/delete-user", {}, 404],
    ] as const) {
      expect((await call(app, "POST", path, { token: alice.token, body })).status, path).toBe(status);
    }
    expect(await emailOf(alice.userId)).toBe("alice@example.test");
  });

  test("an account whose email was never proven cannot change it, and can be deleted from a fresh session", async () => {
    const app = buildApp();
    const res = await call(app, "POST", "/api/auth/signup", { body: { email: "unproven@example.test", password: "correct-horse-1" } });
    const change = await call(app, "POST", "/api/auth/email-change/request", { token: res.json.token, body: { newEmail: "new@example.test" } });
    expect([change.status, change.json.error.code]).toEqual([403, "EMAIL_NOT_VERIFIED"]);
    expect((await call(app, "POST", "/api/auth/account/delete", { token: res.json.token })).status).toBe(200);
  });

  test("checks are a list: one more factor plugs in, runs after the others and refuses with its own code", async () => {
    // A factor that needs the database, as an enrolled authenticator app will.
    const secondFactor: StepUpCheck = async (subject, _action, c) => {
      const row = await c.env.DB.prepare('SELECT "image" FROM "user" WHERE "id" = ?').bind(subject.userId).first<{ image: string | null }>();
      return row?.image === "factor-passed" ? null : { code: "TOTP_REQUIRED", message: "x" };
    };
    const base = buildApp();
    const alice = await signIn(base, "alice@example.test");
    const app = new Hono<{ Bindings: AuthEnv }>();
    app.use("*", sessionMiddleware);
    app.get("/x", requireStepUp("this", [...STEP_UP_CHECKS, secondFactor]), (c) => c.text("ok"));
    const x = (token?: string) => call(app as unknown as App, "GET", "/x", token ? { token } : {});
    expect((await x()).status).toBe(401);
    expect((await x(alice.token)).json.error.code).toBe("TOTP_REQUIRED");
    await db.prepare('UPDATE "user" SET "image" = ? WHERE "id" = ?').bind("factor-passed", alice.userId).run();
    expect((await x(alice.token)).text).toBe("ok");
    await age(base, alice.token, old);
    expect((await x(alice.token)).json.error.code).toBe("SIGN_IN_AGAIN");
    for (const signedInAt of [undefined, "not a date"]) {
      expect(await signedInRecently({ userId: "u", sessionId: "s", emailVerified: true, signedInAt }, "this", {} as never)).toMatchObject({
        code: "SIGN_IN_AGAIN",
      });
    }
  });
});

describe("email change (story 14.7)", () => {
  test("a code to the new address changes it: passkeys and this session stay, other sessions and reset links end, the old address is told", async () => {
    const app = buildApp();
    const alice = await signIn(app, "alice@example.test");
    const other = await signIn(app, "alice@example.test");
    const bob = await signIn(app, "bob@example.test");
    await db
      .prepare('INSERT INTO "passkey" ("id","publicKey","userId","credentialID","counter","deviceType","backedUp") VALUES (?,?,?,?,0,?,0)')
      .bind("pk1", "key", alice.userId, "cred1", "singleDevice")
      .run();
    for (const email of ["alice@example.test", "bob@example.test"]) {
      expect((await call(app, "POST", "/api/auth/request-password-reset", { body: { email } })).status).toBe(200);
    }
    expect(await count("verification", "\"identifier\" LIKE 'reset-password:%'")).toBe(2);

    expect((await call(app, "POST", "/api/auth/email-change/request", { token: alice.token, body: { newEmail: "New@Example.test" } })).json).toEqual({
      ok: true,
    });
    const code = codeIn((await mails(app, "new@example.test")).find((m) => m.kind === "email-change")?.body);
    const wrong = await call(app, "POST", "/api/auth/email-change/confirm", {
      token: alice.token,
      body: { newEmail: "new@example.test", code: code === "000000" ? "111111" : "000000" },
    });
    expect([wrong.status, wrong.json.error.code]).toEqual([400, "INVALID_CODE"]);
    // The code belongs to the user who asked for it.
    expect((await call(app, "POST", "/api/auth/email-change/confirm", { token: bob.token, body: { newEmail: "new@example.test", code } })).status).toBe(400);

    const done = await call(app, "POST", "/api/auth/email-change/confirm", { token: alice.token, body: { newEmail: "new@example.test", code } });
    expect(done.json).toEqual({ ok: true, email: "new@example.test", otherSessionsRevoked: true, providersUnlinked: true });
    expect(await emailOf(alice.userId)).toBe("new@example.test");
    expect([await alive(app, alice.token), await alive(app, other.token), await alive(app, bob.token)]).toEqual([true, false, true]);
    expect(await count("passkey")).toBe(1);
    expect(await count("verification", "\"identifier\" LIKE 'reset-password:%'")).toBe(1);
    const told = (await mails(app, "alice@example.test")).find((m) => m.kind === "email-changed");
    expect(told).toBeDefined();
    expect(told!.body).not.toContain("new@example.test");
    // The code worked once: sent again it changes nothing, and with the email moved back it does not work either.
    const replay = () => call(app, "POST", "/api/auth/email-change/confirm", { token: alice.token, body: { newEmail: "new@example.test", code } });
    expect((await replay()).json.error.code).toBe("EMAIL_UNCHANGED");
    await db.prepare('UPDATE "user" SET "email" = ? WHERE "id" = ?').bind("alice@example.test", alice.userId).run();
    expect((await replay()).json.error.code).toBe("INVALID_CODE");
    await db.prepare('UPDATE "user" SET "email" = ? WHERE "id" = ?').bind("new@example.test", alice.userId).run();
    expect((await signIn(app, "new@example.test")).userId).toBe(alice.userId);
  });

  test("an address that has an account gets the same answer and no mail; the current address and a bad one are 400", async () => {
    const app = buildApp();
    const alice = await signIn(app, "alice@example.test");
    await signIn(app, "bob@example.test");
    const ask = (newEmail: string) => call(app, "POST", "/api/auth/email-change/request", { token: alice.token, body: { newEmail } });
    const taken = await ask("bob@example.test");
    const free = await ask("free@example.test");
    expect([taken.status, taken.text]).toEqual([free.status, free.text]);
    expect((await mails(app, "bob@example.test")).some((m) => m.kind === "email-change")).toBe(false);
    expect((await ask("ALICE@example.test")).json.error.code).toBe("EMAIL_UNCHANGED");
    expect((await ask("nope")).json.error.code).toBe("VALIDATION_ERROR");
  });

  test("an address taken after the code was sent is refused, and three wrong codes end it", async () => {
    const app = buildApp();
    const alice = await signIn(app, "alice@example.test");
    const ask = (newEmail: string) => call(app, "POST", "/api/auth/email-change/request", { token: alice.token, body: { newEmail } });
    const confirm = (newEmail: string, code: string) => call(app, "POST", "/api/auth/email-change/confirm", { token: alice.token, body: { newEmail, code } });
    await ask("raced@example.test");
    const code = codeIn((await mails(app, "raced@example.test")).find((m) => m.kind === "email-change")?.body);
    await signIn(app, "raced@example.test");
    expect((await confirm("raced@example.test", code)).status).toBe(409);
    await ask("guess@example.test");
    const right = codeIn((await mails(app, "guess@example.test"))[0]?.body);
    for (let i = 0; i < 3; i += 1) expect((await confirm("guess@example.test", right === "000000" ? "111111" : "000000")).status).toBe(400);
    expect((await confirm("guess@example.test", right)).json.error.code).toBe("INVALID_CODE");
    expect(await emailOf(alice.userId)).toBe("alice@example.test");
  });

  test("an error after the email was written still ends the other sessions and tells the old address", async () => {
    const app = buildApp();
    const alice = await signIn(app, "alice@example.test");
    const other = await signIn(app, "alice@example.test");
    await call(app, "POST", "/api/auth/email-change/request", { token: alice.token, body: { newEmail: "new@example.test" } });
    const code = codeIn((await mails(app, "new@example.test"))[0]?.body);
    let lost = 0;
    // The email is written in a batch with two more statements; the answer to that batch never arrives.
    const batch = async (statements: never[]) => {
      const answer = await db.batch(statements);
      if (statements.length !== 3) return answer;
      lost += 1;
      throw new Error("Network connection lost.");
    };
    const DB = { ...intercept(/^$/, (execute) => execute()), batch } as unknown as D1Like;
    const res = await call(app, "POST", "/api/auth/email-change/confirm", {
      token: alice.token,
      body: { newEmail: "new@example.test", code },
      env: { ...TEST_ENV, DB },
    });
    expect(lost).toBeGreaterThan(0);
    expect(res.json).toEqual({ ok: true, email: "new@example.test", otherSessionsRevoked: true, providersUnlinked: true });
    expect([await alive(app, alice.token), await alive(app, other.token)]).toEqual([true, false]);
    expect((await mails(app, "alice@example.test")).some((m) => m.kind === "email-changed")).toBe(true);
  });

  test("with a client address, Better Auth's own limit of 3 a minute answers 429 in this brick's shape", async () => {
    const app = buildApp();
    const alice = await signIn(app, "alice@example.test");
    const confirm = () =>
      call(app, "POST", "/api/auth/email-change/confirm", { token: alice.token, ip: "203.0.113.77", body: { newEmail: "new@example.test", code: "000000" } });
    for (let i = 0; i < 3; i += 1) expect((await confirm()).status).toBe(400);
    const limited = await confirm();
    expect([limited.status, limited.json.error.code]).toEqual([429, "RATE_LIMITED"]);
  });

  test("without an email sender the change is not offered", async () => {
    const mailing = buildApp();
    const alice = await signIn(mailing, "alice@example.test");
    const res = await call(buildApp({ mailer: false }), "POST", "/api/auth/email-change/request", {
      token: alice.token,
      body: { newEmail: "new@example.test" },
    });
    expect(res.status).toBe(404);
  });
});

describe("account deletion (story 14.7)", () => {
  test("removes the user, sessions, linked sign-ins, passkeys and memberships, and nobody else's", async () => {
    const app = buildApp();
    const alice = await signIn(app, "alice@example.test");
    const second = await signIn(app, "alice@example.test");
    const bob = await signIn(app, "bob@example.test");
    const ws = (await call(app, "POST", "/api/workspaces", { token: bob.token, body: { name: "Bob's" } })).json.workspace.id as string;
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'member')").bind(ws, alice.userId).run();
    await db
      .prepare('INSERT INTO "passkey" ("id","publicKey","userId","credentialID","counter","deviceType","backedUp") VALUES (?,?,?,?,0,?,0)')
      .bind("pk1", "key", alice.userId, "cred1", "singleDevice")
      .run();
    await db
      .prepare('INSERT INTO "account" ("id","accountId","providerId","userId","createdAt","updatedAt") VALUES (?,?,?,?,?,?)')
      .bind("acc1", "gh-1", "github", alice.userId, new Date().toISOString(), new Date().toISOString())
      .run();

    const res = await call(app, "POST", "/api/auth/account/delete", { cookie: alice.cookie });
    expect(res).toMatchObject({ status: 200, json: { ok: true } });
    expect(res.headers.get("set-cookie")).toMatch(/better-auth\.session_token=;.*Max-Age=0/i);
    for (const table of ["session", "account", "passkey"]) expect(await count(table, `"userId" = '${alice.userId}'`), table).toBe(0);
    expect(await count("user")).toBe(1);
    expect(await count("mw_members")).toBe(1);
    expect([await alive(app, alice.token), await alive(app, second.token), await alive(app, bob.token)]).toEqual([false, false, true]);
    expect((await mails(app, "alice@example.test")).some((m) => m.kind === "account-deleted")).toBe(true);
  });

  test("the last owner of a workspace is refused and nothing is deleted; with another owner it goes through", async () => {
    const app = buildApp();
    const alice = await signIn(app, "alice@example.test");
    const bob = await signIn(app, "bob@example.test");
    const ws = (await call(app, "POST", "/api/workspaces", { token: alice.token, body: { name: "Hers" } })).json.workspace.id as string;
    const refused = await call(app, "POST", "/api/auth/account/delete", { token: alice.token });
    expect([refused.status, refused.json.error.code]).toEqual([409, "LAST_OWNER"]);
    expect(await alive(app, alice.token)).toBe(true);

    // Became the last owner after the check: the guard's statements undo the batch, and the route says why.
    let asked = 0;
    const late: AccountDeletionGuard = {
      ...accountDeletionGuard,
      refusal: async (d, userId) => ((asked += 1) === 1 ? null : accountDeletionGuard.refusal(d, userId)),
    };
    const raced = await call(buildApp({ guard: late }), "POST", "/api/auth/account/delete", { token: alice.token });
    expect([raced.status, raced.json.error.code, asked]).toEqual([409, "LAST_OWNER", 2]);
    expect(await alive(app, alice.token)).toBe(true);
    expect(await count("user")).toBe(2);
    expect(await count("mw_members")).toBe(1);

    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')").bind(ws, bob.userId).run();
    expect((await call(app, "POST", "/api/auth/account/delete", { token: alice.token })).status).toBe(200);
    expect((await call(app, "POST", "/api/auth/account/delete", { token: bob.token })).json.error.code).toBe("LAST_OWNER");
  });
});

describe("a request that names the user it is for (story 15.12)", () => {
  test("is refused when somebody else is signed in, on every route, and changes nothing", async () => {
    const app = buildApp();
    const first = await signIn(app, "first@example.com");
    const second = await signIn(app, "second@example.com");
    for (const [method, path, body] of [
      ["POST", "/api/auth/account/delete", {}],
      ["POST", "/api/auth/sessions/revoke-others", undefined],
      ["POST", "/api/auth/logout", undefined],
      ["GET", "/api/auth/me", undefined],
      ["POST", "/api/workspaces", { name: "Mine" }],
    ] as const)
      for (const who of [{ cookie: second.cookie }, { token: second.token }])
        for (const expected of [first.userId, "", second.userId.toUpperCase() + "x"]) {
          const res = await call(app, method, path, { ...who, body, expected });
          expect([res.status, res.json.error?.code], `${method} ${path}`).toEqual([409, "OTHER_USER"]);
        }
    expect(await alive(app, first.token)).toBe(true);
    expect(await alive(app, second.token)).toBe(true);
    expect(await count("mw_workspaces")).toBe(0);
  });

  test("goes on for that user; it signs nobody in, and a request without it is as before", async () => {
    const app = buildApp();
    const user = await signIn(app, "first@example.com");
    expect((await call(app, "GET", "/api/auth/me", { token: user.token, expected: user.userId })).status).toBe(200);
    expect((await call(app, "GET", "/api/auth/me", { token: user.token })).status).toBe(200);
    expect((await call(app, "GET", "/api/auth/me", { expected: user.userId })).status).toBe(401);
  });
});
