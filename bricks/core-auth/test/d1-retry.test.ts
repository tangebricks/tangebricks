import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, test } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import authMigrationSql from "../migrations/0001_core_auth.sql?raw";
import { createAuthRoutes, sessionMiddleware } from "../src/index.ts";
import type { AuthAppEnv, AuthEnv } from "../src/index.ts";

// Story 4.29 (issue #177): a temporary D1 error during the session lookup is retried, so a signed-in user is not
// answered 401 for it; a permanent error, or a temporary one that outlasts the retries, is refused as before.
const db = env.DB as unknown as D1Like;
const SECRET = "test-better-auth-secret-key-0123456789abcdef";

/**
 * The real database, except that the next `times` session lookups (reads of the "session" table; not the legacy-token
 * sweep, which has its own catch) throw `message`.
 */
function flakySessionReads(message: string, times: number): { db: D1Like; thrown: () => number } {
  let left = times;
  let thrown = 0;
  const failing = (stmt: object): object =>
    new Proxy(stmt, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== "function") return value;
        if (prop === "bind") return (...args: unknown[]) => failing((value as (...a: unknown[]) => object).apply(target, args));
        return (...args: unknown[]) => {
          if (left > 0) {
            left--;
            thrown++;
            return Promise.reject(new Error(`D1_ERROR: ${message}`));
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  const flaky: D1Like = {
    prepare: (sql) => {
      const stmt = db.prepare(sql);
      return /^\s*select\b/i.test(sql) && /from\s+"?session"?\b/i.test(sql) && !/\bGLOB\b/.test(sql) ? (failing(stmt) as typeof stmt) : stmt;
    },
    batch: (statements) => db.batch(statements),
    exec: (sql) => db.exec(sql),
  };
  return { db: flaky, thrown: () => thrown };
}

function buildApp() {
  const app = new Hono<AuthAppEnv>();
  app.use("/api/*", sessionMiddleware);
  app.route("/api", createAuthRoutes({ sessionDuration: 86400, authProfile: "paid" }));
  app.get("/api/whoami", (c) => c.json({ uid: c.get("user")?.uid ?? null }));
  return app;
}

async function signUp(app: ReturnType<typeof buildApp>): Promise<{ token: string; uid: string }> {
  const res = await app.fetch(
    new Request("https://example.test/api/auth/signup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "retry@example.com", password: "super-secret-password", displayName: "Retry" }),
    }),
    { DB: db, BETTER_AUTH_SECRET: SECRET } satisfies AuthEnv,
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { token: string; user: { id?: string; uid?: string } };
  return { token: body.token, uid: body.user.id ?? body.user.uid ?? "" };
}

const whoami = (app: ReturnType<typeof buildApp>, token: string, DB: D1Like) =>
  app.fetch(new Request("https://example.test/api/whoami", { headers: { authorization: `Bearer ${token}` } }), {
    DB,
    BETTER_AUTH_SECRET: SECRET,
  } satisfies AuthEnv);

beforeEach(async () => {
  for (const table of ["session", "account", "verification", "user"]) await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
  await applyMigration(db, authMigrationSql);
});

describe("core-auth session lookup on a temporary D1 error", () => {
  test("a signed-in request passes when the first session read throws a temporary error", async () => {
    const app = buildApp();
    const { token, uid } = await signUp(app);
    const flaky = flakySessionReads("Network connection lost.", 1);
    const res = await whoami(app, token, flaky.db);
    expect(flaky.thrown()).toBe(1);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { uid: string }).uid).toBe(uid);
  });

  test("a permanent error is refused as today (401), after one read", async () => {
    const app = buildApp();
    const { token } = await signUp(app);
    const flaky = flakySessionReads("no such column: token: SQLITE_ERROR", 5);
    const res = await whoami(app, token, flaky.db);
    expect(flaky.thrown()).toBe(1);
    expect(res.status).toBe(401);
  });

  test("a temporary error that outlasts the retries is refused as today (401)", async () => {
    const app = buildApp();
    const { token } = await signUp(app);
    const flaky = flakySessionReads("Network connection lost.", 10);
    const res = await whoami(app, token, flaky.db);
    expect(flaky.thrown()).toBe(3);
    expect(res.status).toBe(401);
  });
});
