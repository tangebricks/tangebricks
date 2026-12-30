import { Hono } from "hono";
import { runBrickConformance } from "@tangebricks/harness/conformance";
import { applyMigration } from "@tangebricks/sdk";
import auth from "../../core-auth/migrations/0001_core_auth.sql?raw";
import workspaces from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import { createMcpOAuthRoutes } from "../src/index.ts";
import type { McpOAuthEnv } from "../src/index.ts";

// Stands in for core-auth: a connection belongs to a person, so each of the kit's workspaces acts as a different person.
// What a connection may do in its workspace is attacked in packages/assembler/test/mcp-oauth.attack.test.ts.
const personOf = (workspaceId: string) => `person_of_${workspaceId}`;
const app = new Hono<McpOAuthEnv>();
app.use("*", async (c, next) => {
  const workspaceId = c.req.header("x-workspace-id");
  if (workspaceId) {
    const uid = personOf(workspaceId);
    c.set("user", { uid });
    c.set("authSession", { id: `s_${uid}`, userId: uid, email: `${uid}@example.test`, displayName: null, expiresAt: "2099-01-01T00:00:00.000Z" });
  }
  await next();
});
app.route("/", createMcpOAuthRoutes({ audit: { record: async () => undefined } }));

const hash = (c: string) => c.repeat(64);

runBrickConformance({
  brickDir: "bricks/mcp-oauth",
  app,
  seed: async (db, { workspaceA, workspaceB }) => {
    for (const sql of [auth, workspaces]) await applyMigration(db, sql);
    const later = Date.now() + 1e7;
    for (const [ws, digit, name] of [
      [workspaceA, "a", "Confidential Item A"],
      [workspaceB, "b", "Item B1"],
      [workspaceB, "c", "Item B2"],
    ] as const) {
      await db
        .prepare(`INSERT OR IGNORE INTO "user" ("id","name","email","createdAt","updatedAt") VALUES (?, 'x', ?, '2026-01-01', '2026-01-01')`)
        .bind(personOf(ws), `${ws}@example.test`)
        .run();
      await db
        .prepare(
          `INSERT OR IGNORE INTO mcpo_grants (id, workspace_id, user_id, session_id, client_hash, client_name, redirect_uri, scope, role_cap, resource, security_stamp, code_challenge, code_expires_at, refresh_hash, refresh_expires_at, expires_at, created_at)
           VALUES (?, ?, ?, 's', ?, ?, 'https://client.example/cb', 'read', 'member', 'https://app.example/mcp', ?, ?, 0, ?, ?, ?, 1)`,
        )
        .bind(`mcpg_${digit.repeat(32)}`, ws, personOf(ws), hash(digit), name, hash(digit), digit.repeat(43), hash(digit), later, later)
        .run();
    }
  },
  testRequests: [
    { method: "GET", path: "/mcp-oauth/connections?workspaceId=ws_conf_alpha" },
    { method: "DELETE", path: `/mcp-oauth/connections/mcpg_${"a".repeat(32)}` },
  ],
  writeRequests: [],
  // The host's optional overrides of the request limits, read by the brick and by the SDK's limiter.
  allowedBindings: ["PX_RATE_LIMITS"],
  errorRequests: [
    { method: "GET", path: "/mcp-oauth/connections" },
    { method: "DELETE", path: "/mcp-oauth/connections/mcpg_missing" },
    { method: "DELETE", path: "/mcp-oauth/connections/mcpg_missing", headers: { "x-workspace-id": "ws_conf_err" } },
    { method: "POST", path: "/mcp-oauth/register", headers: { "Content-Type": "application/json" }, body: "{not json" },
    { method: "POST", path: "/mcp-oauth/token", body: {} },
  ],
});
