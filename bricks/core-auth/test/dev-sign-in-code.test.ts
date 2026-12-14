import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { createMessageRoutes, transactionalEmail } from "@tangebricks/omnichannel-outbound";
import outbox1 from "../../omnichannel-outbound/migrations/0001_omnichannel_outbound.sql?raw";
import outbox2 from "../../omnichannel-outbound/migrations/0002_sender_verification_and_credentials.sql?raw";
import outbox3 from "../../omnichannel-outbound/migrations/0003_outbox.sql?raw";
import authMigrationSql from "../migrations/0001_core_auth.sql?raw";
import { DEV_PRINT_SIGNIN_CODES_ENV, createAuthRoutes, devPrintsSignInCodes, sessionMiddleware } from "../src/index.ts";
import type { AuthEnv } from "../src/index.ts";

// Story 4.19: with the local-only PX_DEV_PRINT_SIGNIN_CODES switch, each emailed sign-in code is printed to the terminal
// once; without it (or in production) nothing about a code is logged.

const db = env.DB as unknown as D1Like;
const ORIGIN = "https://app.example.test";
const ACCESS_KEY = "dev-sign-in-code-access-key-0123456789";

type TestEnv = AuthEnv & { POC_ACCESS_KEY?: string; PX_ENVIRONMENT?: string; PX_DEV_PRINT_SIGNIN_CODES?: string };
const BASE_ENV: TestEnv = {
  DB: db,
  BETTER_AUTH_SECRET: "test-better-auth-secret-key-0123456789abcdef",
  POC_ACCESS_KEY: ACCESS_KEY,
  PX_ALLOWED_ORIGINS: ORIGIN,
};

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of [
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
  for (const sql of [authMigrationSql, outbox1, outbox2, outbox3, PX_RATE_LIMITS_DDL]) await applyMigration(db, sql);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function buildApp() {
  const app = new Hono<{ Bindings: TestEnv }>();
  app.use("/api/*", sessionMiddleware);
  app.route("/api", createAuthRoutes({ sessionDuration: 86400, mailer: transactionalEmail }));
  app.route("/api", createMessageRoutes());
  return app;
}
type App = ReturnType<typeof buildApp>;

async function call(app: App, method: string, path: string, workerEnv: TestEnv, body?: unknown, headers: Record<string, string> = {}) {
  const h = new Headers(headers);
  if (method !== "GET") h.set("origin", ORIGIN);
  if (body !== undefined) h.set("content-type", "application/json");
  const res = await app.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers: h, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
    workerEnv,
  );
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : {}) as Record<string, unknown> };
}

/** Every console line written while `run` runs. */
async function captureConsole(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  }
  await run();
  return lines;
}

/** The codes in the outbox for `email`, newest first. */
async function outboxCodes(app: App, email: string): Promise<string[]> {
  const res = await call(app, "GET", `/api/message-outbox?recipient=${encodeURIComponent(email)}`, BASE_ENV, undefined, { "x-poc-key": ACCESS_KEY });
  expect(res.status).toBe(200);
  const mails = (res.json.messages as Array<{ kind: string; body: string }>).filter((m) => m.kind === "email-otp");
  return mails.map((m) => /\b(\d{6})\b/.exec(m.body)?.[1] ?? "");
}

const sendCode = (app: App, workerEnv: TestEnv, email: string) =>
  call(app, "POST", "/api/auth/email-otp/send-verification-otp", workerEnv, { email, type: "sign-in" });

describe("story 4.19: sign-in codes in the terminal, locally only", () => {
  test("FLAG_ON: each send prints the code once, and that code signs in", async () => {
    const app = buildApp();
    const devEnv: TestEnv = { ...BASE_ENV, [DEV_PRINT_SIGNIN_CODES_ENV]: "true" };
    const lines = await captureConsole(async () => {
      expect((await sendCode(app, devEnv, "ada@example.com")).status).toBe(200);
      expect((await sendCode(app, devEnv, "ada@example.com")).status).toBe(200);
    });
    vi.restoreAllMocks();
    const printed = lines.filter((l) => l.startsWith("Sign-in code for "));
    const codes = await outboxCodes(app, "ada@example.com");
    expect(codes).toHaveLength(2);
    expect(printed).toEqual([`Sign-in code for ada@example.com: ${codes[1]}`, `Sign-in code for ada@example.com: ${codes[0]}`]);
    const signIn = await call(app, "POST", "/api/auth/sign-in/email-otp", devEnv, { email: "ada@example.com", otp: codes[0] });
    expect(signIn.status).toBe(200);
  });

  test("FLAG_OFF and PRODUCTION: no console line carries the code", async () => {
    const app = buildApp();
    const envs: TestEnv[] = [
      BASE_ENV,
      { ...BASE_ENV, [DEV_PRINT_SIGNIN_CODES_ENV]: "false" },
      { ...BASE_ENV, [DEV_PRINT_SIGNIN_CODES_ENV]: "" },
      { ...BASE_ENV, [DEV_PRINT_SIGNIN_CODES_ENV]: "true", PX_ENVIRONMENT: "production" },
    ];
    for (const [i, workerEnv] of envs.entries()) {
      const email = `user${i}@example.com`;
      const lines = await captureConsole(async () => {
        expect((await sendCode(app, workerEnv, email)).status).toBe(200);
      });
      vi.restoreAllMocks();
      const [code] = await outboxCodes(app, email);
      expect(code).toMatch(/^\d{6}$/);
      const logged = lines.join("\n");
      expect(logged, `env ${i}`).not.toContain(code);
      expect(logged, `env ${i}`).not.toContain("Sign-in code for");
    }
  });

  test("the switch: only true or 1, never in production", () => {
    expect(devPrintsSignInCodes({ [DEV_PRINT_SIGNIN_CODES_ENV]: "true" })).toBe(true);
    expect(devPrintsSignInCodes({ [DEV_PRINT_SIGNIN_CODES_ENV]: "1", PX_ENVIRONMENT: "development" })).toBe(true);
    for (const value of [undefined, "", "false", "0", "yes", true, 1]) expect(devPrintsSignInCodes({ [DEV_PRINT_SIGNIN_CODES_ENV]: value })).toBe(false);
    expect(devPrintsSignInCodes({ [DEV_PRINT_SIGNIN_CODES_ENV]: "true", PX_ENVIRONMENT: "Production" })).toBe(false);
    expect(devPrintsSignInCodes(undefined)).toBe(false);
  });
});
