import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import membership from "../bricks/multi-workspace/migrations/0001_multi_workspace.sql?raw";
import { declaredRoutes } from "./support/declared-routes.ts";
import manifest from "../bricks/rbac-policy/brick.manifest.json";
import migration1 from "../bricks/rbac-policy/migrations/0001_rbac_policy.sql?raw";
import migration2 from "../bricks/rbac-policy/migrations/0002_role_idempotency.sql?raw";
import migration3 from "../bricks/rbac-policy/migrations/0003_assignment_membership.sql?raw";
import { createRbacRoutes } from "../bricks/rbac-policy/src/index.ts";
import type { RbacEnv } from "../bricks/rbac-policy/src/middleware.ts";

// Story 15.12: what the manifest says about each route is what the route takes and answers.
const db = env.DB as D1Like;
const WS = "ws_declared";

beforeEach(async () => {
  expect.hasAssertions();
  for (const table of ["rbac_role_assignments", "rbac_permissions", "rbac_roles", "mw_invites", "mw_members", "mw_workspaces"])
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  for (const sql of [migration1, migration2, migration3, membership]) await applyMigration(db, sql);
  await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, 'Acme', 'ann')").bind(WS).run();
  for (const [user, role] of [
    ["ann", "owner"],
    ["bob", "member"],
  ])
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, ?)").bind(WS, user, role).run();
});

it("every route takes and answers what the manifest declares", async () => {
  const declared = declaredRoutes(manifest);
  const routes = createRbacRoutes({ permissions: [{ brick: "records-api", id: "records.read", defaultRoles: ["owner"] }] });
  declared.sameAs(routes);
  const app = new Hono<RbacEnv>();
  app.use("*", async (c, next) => {
    const uid = c.req.header("x-test-user")!;
    const role = uid === "ann" ? "owner" : "member";
    c.set("user", { uid });
    c.set("workspace", { id: WS, role, suspended: false } as never);
    c.set("ctx" as never, Object.freeze({ userId: uid, workspaceId: WS, role }) as never);
    await next();
  });
  app.route("/", routes);
  const call = declared.sender(app, { DB: db });
  const ann = { "x-test-user": "ann" };
  const bob = { "x-test-user": "bob" };

  await call("POST /roles", ann, { body: { name: "Empty" } });
  const editor = { name: "Editor", description: "Edits documents", permissions: [{ resource: "documents", action: "write" }] };
  const once = { ...ann, "idempotency-key": "declared-routes-1" };
  const { role } = await call("POST /roles", once, { body: editor });
  await call("POST /roles", once, { body: editor });
  const plain = { ...ann, "idempotency-key": "declared-routes-2" };
  await call("POST /roles", plain, { body: { name: "Plain" } });
  await call("POST /roles", plain, { body: { name: "Plain" } });
  await call("GET /roles", ann);

  const grant = { userId: "bob", roleId: role.id };
  await call("POST /roles/assign", ann, { body: grant });
  await call("GET /policies/check", bob, { query: "?resource=documents&action=write" });
  await call("GET /policies/check", ann, { query: "?resource=documents&action=write" });
  await call("GET /policies/check", bob, { query: "?permission=records-api/records.read" });
  await call("POST /roles/revoke", ann, { body: grant });
  await call("POST /roles/revoke", ann, { body: grant });
  declared.finish();
});
