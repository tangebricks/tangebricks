import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import m0001 from "../migrations/0001_rbac_policy.sql?raw";
import m0002 from "../migrations/0002_role_idempotency.sql?raw";
import m0003 from "../migrations/0003_assignment_membership.sql?raw";
import mw0001 from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import { RbacService, createPermissionResolver, createRbacRoutes, rbacMiddleware, requirePermission } from "../src/index.ts";
import type { RbacEnv } from "../src/index.ts";

// Story 14.36: every way to ask about a custom role gives the answer brick permissions give: it counts in the membership it
// was assigned in. An app whose own tables cannot tell memberships apart goes on as it did.

const db = env.DB as D1Like;
const WS = "ws-alpha";
const ADA = "usr_ada";
const BILLING = [
  { resource: "invoices", action: "refund" },
  { resource: "subscription-plans/subscriptions", action: "change" },
];

const run = (sql: string, ...values: unknown[]) =>
  db
    .prepare(sql)
    .bind(...values)
    .run();
const NOW = "strftime('%Y-%m-%d %H:%M:%f', 'now')";
const join = (role = "member") => run(`INSERT INTO mw_members (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ${NOW})`, WS, ADA, role);
const leave = () => run("DELETE FROM mw_members WHERE workspace_id = ? AND user_id = ?", WS, ADA);
/** Memberships are told apart by the millisecond. */
const later = () => new Promise((resolve) => setTimeout(resolve, 5));

async function billingRole(): Promise<string> {
  const made = await new RbacService(db).createRole(WS, "Billing", BILLING);
  if (!made.ok) throw new Error(made.error);
  return made.role.id;
}

/** Every way to ask whether Ada holds the role's builder permission, by name; all of them have to agree. */
async function answers(DB: D1Like = db): Promise<Record<string, boolean>> {
  const app = new Hono<RbacEnv>();
  app.use("*", async (c, next) => {
    c.set("user", { uid: ADA });
    c.set("workspace", { id: WS, role: "member" });
    await next();
  });
  app.use("*", rbacMiddleware);
  app.get("/guarded", requirePermission("invoices", "refund"), (c) => c.text("in"));
  app.get("/context", async (c) => c.json(await c.get("rbac")!.can("invoices", "refund")));
  app.route("/api", createRbacRoutes());
  const get = (path: string) => app.fetch(new Request(`http://localhost${path}`), { DB });
  const rbac = new RbacService(DB);
  return {
    requirePermission: (await get("/guarded")).status === 200,
    context: (await (await get("/context")).json()) as boolean,
    check: ((await (await get("/api/policies/check?resource=invoices&action=refund")).json()) as { allowed: boolean }).allowed,
    can: await rbac.can(WS, ADA, "invoices", "refund"),
    getUserPermissions: (await rbac.getUserPermissions(WS, ADA)).has("invoices:refund"),
    missingGrants: (await rbac.missingGrants(WS, ADA, [BILLING[0]!])).length === 0,
  };
}
const all = (allowed: boolean) => ({
  requirePermission: allowed,
  context: allowed,
  check: allowed,
  can: allowed,
  getUserPermissions: allowed,
  missingGrants: allowed,
});
const brickPermission = (DB: D1Like = db) =>
  createPermissionResolver(DB)({
    ctx: { userId: ADA, workspaceId: WS, role: "member" },
    brick: "subscription-plans",
    permission: "subscriptions.change",
    qualified: "subscription-plans/subscriptions.change",
    resource: "subscriptions",
    action: "change",
    defaultRoles: ["owner", "admin"],
    delegable: true,
  });

/** The database, counting the statements it runs. */
function counting(): { DB: D1Like; statements: string[] } {
  const statements: string[] = [];
  const DB = { prepare: (sql: string) => (statements.push(sql), db.prepare(sql)), batch: db.batch.bind(db) } as unknown as D1Like;
  return { DB, statements };
}

async function dropMembers(): Promise<void> {
  const found = await db.prepare("SELECT type FROM sqlite_master WHERE name = 'mw_members'").first<{ type: string }>();
  if (found) await run(`DROP ${found.type} mw_members`);
}

beforeEach(async () => {
  expect.hasAssertions();
  await dropMembers();
  for (const table of ["rbac_role_assignments", "rbac_permissions", "rbac_roles", "mw_invites", "mw_workspaces", "app_people"]) {
    await run(`DROP TABLE IF EXISTS ${table}`);
  }
  for (const sql of [m0001, m0002, m0003, mw0001]) await applyMigration(db, sql);
  await run("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, 'Alpha', 'usr_owner')", WS);
});

describe("a custom role counts in the membership it was assigned in", () => {
  it("while the member stays, also when their workspace role changes", async () => {
    await join("admin");
    await new RbacService(db).assignRole(WS, ADA, await billingRole());
    expect(await answers()).toEqual(all(true));
    await run("UPDATE mw_members SET role = 'member' WHERE user_id = ?", ADA);
    expect(await answers()).toEqual(all(true));
    expect(await brickPermission()).toBe(true);
  });

  it("not after they left, nor in a later membership until it is assigned again", async () => {
    await join();
    const role = await billingRole();
    await new RbacService(db).assignRole(WS, ADA, role);
    await leave();
    expect(await answers()).toEqual(all(false));
    await later();
    await join();
    expect(await answers()).toEqual(all(false));
    expect(await brickPermission()).toBe(false);
    await new RbacService(db).assignRole(WS, ADA, role);
    expect(await answers()).toEqual(all(true));
    expect(await brickPermission()).toBe(true);
  });

  it("an assignment from before migration 0003 counts when it was made during the current membership", async () => {
    await join();
    const role = await billingRole();
    const assigned = (when: string) =>
      run(
        `INSERT OR REPLACE INTO rbac_role_assignments (workspace_id, user_id, role_id, assigned_at) VALUES (?, ?, ?, datetime('now', ?))`,
        WS,
        ADA,
        role,
        when,
      );
    await assigned("+1 minute");
    expect(await answers()).toEqual(all(true));
    await assigned("-1 day");
    expect(await answers()).toEqual(all(false));
  });

  it("not once the role is deleted, or belongs to another workspace", async () => {
    await join();
    const role = await billingRole();
    await new RbacService(db).assignRole(WS, ADA, role);
    await run("UPDATE rbac_roles SET workspace_id = 'ws-beta' WHERE id = ?", role);
    expect(await answers()).toEqual(all(false));
    await run("UPDATE rbac_roles SET workspace_id = ? WHERE id = ?", WS, role);
    expect(await answers()).toEqual(all(true));
    await run("DELETE FROM rbac_roles WHERE id = ?", role);
    expect(await answers()).toEqual(all(false));
  });

  it("is read in one statement", async () => {
    await join();
    await new RbacService(db).assignRole(WS, ADA, await billingRole());
    const { DB, statements } = counting();
    expect(await new RbacService(DB).can(WS, ADA, "invoices", "refund")).toBe(true);
    expect(statements).toHaveLength(1);
  });
});

describe("an app that keeps its members in its own tables", () => {
  /** `mw_members` as a view over the app's table, with `joined` as its joined_at (left out when null). */
  async function view(joined: string | null): Promise<void> {
    await dropMembers();
    await run("CREATE TABLE IF NOT EXISTS app_people (team TEXT, person TEXT, since)");
    await run(
      `CREATE VIEW mw_members AS SELECT team AS workspace_id, person AS user_id, 'member' AS role${joined === null ? "" : `, ${joined} AS joined_at`} FROM app_people`,
    );
  }
  const assignedEarlier = async () =>
    run(
      "INSERT INTO rbac_role_assignments (workspace_id, user_id, role_id, assigned_at) VALUES (?, ?, ?, datetime('now', '-1 day'))",
      WS,
      ADA,
      await billingRole(),
    );

  it.each([
    ["without joined_at", null],
    ["with null", "NULL"],
    ["with a time that cannot be read", "'last spring'"],
  ])("%s: its own checks count the role while the person is a member, as before", async (_name, joined) => {
    await view(joined);
    await run("INSERT INTO app_people VALUES (?, ?, ?)", WS, ADA, "x");
    await assignedEarlier();
    expect(await answers()).toEqual(all(true));
    // Brick permissions stay as they were: nothing is granted where memberships cannot be told apart.
    if (joined === null) await expect(brickPermission()).rejects.toThrow(/joined_at/);
    else expect(await brickPermission()).toBe(false);
    await run("DELETE FROM app_people");
    expect(await answers()).toEqual(all(false));
  });

  it.each([1_780_000_000, 1_780_000_000_123, 1_780_000_000.123456])("joined_at as the number %d tells memberships apart", async (since) => {
    await view("since");
    await run("INSERT INTO app_people VALUES (?, ?, ?)", WS, ADA, since);
    const role = await billingRole();
    await new RbacService(db).assignRole(WS, ADA, role);
    expect(await answers()).toEqual(all(true));
    expect(await brickPermission()).toBe(true);
    await run("UPDATE app_people SET since = since + 1000");
    expect(await answers()).toEqual(all(false));
  });

  it.each([1, 1000])("an assignment from before migration 0003 is compared with a joined_at in Unix time (times %d)", async (unit) => {
    await view("since");
    const now = Date.now() / 1000;
    await run("INSERT INTO app_people VALUES (?, ?, ?)", WS, ADA, (now - 2 * 86_400) * unit);
    await assignedEarlier();
    expect(await answers()).toEqual(all(true));
    await run("UPDATE app_people SET since = ?", (now - 3600) * unit);
    expect(await answers()).toEqual(all(false));
    // Brick permissions stay as they were: they count no such assignment.
    expect(await brickPermission()).toBe(false);
  });

  it("no workspace tables at all: an assigned role counts, as before, for two statements a check", async () => {
    await run("DROP TABLE mw_members");
    await assignedEarlier();
    expect(await answers()).toEqual(all(true));
    await expect(brickPermission()).rejects.toThrow(/mw_members/);
    const { DB, statements } = counting();
    await new RbacService(DB).can(WS, ADA, "invoices", "refund");
    expect(statements).toHaveLength(2);
  });

  it.each(["no workspace tables", "a view without joined_at"])("%s: assignRole assigns, once however often it is asked", async (what) => {
    if (what === "no workspace tables") await run("DROP TABLE mw_members");
    else {
      await view(null);
      await run("INSERT INTO app_people VALUES (?, ?, ?)", WS, ADA, "x");
    }
    const role = await billingRole();
    for (let time = 0; time < 2; time++) expect(await new RbacService(db).assignRole(WS, ADA, role)).toBe(true);
    expect(await answers()).toEqual(all(true));
    const rows = await db.prepare("SELECT member_since FROM rbac_role_assignments").all();
    expect(rows.results).toEqual([{ member_since: null }]);
    expect(await new RbacService(db).assignRole("ws-beta", ADA, role)).toBe(false);
  });

  it("assignRole passes any other error on, and assigns nothing", async () => {
    await view("since");
    const role = await billingRole();
    await run("DROP TABLE app_people");
    await expect(new RbacService(db).assignRole(WS, ADA, role)).rejects.toThrow(/app_people/);
    expect((await db.prepare("SELECT 1 FROM rbac_role_assignments").all()).results).toEqual([]);
  });

  it("a member view that is broken refuses: an error is never read as 'no workspace tables'", async () => {
    await view("since");
    await assignedEarlier();
    await run("DROP TABLE app_people");
    await expect(new RbacService(db).can(WS, ADA, "invoices", "refund")).rejects.toThrow();
  });
});
