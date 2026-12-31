import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, expect, it } from "vitest";
import { SECOND_FACTOR_VAR, applyMigration } from "@tangebricks/sdk";
import type { D1Like, SecondFactorState } from "@tangebricks/sdk";
import { declaredRoutes } from "./support/declared-routes.ts";
import manifest from "../bricks/multi-workspace/brick.manifest.json";
import migration1 from "../bricks/multi-workspace/migrations/0001_multi_workspace.sql?raw";
import migration2 from "../bricks/multi-workspace/migrations/0002_invite_email_expiry.sql?raw";
import migration3 from "../bricks/multi-workspace/migrations/0003_two_factor_rule.sql?raw";
import { createWorkspaceRoutes, type WorkspaceEnv } from "../bricks/multi-workspace/src/index.ts";

// Story 15.12: what the manifest says about each route is what the route takes and answers.
const db = env.DB as D1Like;

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of ["mw_invites", "mw_members", "mw_workspaces"]) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  for (const sql of [migration1, migration2, migration3]) await applyMigration(db, sql);
});

const routes = createWorkspaceRoutes();
const app = new Hono<WorkspaceEnv>();
app.use("*", async (c, next) => {
  const uid = c.req.header("x-test-user")!;
  c.set("user", { uid, email: `${uid}@test.io` });
  const second: SecondFactorState = { userId: uid, enabled: async () => true, provenRecently: async () => true } as never;
  c.set(SECOND_FACTOR_VAR as never, second as never);
  await next();
});
app.route("/", routes);

it("every route takes and answers what the manifest declares", async () => {
  const declared = declaredRoutes(manifest);
  declared.sameAs(routes);
  const send = declared.sender(app, { DB: db });
  const call = (user: string, name: string, values: Record<string, string> = {}, body?: unknown) => send(name, { "x-test-user": user }, { values, body });

  const { workspace } = await call("ann", "POST /workspaces", {}, { name: "Acme" });
  const id: string = workspace.id;
  await call("ann", "GET /workspaces");
  await call("ann", "GET /workspaces/:id", { id });
  await call("ann", "PATCH /workspaces/:id", { id }, { name: "Acme 2" });

  const open = await call("ann", "POST /workspaces/:id/invites", { id });
  await call("ann", "POST /workspaces/:id/invites", { id }, {});
  await call("ann", "POST /workspaces/:id/invites", { id }, { role: "admin", email: "bob@test.io", expiresInSeconds: 3600 });
  await call("ann", "POST /workspaces/:id/invites", { id }, { email: "bob@test.io" });
  await call("ann", "GET /workspaces/:id/invites", { id });
  const { invites: mine } = await call("bob", "GET /workspaces/invites/mine");
  expect(mine).toHaveLength(2);
  const asAdmin = mine.find((invite: { role: string }) => invite.role === "admin");
  await call("bob", "POST /workspaces/invites/:token/accept", { token: asAdmin.token });
  await call("ann", "DELETE /workspaces/:id/invites/:token", { id, token: open.token });

  // An admin sees that an owner's invite is open, without its token, and revokes it by its id.
  await call("ann", "POST /workspaces/:id/invites", { id }, { role: "owner" });
  const seen = await call("bob", "GET /workspaces/:id/invites", { id });
  const above = seen.invites.find((invite: { role: string }) => invite.role === "owner");
  expect(above.token).toBeNull();
  await call("bob", "DELETE /workspaces/:id/invites/:token", { id, token: above.id });

  await call("ann", "GET /workspaces/:id/members", { id });
  await call("ann", "PATCH /workspaces/:id/members/:userId", { id, userId: "bob" }, { role: "member" });
  await call("ann", "PUT /workspaces/:id/two-factor", { id }, { rule: "everyone" });
  await call("ann", "PUT /workspaces/:id/two-factor", { id }, { rule: "off", stopApiKeys: true });
  await call("ann", "GET /workspaces/:id/two-factor", { id });
  await call("ann", "DELETE /workspaces/:id/members/:userId", { id, userId: "bob" });

  // An app that keeps these two tables itself (docs/adopting-existing-tables.md) may have times as numbers, no time of
  // joining, and an invite without its maker.
  for (const table of ["mw_members", "mw_invites"]) await db.prepare(`DROP TABLE ${table}`).run();
  await db.prepare("CREATE TABLE mw_members (workspace_id, user_id, role, joined_at)").run();
  await db.prepare("CREATE TABLE mw_invites (token, workspace_id, role, created_by, used, used_by, created_at, email, expires_at)").run();
  const now = Math.floor(Date.now() / 1000);
  const join = db.prepare("INSERT INTO mw_members VALUES (?, ?, ?, ?)");
  await join.bind(id, "ann", "owner", now - 60).run();
  await join.bind(id, "cara", "member", null).run();
  const invite = db.prepare("INSERT INTO mw_invites VALUES (?, ?, 'member', ?, 0, NULL, ?, ?, NULL)");
  await invite.bind("inv_own_1", id, "ann", now, "bob@test.io").run();
  await invite.bind("inv_own_2", id, null, now, null).run();
  await call("ann", "GET /workspaces/:id/members", { id });
  await call("ann", "GET /workspaces/:id/invites", { id });
  expect((await call("bob", "GET /workspaces/invites/mine")).invites).toHaveLength(1);
  await call("ann", "DELETE /workspaces/:id", { id });
  declared.finish();
});
