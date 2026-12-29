import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration, type D1Like } from "@tangebricks/sdk";
import { runBrickConformance } from "@tangebricks/harness/conformance";
import { conformanceContext } from "../../multi-workspace/test/support/conformance-context.ts";
import mwMigration from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import mw0002 from "../../multi-workspace/migrations/0002_invite_email_expiry.sql?raw";
import mw0003 from "../../multi-workspace/migrations/0003_two_factor_rule.sql?raw";
import m0001 from "../migrations/0001_rbac_policy.sql?raw";
import m0002 from "../migrations/0002_role_idempotency.sql?raw";
import m0003 from "../migrations/0003_assignment_membership.sql?raw";
import { createRbacRoutes, RbacService } from "../src/index.ts";

// The routes read the user and workspace from the verified context only; conformanceContext stands in for the identity
// and workspace middleware. POST /roles/assign checks the target's membership in multi-workspace's tables, so
// multi-workspace's real migrations run with the brick's, and every membership is seeded here explicitly.
const app = new Hono();
app.use("*", conformanceContext());
app.route("/", createRbacRoutes());

/** A member of workspace A who holds role_conf_a (docs:read) there, and nothing in workspace B. */
const MEMBER = "usr_conf_member";
/** A member of workspace A whom the owner assigns and revokes roles for. */
const TARGET = "usr_conf_target";

/** The multi-workspace rows the assign route's membership check joins (mw_members with mw_workspaces). */
async function seedWorkspace(db: D1Like, workspaceId: string, members: string[]): Promise<void> {
  await db.prepare("INSERT OR IGNORE INTO mw_workspaces (id, name, owner_id) VALUES (?, ?, 'usr_conf_shared')").bind(workspaceId, workspaceId).run();
  for (const userId of members) {
    await db.prepare("INSERT OR IGNORE INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'member')").bind(workspaceId, userId).run();
  }
}

runBrickConformance({
  brickDir: "bricks/rbac-policy",
  app,
  migrations: {
    "migrations/0001_rbac_policy.sql": m0001,
    "migrations/0002_role_idempotency.sql": m0002,
    "migrations/0003_assignment_membership.sql": m0003,
    "zz-multi-workspace/0001_multi_workspace.sql": mwMigration,
    "zz-multi-workspace/0002_invite_email_expiry.sql": mw0002,
    "zz-multi-workspace/0003_two_factor_rule.sql": mw0003,
  },
  // rbac_permissions is rbac-policy's declared global table; mw_workspaces is multi-workspace's registry (a workspace
  // row is keyed by its own id, which is the workspace).
  globalTables: ["mw_workspaces"],
  seed: async (db, { workspaceA, workspaceB }) => {
    await seedWorkspace(db, workspaceA, [MEMBER, TARGET]);
    await seedWorkspace(db, workspaceB, [MEMBER, TARGET]);
    await db.prepare("INSERT INTO rbac_roles (id, workspace_id, name) VALUES ('role_conf_a', ?, 'Confidential Item A')").bind(workspaceA).run();
    await db.prepare("INSERT INTO rbac_permissions (role_id, resource, action) VALUES ('role_conf_a', 'docs', 'read')").run();
    await db.prepare("INSERT INTO rbac_role_assignments (workspace_id, user_id, role_id) VALUES (?, ?, 'role_conf_a')").bind(workspaceA, MEMBER).run();
    // B has its own, different role, so B's list can be told from a leak of A's.
    await db.prepare("INSERT INTO rbac_roles (id, workspace_id, name) VALUES ('role_conf_b', ?, 'Item B')").bind(workspaceB).run();
    await db.prepare("INSERT INTO rbac_permissions (role_id, resource, action) VALUES ('role_conf_b', 'docs', 'write')").run();
  },
  testRequests: [
    { method: "GET", path: "/roles?workspaceId=ws_conf_alpha" },
    // The same member asks in each workspace: allowed in A through role_conf_a, not in B.
    {
      method: "GET",
      path: "/policies/check?resource=docs&action=read&workspaceId=ws_conf_alpha",
      headers: { "x-test-user": MEMBER, "x-test-role": "member" },
    },
    { method: "POST", path: "/roles/assign", body: { userId: TARGET, roleId: "role_conf_a" } },
    { method: "POST", path: "/roles/revoke", body: { userId: TARGET, roleId: "role_conf_a" } },
    { method: "POST", path: "/roles", body: { name: "Probe", permissions: [{ resource: "docs", action: "read" }], workspaceId: "ws_conf_alpha" } },
  ],
  writeRequests: [
    { method: "POST", path: "/roles", body: { name: "Editor", description: "Edits docs", permissions: [{ resource: "docs", action: "write" }] } },
  ],
  errorRequests: [
    // No identity at all.
    { method: "GET", path: "/roles" },
    { method: "GET", path: "/policies/check?resource=docs&action=read" },
    { method: "POST", path: "/roles", body: { name: "x" } },
    // A signed-in caller with a bad request.
    { method: "POST", path: "/roles", headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" }, body: "{not json" },
    { method: "POST", path: "/roles", headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" }, body: { name: "" } },
    {
      method: "POST",
      path: "/roles",
      headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" },
      body: { name: "Bad", permissions: [{ resource: "Docs Read!", action: "x" }] },
    },
    { method: "POST", path: "/roles", headers: { "x-workspace-id": "ws_conf_err", "x-test-role": "member" }, body: { name: "x" } },
    { method: "POST", path: "/roles/assign", headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" }, body: { userId: "u" } },
    {
      method: "POST",
      path: "/roles/assign",
      headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" },
      body: { userId: "u", roleId: "role_missing" },
    },
    {
      method: "POST",
      path: "/roles/revoke",
      headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" },
      body: { userId: "u", roleId: "role_missing" },
    },
    { method: "GET", path: "/policies/check", headers: { "x-workspace-id": "ws_conf_err" } },
  ],
});

// Concurrency and cross-workspace regressions for the write paths (story 3.2).
describe("rbac-policy: racing writes and cross-workspace ids", () => {
  const db = env.DB as D1Like;
  const WS = "ws_rbac_race";

  beforeEach(async () => {
    for (const table of ["rbac_role_assignments", "rbac_permissions", "rbac_roles", "mw_members", "mw_workspaces", "mw_invites"]) {
      await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
    }
    await applyMigration(db, m0001);
    await applyMigration(db, m0002);
    await applyMigration(db, m0003);
    await applyMigration(db, mwMigration);
    await applyMigration(db, mw0002);
    await seedWorkspace(db, WS, [TARGET]);
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    app.request(
      path,
      { method: "POST", headers: { "Content-Type": "application/json", "x-workspace-id": WS, ...headers }, body: JSON.stringify(body) },
      { DB: db },
    );
  const count = async (sql: string, ...params: unknown[]) =>
    Number(
      (
        await db
          .prepare(sql)
          .bind(...params)
          .first<{ n: number }>()
      )?.n ?? 0,
    );
  const reader = { name: "Reader", permissions: [{ resource: "docs", action: "read" }] };

  it("two racing POST /roles with one Idempotency-Key store one role and answer with the same one", async () => {
    const [a, b] = await Promise.all([post("/roles", reader, { "Idempotency-Key": "race-1" }), post("/roles", reader, { "Idempotency-Key": "race-1" })]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    const ja = (await a.json()) as { role: { id: string; permissions: unknown[] } };
    const jb = (await b.json()) as { role: { id: string; permissions: unknown[] } };
    expect(ja.role.id).toBe(jb.role.id);
    expect(ja.role.permissions).toEqual([{ resource: "docs", action: "read" }]);
    expect(jb.role.permissions).toEqual([{ resource: "docs", action: "read" }]);
    expect(await count("SELECT COUNT(*) AS n FROM rbac_roles WHERE workspace_id = ?", WS)).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM rbac_permissions")).toBe(1);
  });

  it("ten racing POST /roles with one key still store exactly one role", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => post("/roles", reader, { "Idempotency-Key": "burst" })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(9);
    expect(await count("SELECT COUNT(*) AS n FROM rbac_roles")).toBe(1);
  });

  it("the same key for a different role is refused with 409 and stores nothing more", async () => {
    expect((await post("/roles", reader, { "Idempotency-Key": "k-reuse" })).status).toBe(201);
    const res = await post("/roles", { name: "Reader", permissions: [{ resource: "docs", action: "write" }] }, { "Idempotency-Key": "k-reuse" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await count("SELECT COUNT(*) AS n FROM rbac_roles")).toBe(1);
  });

  it("a key belongs to its workspace: the same key in another workspace is a different role", async () => {
    expect((await post("/roles", reader, { "Idempotency-Key": "shared" })).status).toBe(201);
    expect((await post("/roles", reader, { "Idempotency-Key": "shared", "x-workspace-id": "ws_rbac_other" })).status).toBe(201);
    expect(await count("SELECT COUNT(*) AS n FROM rbac_roles WHERE idempotency_key = 'shared'")).toBe(2);
  });

  it("without a key every POST /roles is a new role (unchanged behaviour), and the key never shows in GET /roles", async () => {
    await Promise.all([post("/roles", reader), post("/roles", reader)]);
    expect(await count("SELECT COUNT(*) AS n FROM rbac_roles")).toBe(2);
    await post("/roles", { name: "Keyed" }, { "Idempotency-Key": "secret-client-token" });
    const list = await app.request("/roles", { headers: { "x-workspace-id": WS } }, { DB: db });
    expect(list.status).toBe(200);
    expect(await list.text()).not.toContain("secret-client-token");
  });

  it("regression: two racing assigns of one role to one user both succeed and store one row (was a 500)", async () => {
    const created = await new RbacService(db).createRole(WS, "Reader", [{ resource: "docs", action: "read" }]);
    if (!created.ok) throw new Error(created.error);
    const body = { userId: TARGET, roleId: created.role.id };
    const results = await Promise.all(Array.from({ length: 5 }, () => post("/roles/assign", body)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(await count("SELECT COUNT(*) AS n FROM rbac_role_assignments WHERE user_id = ?", TARGET)).toBe(1);
  });

  it("regression: revoking another workspace's role is 404 and leaves its assignment", async () => {
    const other = await new RbacService(db).createRole("ws_rbac_other", "Other", []);
    if (!other.ok) throw new Error(other.error);
    await new RbacService(db).assignRole("ws_rbac_other", TARGET, other.role.id);
    const res = await post("/roles/revoke", { userId: TARGET, roleId: other.role.id });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("ROLE_NOT_FOUND");
    expect(await count("SELECT COUNT(*) AS n FROM rbac_role_assignments WHERE workspace_id = 'ws_rbac_other'")).toBe(1);
  });

  it("a role and its permissions are written together: a failed permission insert stores no role", async () => {
    await db.prepare("DROP TABLE rbac_permissions").run();
    const res = await new RbacService(db).createRole(WS, "Half", [{ resource: "docs", action: "read" }]);
    expect(res.ok).toBe(false);
    expect(await count("SELECT COUNT(*) AS n FROM rbac_roles")).toBe(0);
  });
});
