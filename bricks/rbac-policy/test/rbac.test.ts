import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like, PermissionQuery } from "@tangebricks/sdk";
import migration from "../migrations/0001_rbac_policy.sql?raw";
import migration2 from "../migrations/0002_role_idempotency.sql?raw";
import migration3 from "../migrations/0003_assignment_membership.sql?raw";
import mwMigration from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import { createPermissionResolver, createRbacRoutes, decideBrickPermission, RbacService, requirePermission } from "../src/index.ts";
import type { Permission, RbacRouteOptions } from "../src/index.ts";
import type { RbacEnv } from "../src/middleware.ts";

const db = env.DB as D1Like;
const WS_A = "ws-alpha";
const WS_B = "ws-beta";
const USER_1 = "usr_111";
const USER_2 = "usr_222";

async function resetDb(): Promise<void> {
  for (const table of ["rbac_role_assignments", "rbac_permissions", "rbac_roles", "mw_invites", "mw_members", "mw_workspaces"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
  await applyMigration(db, migration);
  await applyMigration(db, migration2);
  await applyMigration(db, migration3);
  // The brick requires workspace-context, so an assembled app always carries the multi-workspace membership tables.
  await applyMigration(db, mwMigration);
}

beforeEach(async () => {
  expect.hasAssertions();
  await resetDb();
});

/** A role counts for members only (story 14.36), so these users are members, of both workspaces. */
async function addMembers(): Promise<void> {
  for (const ws of [WS_A, WS_B]) {
    for (const user of [USER_1, USER_2]) await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'member')").bind(ws, user).run();
  }
}

describe("RBAC & ABAC Policy Engine Core Logic", () => {
  beforeEach(addMembers);

  it("creates roles with fine-grained permissions and retrieves them", async () => {
    const rbac = new RbacService(db);
    const result = await rbac.createRole(
      WS_A,
      "Editor",
      [
        { resource: "documents", action: "read" },
        { resource: "documents", action: "write" },
      ],
      "Can view and edit documents",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.role.name).toBe("Editor");
    expect(result.role.workspace_id).toBe(WS_A);

    const roles = await rbac.getRoles(WS_A);
    expect(roles).toHaveLength(1);
    expect(roles[0]?.name).toBe("Editor");
    expect(roles[0]?.permissions).toHaveLength(2);
  });

  it("checks exact, resource wildcard, and action wildcard permissions", async () => {
    const rbac = new RbacService(db);

    // Create custom role with action wildcard (documents:*)
    const editorRole = await rbac.createRole(WS_A, "DocMaster", [{ resource: "documents", action: "*" }]);
    if (!editorRole.ok) return;

    // Create role with resource wildcard (*:read)
    const readerRole = await rbac.createRole(WS_A, "Auditor", [{ resource: "*", action: "read" }]);
    if (!readerRole.ok) return;

    await rbac.assignRole(WS_A, USER_1, editorRole.role.id);
    await rbac.assignRole(WS_A, USER_2, readerRole.role.id);

    // User 1 has documents:* -> can read, write, and delete documents
    expect(await rbac.can(WS_A, USER_1, "documents", "read")).toBe(true);
    expect(await rbac.can(WS_A, USER_1, "documents", "delete")).toBe(true);
    // User 1 cannot access billing
    expect(await rbac.can(WS_A, USER_1, "billing", "write")).toBe(false);

    // User 2 has *:read -> can read documents and invoices, but cannot write
    expect(await rbac.can(WS_A, USER_2, "documents", "read")).toBe(true);
    expect(await rbac.can(WS_A, USER_2, "invoices", "read")).toBe(true);
    expect(await rbac.can(WS_A, USER_2, "documents", "write")).toBe(false);
  });

  it("superadmin wildcard (*:*) grants access to every resource and action", async () => {
    const rbac = new RbacService(db);
    const adminRole = await rbac.createRole(WS_A, "Admin", [{ resource: "*", action: "*" }]);
    if (!adminRole.ok) return;

    await rbac.assignRole(WS_A, USER_1, adminRole.role.id);

    expect(await rbac.can(WS_A, USER_1, "finance", "transfer")).toBe(true);
    expect(await rbac.can(WS_A, USER_1, "security", "rotate_keys")).toBe(true);
  });

  it("enforces strict multi-tenant boundary isolation", async () => {
    const rbac = new RbacService(db);

    // Give User 1 superadmin role in Workspace Alpha
    const adminRole = await rbac.createRole(WS_A, "Admin", [{ resource: "*", action: "*" }]);
    if (!adminRole.ok) return;
    await rbac.assignRole(WS_A, USER_1, adminRole.role.id);

    // In Workspace Alpha -> access granted
    expect(await rbac.can(WS_A, USER_1, "documents", "delete")).toBe(true);

    // In Workspace Beta -> access MUST BE DENIED!
    expect(await rbac.can(WS_B, USER_1, "documents", "delete")).toBe(false);
  });

  it("revoking a role immediately removes all associated capabilities", async () => {
    const rbac = new RbacService(db);
    const role = await rbac.createRole(WS_A, "Manager", [{ resource: "reports", action: "export" }]);
    if (!role.ok) return;

    await rbac.assignRole(WS_A, USER_1, role.role.id);
    expect(await rbac.can(WS_A, USER_1, "reports", "export")).toBe(true);

    const revoked = await rbac.revokeRole(WS_A, USER_1, role.role.id);
    expect(revoked).toBe(true);

    // Permission check immediately fails
    expect(await rbac.can(WS_A, USER_1, "reports", "export")).toBe(false);
  });
});

describe("RBAC Route Guards & Middleware Integration", () => {
  beforeEach(addMembers);

  const createApp = (userId = USER_1, role = "member", wsId = WS_A) => {
    const app = new Hono<RbacEnv>();

    // Mock auth & workspace context
    app.use("*", async (c, next) => {
      c.set("user", { uid: userId, email: `${userId}@test.com` });
      c.set("workspace", { id: wsId, role });
      await next();
    });

    app.route("/api", createRbacRoutes());

    // Protected dummy endpoint
    app.get("/api/reports/financial", requirePermission("reports", "view_financial"), (c) => c.json({ report: "top_secret_data" }, 200));

    return app;
  };

  it("returns 403 Forbidden when caller lacks required permission", async () => {
    const app = createApp(USER_1, "member", WS_A);
    const res = await app.fetch(new Request("http://localhost/api/reports/financial"), { DB: db });

    expect(res.status).toBe(403);
    const json = (await res.json()) as { error: { code: string; message: string }; required: string };
    expect(json.error).toEqual({ code: "PERMISSION_DENIED", message: "Permission denied" });
    expect(json.required).toBe("reports:view_financial");
  });

  it("passes request when caller is granted the required permission", async () => {
    const rbac = new RbacService(db);
    const role = await rbac.createRole(WS_A, "FinancialViewer", [{ resource: "reports", action: "view_financial" }]);
    if (!role.ok) return;
    await rbac.assignRole(WS_A, USER_1, role.role.id);

    const app = createApp(USER_1, "member", WS_A);
    const res = await app.fetch(new Request("http://localhost/api/reports/financial"), { DB: db });

    expect(res.status).toBe(200);
    const json = (await res.json()) as { report: string };
    expect(json.report).toBe("top_secret_data");
  });

  it("workspace owner automatically bypasses permission checks", async () => {
    // User is owner -> automatically allowed without explicit RBAC row
    const app = createApp(USER_1, "owner", WS_A);
    const res = await app.fetch(new Request("http://localhost/api/reports/financial"), { DB: db });

    expect(res.status).toBe(200);
  });
});

// Story 0.19 (threat model B4-B7): you cannot grant what you do not hold, no self-assignment by non-owners, targets must
// be workspace members, permission strings are validated, and 500 bodies carry no DB text.
describe("RBAC grant escalation (story 0.19)", () => {
  const OWNER = "usr_owner";
  const MEMBER_U = "usr_target";
  const OUTSIDER = "usr_outsider";

  const appFor = (userId: string, role: string, options: RbacRouteOptions = {}) => {
    const app = new Hono<RbacEnv>();
    app.use("*", async (c, next) => {
      c.set("user", { uid: userId });
      c.set("workspace", { id: WS_A, role });
      await next();
    });
    app.route("/api", createRbacRoutes(options));
    return app;
  };

  const post = async (app: Hono<RbacEnv>, path: string, body: unknown) => {
    const res = await app.fetch(
      new Request(`http://localhost/api${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { DB: db },
    );
    return { status: res.status, text: await res.text() };
  };

  async function addMember(userId: string, role: "owner" | "admin" | "member"): Promise<void> {
    await db.prepare("INSERT OR IGNORE INTO mw_workspaces (id, name, owner_id) VALUES (?, ?, ?)").bind(WS_A, "Alpha", OWNER).run();
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, ?)").bind(WS_A, userId, role).run();
  }

  /** Creates a role in WS_A directly through the service (no route checks) and returns its id. */
  async function makeRole(name: string, permissions: Permission[]): Promise<string> {
    const r = await new RbacService(db).createRole(WS_A, name, permissions);
    if (!r.ok) throw new Error(r.error);
    return r.role.id;
  }

  /** Gives `userId` a role carrying exactly `permissions`. */
  async function grant(userId: string, permissions: Permission[]): Promise<void> {
    const roleId = await makeRole(`grant-${userId}-${crypto.randomUUID()}`, permissions);
    await new RbacService(db).assignRole(WS_A, userId, roleId);
  }

  const assignmentCount = async (userId: string): Promise<number> =>
    (await db.prepare("SELECT COUNT(*) AS n FROM rbac_role_assignments WHERE workspace_id = ? AND user_id = ?").bind(WS_A, userId).first<{ n: number }>())!.n;
  const roleCount = async (): Promise<number> =>
    (await db.prepare("SELECT COUNT(*) AS n FROM rbac_roles WHERE workspace_id = ?").bind(WS_A).first<{ n: number }>())!.n;

  const P = (s: string): Permission => {
    const [resource, action] = s.split(":");
    return { resource: resource!, action: action! };
  };

  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await addMember(OWNER, "owner");
    await addMember(USER_1, "member");
    await addMember(MEMBER_U, "member");
  });
  afterEach(() => {
    errorSpy.mockRestore();
  });

  // Story 3.4: roles.write and roles.assign are owner-only and not delegable, so a member holding roles:assign or
  // roles:write (the delegates of story 0.19) is refused before any grant is looked at: 403 FORBIDDEN_PERMISSION.
  const expectRefused = (res: { status: number; text: string }) => {
    expect(res.status).toBe(403);
    expect((JSON.parse(res.text) as { error: { code: string } }).error.code).toBe("FORBIDDEN_PERMISSION");
  };

  it("ASSIGN_WITHIN_GRANT (story 3.4): a roles:assign + docs:read member may no longer assign role{docs:read}", async () => {
    await grant(USER_1, [P("roles:assign"), P("docs:read")]);
    const roleId = await makeRole("Reader", [P("docs:read")]);
    const res = await post(appFor(USER_1, "member"), "/roles/assign", { userId: MEMBER_U, roleId });
    expectRefused(res);
    expect(await new RbacService(db).can(WS_A, MEMBER_U, "docs", "read")).toBe(false);
  });

  it("ASSIGN_EXCEEDS: roles:assign alone cannot assign a *:* role", async () => {
    await grant(USER_1, [P("roles:assign")]);
    const roleId = await makeRole("Admin", [P("*:*")]);
    const res = await post(appFor(USER_1, "member"), "/roles/assign", { userId: MEMBER_U, roleId });
    expectRefused(res);
    expect(await assignmentCount(MEMBER_U)).toBe(0);
  });

  it("SELF_ASSIGN: a non-owner cannot assign any role to themselves, even one within their grants", async () => {
    await grant(USER_1, [P("roles:assign"), P("docs:read")]);
    const within = await makeRole("Reader", [P("docs:read")]);
    const admin = await makeRole("Admin", [P("*:*")]);
    const before = await assignmentCount(USER_1);
    for (const roleId of [within, admin]) {
      const res = await post(appFor(USER_1, "member"), "/roles/assign", { userId: USER_1, roleId });
      expectRefused(res);
    }
    expect(await assignmentCount(USER_1)).toBe(before);
  });

  it("OWNER_ANY: the workspace owner may assign a *:* role to a member", async () => {
    const roleId = await makeRole("Admin", [P("*:*")]);
    const res = await post(appFor(OWNER, "owner"), "/roles/assign", { userId: MEMBER_U, roleId });
    expect(res.status).toBe(200);
    expect(await new RbacService(db).can(WS_A, MEMBER_U, "anything", "goes")).toBe(true);
  });

  it("NON_MEMBER: assigning to a user who is not in the workspace is 404 and writes nothing", async () => {
    const roleId = await makeRole("Reader", [P("docs:read")]);
    const res = await post(appFor(OWNER, "owner"), "/roles/assign", { userId: OUTSIDER, roleId });
    expect(res.status).toBe(404);
    expect((JSON.parse(res.text) as { error: { code: string } }).error.code).toBe("USER_NOT_IN_WORKSPACE");
    expect(await assignmentCount(OUTSIDER)).toBe(0);
  });

  it("an unknown role is still 404", async () => {
    const res = await post(appFor(OWNER, "owner"), "/roles/assign", { userId: MEMBER_U, roleId: "role_nope" });
    expect(res.status).toBe(404);
    expect(await assignmentCount(MEMBER_U)).toBe(0);
  });

  it("MEMBERSHIP_LOOKUP_FAILS: missing membership tables fail closed with a generic 500 and no row", async () => {
    const roleId = await makeRole("Reader", [P("docs:read")]);
    await db.prepare("DROP TABLE mw_members").run();
    const res = await post(appFor(OWNER, "owner"), "/roles/assign", { userId: MEMBER_U, roleId });
    expect(res.status).toBe(500);
    expect(JSON.parse(res.text)).toEqual({ error: { code: "MEMBERSHIP_UNAVAILABLE", message: "Workspace membership unavailable" } });
    expect(res.text).not.toMatch(/mw_members|no such table/i);
    expect(errorSpy).toHaveBeenCalled();
    expect(await assignmentCount(MEMBER_U)).toBe(0);
  });

  it("CREATE_WILDCARD: a roles:write holder cannot create a role with *:* or roles:assign they lack", async () => {
    await grant(USER_1, [P("roles:write")]);
    const before = await roleCount();
    for (const perm of ["*:*", "roles:assign"]) {
      const res = await post(appFor(USER_1, "member"), "/roles", { name: `Escalate ${perm}`, permissions: [P(perm)] });
      expectRefused(res);
    }
    expect(await roleCount()).toBe(before);
  });

  it("CREATE_WILDCARD: holding docs:* does not cover *:read", async () => {
    await grant(USER_1, [P("roles:write"), P("docs:*")]);
    const res = await post(appFor(USER_1, "member"), "/roles", { name: "Readers", permissions: [P("*:read")] });
    expectRefused(res);
  });

  it("CREATE_WITHIN (story 3.4): a roles:write + docs:read member may no longer create role{docs:read}; the owner may", async () => {
    await grant(USER_1, [P("roles:write"), P("docs:read")]);
    const body = { name: "Reader", permissions: [{ resource: " Docs ", action: "READ" }] };
    expectRefused(await post(appFor(USER_1, "member"), "/roles", body));
    const res = await post(appFor(OWNER, "owner"), "/roles", body);
    expect(res.status).toBe(201);
    expect((JSON.parse(res.text) as { role: { permissions: Permission[] } }).role.permissions).toEqual([P("docs:read")]);
  });

  it("BAD_PERMISSION_STRING: a malformed resource or an empty action is 400 INVALID_PERMISSION", async () => {
    const before = await roleCount();
    for (const perm of [
      { resource: "Docs Read!", action: "read" },
      { resource: "docs", action: "" },
    ]) {
      const res = await post(appFor(OWNER, "owner"), "/roles", { name: "Bad", permissions: [perm] });
      expect(res.status).toBe(400);
      expect((JSON.parse(res.text) as { error: { code: string } }).error.code).toBe("INVALID_PERMISSION");
    }
    expect(await roleCount()).toBe(before);
  });

  it("UNKNOWN_WITH_LIST: with knownPermissions set, an unlisted permission or wildcard is 400 UNKNOWN_PERMISSION", async () => {
    const options = { knownPermissions: ["docs:read", "docs:write", "docs:*"] };
    for (const perm of ["billing:refund", "*:*"]) {
      const res = await post(appFor(OWNER, "owner", options), "/roles", { name: "Unknown", permissions: [P(perm)] });
      expect(res.status).toBe(400);
      expect((JSON.parse(res.text) as { error: { code: string } }).error.code).toBe("UNKNOWN_PERMISSION");
    }
    const ok = await post(appFor(OWNER, "owner", options), "/roles", { name: "Docs", permissions: [P("docs:*")] });
    expect(ok.status).toBe(201);
  });

  it("REVOKE_EXCEEDS: a non-owner cannot revoke a role carrying a permission they lack", async () => {
    await grant(USER_1, [P("roles:assign"), P("docs:read")]);
    const admin = await makeRole("Admin", [P("*:*")]);
    await new RbacService(db).assignRole(WS_A, MEMBER_U, admin);
    const res = await post(appFor(USER_1, "member"), "/roles/revoke", { userId: MEMBER_U, roleId: admin });
    expectRefused(res);
    expect(await assignmentCount(MEMBER_U)).toBe(1);

    // Story 3.4: within their grants too, a member delegate is refused; the owner revokes.
    const reader = await makeRole("Reader", [P("docs:read")]);
    await new RbacService(db).assignRole(WS_A, MEMBER_U, reader);
    expectRefused(await post(appFor(USER_1, "member"), "/roles/revoke", { userId: MEMBER_U, roleId: reader }));
    const ok = await post(appFor(OWNER, "owner"), "/roles/revoke", { userId: MEMBER_U, roleId: reader });
    expect(ok.status).toBe(200);
    expect((JSON.parse(ok.text) as { success: boolean }).success).toBe(true);
  });

  it("DB_ERROR_500: a failing insert returns a generic 500 without the DB text, and logs it", async () => {
    await db.prepare("DROP TABLE rbac_permissions").run();
    const res = await post(appFor(OWNER, "owner"), "/roles", { name: "Broken", permissions: [P("docs:read")] });
    expect(res.status).toBe(500);
    expect(JSON.parse(res.text)).toEqual({ error: { code: "INTERNAL_ERROR", message: "Failed to create role" } });
    expect(res.text).not.toMatch(/rbac_permissions|no such table|SQLITE/i);
    expect(errorSpy).toHaveBeenCalled();
  });
});

// Story 3.4: the permission resolver this brick provides to every other brick's requirePermission. Default roles allow;
// an exact grant of the brick's permission (<brick>/<resource>:<action>) adds, for a delegable permission only, while the
// user is still a member of the membership the role was assigned in. Wildcards and unqualified grants never count.
describe("permission resolver (story 3.4)", () => {
  const q = (userId: string, role: string, over: Partial<PermissionQuery> = {}): PermissionQuery => ({
    ctx: { userId, workspaceId: WS_A, role },
    brick: "subscription-plans",
    permission: "subscriptions.change",
    qualified: "subscription-plans/subscriptions.change",
    resource: "subscriptions",
    action: "change",
    defaultRoles: ["owner", "admin"],
    delegable: true,
    ...over,
  });
  const ask = (query: PermissionQuery, resolve = createPermissionResolver(db)) => resolve(query);
  const join = (userId: string, role = "member") =>
    db
      .prepare("INSERT INTO mw_members (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, strftime('%Y-%m-%d %H:%M:%f', 'now'))")
      .bind(WS_A, userId, role)
      .run();
  const leave = (userId: string) => db.prepare("DELETE FROM mw_members WHERE workspace_id = ? AND user_id = ?").bind(WS_A, userId).run();
  const roleWith = async (name: string, permissions: Permission[]) => {
    const r = await new RbacService(db).createRole(WS_A, name, permissions);
    if (!r.ok) throw new Error(r.error);
    return r.role.id;
  };
  const WORKSPACE_DELETE = {
    brick: "multi-workspace",
    permission: "workspace.delete",
    qualified: "multi-workspace/workspace.delete",
    resource: "workspace",
    action: "delete",
    defaultRoles: ["owner"],
    delegable: false,
  };

  beforeEach(async () => {
    await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, 'A', 'owner')").bind(WS_A).run();
  });

  it("allows the declared default roles without reading any grant", async () => {
    expect(await ask(q(USER_1, "owner"))).toBe(true);
    expect(await ask(q(USER_1, "admin"))).toBe(true);
    expect(await ask(q(USER_1, "member"))).toBe(false);
  });

  it("an exact grant of a delegable brick permission lets a member through; revoking it brings back the refusal", async () => {
    await join(USER_1);
    const billing = await roleWith("billing", [{ resource: "subscription-plans/subscriptions", action: "change" }]);
    await new RbacService(db).assignRole(WS_A, USER_1, billing);
    expect(await ask(q(USER_1, "member"))).toBe(true);
    // Only that permission, of that brick, in that workspace.
    expect(await ask(q(USER_1, "member", { action: "cancel", permission: "subscriptions.cancel" }))).toBe(false);
    expect(await ask(q(USER_1, "member", { brick: "other-brick" }))).toBe(false);
    expect(await ask(q(USER_1, "member", { ctx: { userId: USER_1, workspaceId: WS_B, role: "member" } }))).toBe(false);
    // Nor a builder's own check on the same resource and action.
    expect(await new RbacService(db).can(WS_A, USER_1, "subscriptions", "change")).toBe(false);
    await new RbacService(db).revokeRole(WS_A, USER_1, billing);
    expect(await ask(q(USER_1, "member"))).toBe(false);
  });

  it("legacy wildcard and unqualified grants grant nothing for brick permissions, but still work for a builder's own checks", async () => {
    await join(USER_1);
    const legacy = await roleWith("legacy", [
      { resource: "*", action: "*" },
      { resource: "*", action: "delete" },
      { resource: "subscriptions", action: "*" },
      { resource: "subscriptions", action: "change" },
      { resource: "workspace", action: "delete" },
    ]);
    await new RbacService(db).assignRole(WS_A, USER_1, legacy);
    expect(await ask(q(USER_1, "member"))).toBe(false);
    expect(await ask(q(USER_1, "admin", WORKSPACE_DELETE))).toBe(false);
    expect(await ask(q(USER_1, "member", WORKSPACE_DELETE))).toBe(false);
    // The builder's own resource:action checks keep their wildcards.
    expect(await new RbacService(db).can(WS_A, USER_1, "reports", "delete")).toBe(true);
  });

  it("an exact grant of an owner-only or non-delegable permission changes nothing", async () => {
    await join(USER_1);
    const del = await roleWith("deleter", [
      { resource: "multi-workspace/workspace", action: "delete" },
      { resource: "multi-workspace/members", action: "set_role" },
    ]);
    await new RbacService(db).assignRole(WS_A, USER_1, del);
    expect(await ask(q(USER_1, "member", WORKSPACE_DELETE))).toBe(false);
    // Owner-only is never delegable, whatever the query says.
    expect(await ask(q(USER_1, "member", { ...WORKSPACE_DELETE, delegable: true }))).toBe(false);
    expect(
      await ask(q(USER_1, "member", { brick: "multi-workspace", permission: "members.set_role", resource: "members", action: "set_role", delegable: false })),
    ).toBe(false);
  });

  it("an assignment counts only while the user is a member, and never after they were removed and invited again", async () => {
    await join(USER_1);
    const billing = await roleWith("billing", [{ resource: "subscription-plans/subscriptions", action: "change" }]);
    await new RbacService(db).assignRole(WS_A, USER_1, billing);
    expect(await ask(q(USER_1, "member"))).toBe(true);
    await leave(USER_1);
    expect(await ask(q(USER_1, "member"))).toBe(false);
    await join(USER_1);
    expect(await ask(q(USER_1, "member"))).toBe(false);
    // Assigning again in the new membership restores it.
    await new RbacService(db).assignRole(WS_A, USER_1, billing);
    expect(await ask(q(USER_1, "member"))).toBe(true);
  });

  it("an API-key request gets the default roles only", async () => {
    await join("apikey:k1");
    const billing = await roleWith("billing", [{ resource: "subscription-plans/subscriptions", action: "change" }]);
    await new RbacService(db).assignRole(WS_A, "apikey:k1", billing);
    const resolve = createPermissionResolver(db, { apiKey: true });
    expect(await ask(q("apikey:k1", "member"), resolve)).toBe(false);
    expect(await ask(q("apikey:k1", "admin"), resolve)).toBe(true);
  });

  it("reads the caller's grants once per request (per resolver), not once per check", async () => {
    let reads = 0;
    const counting = {
      prepare: (sql: string) => {
        if (/rbac_role_assignments/.test(sql)) reads++;
        return db.prepare(sql);
      },
      batch: db.batch.bind(db),
    } as unknown as D1Like;
    const resolve = createPermissionResolver(counting);
    for (let i = 0; i < 3; i++) await ask(q(USER_1, "member"), resolve);
    expect(reads).toBe(1);
    await ask(q(USER_1, "member"), createPermissionResolver(counting));
    expect(reads).toBe(2);
  });

  it("fails closed: a database error rejects rather than allowing; a default role is still decided", async () => {
    await db.prepare("DROP TABLE rbac_role_assignments").run();
    await expect(ask(q(USER_1, "member"))).rejects.toThrow();
    expect(await ask(q(USER_1, "admin"))).toBe(true);
  });

  it("a brick-permission grant must be exact: a wildcard on a namespaced resource is refused at role creation", async () => {
    const app = new Hono<RbacEnv>();
    app.use("*", async (c, next) => {
      c.set("user", { uid: "owner" });
      c.set("workspace", { id: WS_A, role: "owner" });
      await next();
    });
    app.route("/api", createRbacRoutes());
    const create = (permissions: Permission[]) =>
      app.fetch(
        new Request("http://localhost/api/roles", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: `X${permissions.length}${permissions[0]!.action}${permissions[0]!.resource}`, permissions }),
        }),
        { DB: db },
      );
    expect((await create([{ resource: "subscription-plans/subscriptions", action: "*" }])).status).toBe(400);
    expect((await create([{ resource: "subscription-plans/*", action: "change" }])).status).toBe(400);
    expect((await create([{ resource: "subscription-plans/subscriptions", action: "change" }])).status).toBe(201);
  });

  it("this brick's own routes are owner-only and not delegable: a member holding roles:write or the exact grant is refused", async () => {
    await join(USER_1);
    const delegate = await roleWith("delegate", [
      { resource: "roles", action: "write" },
      { resource: "rbac-policy/roles", action: "write" },
    ]);
    await new RbacService(db).assignRole(WS_A, USER_1, delegate);
    const app = new Hono<RbacEnv>();
    app.use("*", async (c, next) => {
      c.set("user", { uid: USER_1 });
      c.set("workspace", { id: WS_A, role: "member" });
      await next();
    });
    app.route("/api", createRbacRoutes());
    const res = await app.fetch(
      new Request("http://localhost/api/roles", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "X" }) }),
      { DB: db },
    );
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("FORBIDDEN_PERMISSION");
    expect(await new RbacService(db).getRoles(WS_A)).toHaveLength(1);
  });

  it("GET /policies/check?permission= gives the same answer as the decision every brick route makes", async () => {
    const declared = [
      { brick: "subscription-plans", id: "subscriptions.change", defaultRoles: ["owner", "admin"] },
      { brick: "multi-workspace", id: "workspace.delete", defaultRoles: ["owner"] },
    ];
    await join(USER_1);
    const check = async (uid: string, role: string, permission: string) => {
      const app = new Hono<RbacEnv>();
      app.use("*", async (c, next) => {
        c.set("user", { uid });
        c.set("workspace", { id: WS_A, role });
        await next();
      });
      app.route("/api", createRbacRoutes({ permissions: declared }));
      const res = await app.fetch(new Request(`http://localhost/api/policies/check?permission=${encodeURIComponent(permission)}`), { DB: db });
      return { status: res.status, body: (await res.json()) as { allowed?: boolean } };
    };
    const asked = (d: (typeof declared)[number], role: string) => {
      const [resource, action] = d.id.split(".") as [string, string];
      return q(USER_1, role, {
        brick: d.brick,
        permission: d.id,
        qualified: `${d.brick}/${d.id}`,
        resource,
        action,
        defaultRoles: d.defaultRoles,
        delegable: d.defaultRoles.length > 1,
      });
    };
    const matrix = async () => {
      for (const role of ["owner", "admin", "member"]) {
        for (const d of declared) {
          const answer = await check(USER_1, role, `${d.brick}/${d.id}`);
          expect(answer.status).toBe(200);
          const query = asked(d, role);
          expect(answer.body.allowed, `${role} ${d.brick}/${d.id}`).toBe(await ask(query));
          expect(answer.body.allowed).toBe(await decideBrickPermission(db, { ...query }));
        }
      }
    };
    await matrix();
    expect((await check(USER_1, "member", "subscription-plans/subscriptions.change")).body.allowed).toBe(false);
    const billing = await roleWith("billing", [
      { resource: "subscription-plans/subscriptions", action: "change" },
      { resource: "multi-workspace/workspace", action: "delete" },
    ]);
    await new RbacService(db).assignRole(WS_A, USER_1, billing);
    await matrix();
    expect((await check(USER_1, "member", "subscription-plans/subscriptions.change")).body.allowed).toBe(true);
    expect((await check(USER_1, "member", "multi-workspace/workspace.delete")).body.allowed).toBe(false);
    expect((await check(USER_1, "member", "nobody/thing.do")).status).toBe(404);
  });
});
