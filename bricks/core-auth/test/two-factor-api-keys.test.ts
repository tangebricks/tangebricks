import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, test } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { accountDeletionGuard, createWorkspaceRoutes, workspaceMiddleware } from "@tangebricks/multi-workspace";
import { createMessageRoutes, transactionalEmail } from "@tangebricks/omnichannel-outbound";
import { apiKeyIdentity, apiKeyRuleImpact, createApiKeyRoutes } from "@tangebricks/public-api-keys";
import outbox1 from "../../omnichannel-outbound/migrations/0001_omnichannel_outbound.sql?raw";
import outbox2 from "../../omnichannel-outbound/migrations/0002_sender_verification_and_credentials.sql?raw";
import outbox3 from "../../omnichannel-outbound/migrations/0003_outbox.sql?raw";
import workspaces1 from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import workspaces2 from "../../multi-workspace/migrations/0002_invite_email_expiry.sql?raw";
import workspaces3 from "../../multi-workspace/migrations/0003_two_factor_rule.sql?raw";
import keys1 from "../../public-api-keys/migrations/0001_public_api_keys.sql?raw";
import keys2 from "../../public-api-keys/migrations/0002_key_role_and_creator.sql?raw";
import keys3 from "../../public-api-keys/migrations/0003_key_idempotency.sql?raw";
import keys4 from "../../public-api-keys/migrations/0004_key_membership.sql?raw";
import auth1 from "../migrations/0001_core_auth.sql?raw";
import auth2 from "../migrations/0002_passkeys.sql?raw";
import auth3 from "../migrations/0003_two_factor.sql?raw";
import auth4 from "../migrations/0004_one_account_per_provider_identity.sql?raw";
import { createAuthRoutes, sessionMiddleware } from "../src/index.ts";
import type { AuthEnv } from "../src/index.ts";
import { totpCode, totpStep } from "../src/totp.ts";

// Story 14.32: API keys and a workspace's two-factor rule, with real sign-ins and the wiring of the assembled app: the owner is
// told which keys a rule stops, and turning two-factor on or off decides whether a key works.

const db = env.DB as unknown as D1Like;
const ORIGIN = "https://app.example.test";
const ACCESS_KEY = "two-factor-access-key-0123456789";
const TEST_ENV = {
  DB: db,
  BETTER_AUTH_SECRET: "test-better-auth-secret-key-0123456789abcdef",
  POC_ACCESS_KEY: ACCESS_KEY,
  PX_ALLOWED_ORIGINS: ORIGIN,
};
const TABLES =
  "key_api_keys mw_invites mw_members mw_workspaces two_factor passkey verification account session user msg_outbox msg_transactional_outbox msg_dispatches msg_channels px_rate_limits";

const app = new Hono<{ Bindings: AuthEnv }>();
for (const path of ["/api/things", "/api/api-keys", "/api/api-keys/*"]) app.use(path, apiKeyIdentity as never);
app.use("/api/*", async (c, next) => (c.get("authenticatedBy" as never) ? next() : sessionMiddleware(c as never, next)));
app.route("/api", createAuthRoutes({ mailer: transactionalEmail, accountDeletionGuard }));
app.route("/api", createMessageRoutes());
app.route("/api", createWorkspaceRoutes({ twoFactorRuleImpact: apiKeyRuleImpact }));
for (const path of ["/api/things", "/api/api-keys", "/api/api-keys/*"]) app.use(path, workspaceMiddleware as never);
app.route("/api", createApiKeyRoutes() as never);
app.get("/api/things", (c) => c.json({ ok: true }));

type Call = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; json: any }>;
const send = async (method: string, path: string, body: unknown, headers: Record<string, string>) => {
  const init = { method, headers: { origin: ORIGIN, "content-type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) };
  const res = await app.fetch(new Request(`${ORIGIN}${path}`, init), TEST_ENV);
  return { status: res.status, cookies: res.headers.getSetCookie(), json: (await res.json().catch(() => ({}))) as any };
};

/** Signs up by emailed code; the calls after it carry the session. */
async function signUp(email: string): Promise<{ call: Call; id: string }> {
  await send("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" }, {});
  const mail = await send("GET", `/api/message-outbox?recipient=${encodeURIComponent(email)}`, undefined, { "x-poc-key": ACCESS_KEY });
  const otp = /\b(\d{6})\b/.exec(mail.json.messages[0].body)![1];
  const res = await send("POST", "/api/auth/sign-in/email-otp", { email, otp, name: "Test User" }, {});
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  const cookie = res.cookies.map((line) => line.split(";")[0]).join("; ");
  return { id: res.json.user.id, call: (method, path, body, headers = {}) => send(method, path, body, { cookie, ...headers }) };
}
/** Turns two-factor on; returns how to turn it off again. */
async function enrol(call: Call, id: string) {
  const { secret } = (await call("POST", "/api/auth/two-factor/setup")).json;
  const code = async () => {
    await db.prepare('UPDATE "two_factor" SET "lastUsedStep" = 0 WHERE "userId" = ?').bind(id).run();
    return totpCode(secret, totpStep(Date.now()));
  };
  expect((await call("POST", "/api/auth/two-factor/enable", { code: await code() })).status).toBe(200);
  return async () => expect((await call("POST", "/api/auth/two-factor/disable", { code: await code() })).status).toBe(200);
}
const withKey = async (key: string) => {
  const res = await send("GET", "/api/things", undefined, { authorization: `Bearer ${key}` });
  return res.json.error?.code ?? res.status;
};

let owner: Awaited<ReturnType<typeof signUp>>;
let admin: Awaited<ReturnType<typeof signUp>>;
let ws: string;
const makeKey = async (who: typeof owner, name: string) =>
  (await who.call("POST", "/api/api-keys", { name }, { "x-workspace-id": ws })).json as { rawKey: string; key: { id: string }; code?: string };

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of TABLES.split(" ")) await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
  const all = [auth1, auth2, auth3, auth4, outbox1, outbox2, outbox3, workspaces1, workspaces2, workspaces3, keys1, keys2, keys3, keys4, PX_RATE_LIMITS_DDL];
  for (const sql of all) await applyMigration(db, sql);
  owner = await signUp("owner@example.test");
  admin = await signUp("admin@example.test");
  ws = (await owner.call("POST", "/api/workspaces", { name: "Acme" })).json.workspace.id;
  await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'admin')").bind(ws, admin.id).run();
});

describe("API keys and the workspace's two-factor rule", () => {
  test("the owner is told which keys a rule stops before it changes; nothing changes until they accept it", async () => {
    await enrol(owner.call, owner.id);
    const [own, theirs] = [await makeKey(owner, "backup"), await makeKey(admin, "deploy")];
    const rule = (body: object, who = owner) => who.call("PUT", `/api/workspaces/${ws}/two-factor`, body);

    const warned = await rule({ rule: "admins" });
    expect([warned.status, warned.json.error.code]).toEqual([409, "API_KEYS_WOULD_STOP"]);
    expect(warned.json.apiKeys).toEqual([{ id: theirs.key.id, name: "deploy", createdBy: admin.id }]);
    expect((await owner.call("GET", `/api/workspaces/${ws}/two-factor`)).json).toEqual({ rule: "off" });
    expect(await withKey(theirs.rawKey)).toBe(200);
    // Someone who may not change the rule learns nothing of the keys.
    const notOwner = await rule({ rule: "admins" }, admin);
    expect([notOwner.status, notOwner.json.apiKeys]).toEqual([403, undefined]);

    expect((await rule({ rule: "admins", stopApiKeys: "yes" })).status).toBe(400);
    expect((await rule({ rule: "admins", stopApiKeys: true })).json).toEqual({ rule: "admins" });
    expect(await withKey(theirs.rawKey)).toBe("API_KEY_CREATOR_TWO_FACTOR_REQUIRED");
    expect(await withKey(own.rawKey)).toBe(200);
    // Their keys have stopped already, so a stricter or a laxer rule asks nothing.
    expect((await rule({ rule: "everyone" })).status).toBe(200);
    expect((await rule({ rule: "off" })).status).toBe(200);
    expect(await withKey(theirs.rawKey)).toBe(200);
  });

  test("a key follows its creator's two-factor sign-in, and only someone who has it on makes one", async () => {
    const turnOff = await enrol(owner.call, owner.id);
    const key = (await makeKey(admin, "deploy")).rawKey;
    expect((await owner.call("PUT", `/api/workspaces/${ws}/two-factor`, { rule: "admins", stopApiKeys: true })).status).toBe(200);
    expect((await makeKey(admin, "another")).code).toBe("TWO_FACTOR_SETUP_REQUIRED");
    const adminOff = await enrol(admin.call, admin.id);
    expect(await withKey(key)).toBe(200);
    expect(await withKey((await makeKey(admin, "another")).rawKey)).toBe(200);
    await adminOff();
    expect(await withKey(key)).toBe("API_KEY_CREATOR_TWO_FACTOR_REQUIRED");

    // An owner who turns their own off is let in again by turning it on: nobody is locked out for good.
    const own = (await makeKey(owner, "backup")).rawKey;
    await turnOff();
    expect(await withKey(own)).toBe("API_KEY_CREATOR_TWO_FACTOR_REQUIRED");
    await enrol(owner.call, owner.id);
    expect(await withKey(own)).toBe(200);
    expect((await owner.call("PUT", `/api/workspaces/${ws}/two-factor`, { rule: "off" })).status).toBe(200);
  });

  test("keys end when their creator deletes the account", async () => {
    const key = (await makeKey(admin, "deploy")).rawKey;
    expect(await withKey(key)).toBe(200);
    expect((await admin.call("POST", "/api/auth/account/delete", {})).status).toBe(200);
    expect(await withKey(key)).toBe("INVALID_API_KEY");
    await db
      .prepare("INSERT INTO mw_members (workspace_id, user_id, role, joined_at) VALUES (?, ?, 'admin', '2099-01-01 00:00:00.000')")
      .bind(ws, admin.id)
      .run();
    expect(await withKey(key)).toBe("INVALID_API_KEY");
  });

  test("an app that cannot store the rule says so before it asks about keys", async () => {
    await enrol(owner.call, owner.id);
    await makeKey(admin, "deploy");
    await db.prepare("ALTER TABLE mw_workspaces DROP COLUMN two_factor_rule").run();
    const res = await owner.call("PUT", `/api/workspaces/${ws}/two-factor`, { rule: "admins" });
    expect([res.status, res.json.error.code]).toEqual([409, "NOT_SUPPORTED"]);
  });
});
