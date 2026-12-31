import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, expect, it } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration } from "@tangebricks/sdk";
import type { D1Like, TransactionalEmail, TransactionalEmailSender } from "@tangebricks/sdk";
import auth1 from "../bricks/core-auth/migrations/0001_core_auth.sql?raw";
import auth2 from "../bricks/core-auth/migrations/0002_passkeys.sql?raw";
import auth3 from "../bricks/core-auth/migrations/0003_two_factor.sql?raw";
import auth4 from "../bricks/core-auth/migrations/0004_one_account_per_provider_identity.sql?raw";
import workspace1 from "../bricks/multi-workspace/migrations/0001_multi_workspace.sql?raw";
import workspace2 from "../bricks/multi-workspace/migrations/0002_invite_email_expiry.sql?raw";
import workspace3 from "../bricks/multi-workspace/migrations/0003_two_factor_rule.sql?raw";
import { createAuthRoutes, sessionMiddleware } from "../bricks/core-auth/src/index.ts";
import type { AuthEnv } from "../bricks/core-auth/src/index.ts";
import { createWorkspaceRoutes } from "../bricks/multi-workspace/src/index.ts";

// Story 14.49: core-auth and multi-workspace together. An emailed invite is for a person whose address is proven.
const db = env.DB as unknown as D1Like;
const TEST_ENV: AuthEnv = { DB: db, BETTER_AUTH_SECRET: "test-better-auth-secret-key-0123456789abcdef" };
const PASSWORD = "correct horse battery";
let mails: TransactionalEmail[];

beforeEach(async () => {
  mails = [];
  const tables = ["mw_invites", "mw_members", "mw_workspaces", "two_factor", "passkey", "verification", "account", "session", "user", "px_rate_limits"];
  for (const table of tables) await db.prepare(`DROP TABLE IF EXISTS "${table}"`).run();
  for (const sql of [auth1, auth2, auth3, auth4, PX_RATE_LIMITS_DDL, workspace1, workspace2, workspace3]) await applyMigration(db, sql);
});

const mailer: TransactionalEmailSender = {
  send: async (_env, mail) => {
    mails.push(mail);
    return { status: "stored", id: String(mails.length), delivered: false };
  },
};
const app = new Hono<any>();
app.use("/api/*", sessionMiddleware as never);
app.route("/api", createAuthRoutes({ authProfile: "paid", mailer }) as never);
app.route("/api", createWorkspaceRoutes() as never);

async function call(method: string, path: string, body?: object, token?: string): Promise<{ status: number; json: any }> {
  const headers = { origin: "http://localhost", "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const response = await app.request(`http://localhost/api${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }, TEST_ENV);
  return { status: response.status, json: await response.json() };
}
const signUp = async (email: string): Promise<string> => {
  const { status, json } = await call("POST", "/auth/signup", { email, password: PASSWORD });
  expect(status).toBeLessThan(300);
  return json.token;
};

it("an emailed invite is shown to and accepted by its address only once that address is proven", async () => {
  const owner = await signUp("owner@example.test");
  const { json: made } = await call("POST", "/workspaces", { name: "Acme" }, owner);
  const invited = await call("POST", `/workspaces/${made.workspace.id}/invites`, { role: "admin", email: "bob@example.test" }, owner);
  const invite: string = invited.json.token;

  const unproven = await signUp("bob@example.test");
  expect((await call("GET", "/workspaces/invites/mine", undefined, unproven)).json).toEqual({ invites: [] });
  const refused = await call("POST", `/workspaces/invites/${invite}/accept`, {}, unproven);
  expect([refused.status, refused.json.error.code]).toEqual([403, "INVITE_EMAIL_MISMATCH"]);

  await call("POST", "/auth/email-otp/send-verification-otp", { email: "bob@example.test", type: "sign-in" });
  const otp = /\b(\d{6})\b/.exec(mails.findLast((mail) => mail.kind === "email-otp")?.text ?? "")?.[1];
  const proven: string = (await call("POST", "/auth/sign-in/email-otp", { email: "bob@example.test", otp })).json.token;
  const mine = await call("GET", "/workspaces/invites/mine", undefined, proven);
  expect(mine.json.invites).toMatchObject([{ token: invite, role: "admin" }]);
  const accepted = await call("POST", `/workspaces/invites/${invite}/accept`, {}, proven);
  expect(accepted).toEqual({ status: 200, json: { workspaceId: made.workspace.id, role: "admin" } });
});

it("an invite without an address needs no proven one", async () => {
  const owner = await signUp("owner@example.test");
  const { json: made } = await call("POST", "/workspaces", { name: "Acme" }, owner);
  const invited = await call("POST", `/workspaces/${made.workspace.id}/invites`, {}, owner);
  const guest = await signUp("guest@example.test");
  expect((await call("POST", `/workspaces/invites/${invited.json.token}/accept`, {}, guest)).status).toBe(200);
});
