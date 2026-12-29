import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration, type D1Like } from "@tangebricks/sdk";
import { runBrickConformance } from "@tangebricks/harness/conformance";
import { conformanceContext, CONFORMANCE_USER } from "../../multi-workspace/test/support/conformance-context.ts";
import m0001 from "../migrations/0001_in_app_notifications.sql?raw";
import m0002 from "../migrations/0002_notification_idempotency.sql?raw";
import mw0001 from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import mw0002 from "../../multi-workspace/migrations/0002_invite_email_expiry.sql?raw";
import mw0003 from "../../multi-workspace/migrations/0003_two_factor_rule.sql?raw";
import { createNotificationRoutes } from "../src/index.ts";

// The routes read the user and workspace from the verified context only; conformanceContext stands in for the identity
// and workspace middleware. POST /notifications checks that the target user belongs to the caller's workspace in
// multi-workspace's mw_members, so multi-workspace's real migrations run with the brick's, and every membership is
// seeded here explicitly.
const app = new Hono();
app.use("*", conformanceContext());
app.route("/", createNotificationRoutes());

/** A member of workspace A only: B may not notify them. */
const A_ONLY = "usr_conf_a_only";

/** The conformance user owns the kit's other workspaces (the idempotency, error and secret-scope checks act there). */
const MEMBERSHIP_FIXTURE = `
INSERT OR IGNORE INTO mw_members (workspace_id, user_id, role) VALUES
  ('ws_conf_idemp', '${CONFORMANCE_USER}', 'owner'),
  ('ws_conf_err', '${CONFORMANCE_USER}', 'owner'),
  ('ws_conf_scope', '${CONFORMANCE_USER}', 'owner');
`;

runBrickConformance({
  brickDir: "bricks/in-app-notifications",
  app,
  migrations: {
    "migrations/0001_in_app_notifications.sql": m0001,
    "migrations/0002_notification_idempotency.sql": m0002,
    "zz-multi-workspace/0001_multi_workspace.sql": mw0001,
    "zz-multi-workspace/0002_invite_email_expiry.sql": mw0002,
    "zz-multi-workspace/0003_two_factor_rule.sql": mw0003,
    "zz-multi-workspace/0003_conformance_memberships.sql": MEMBERSHIP_FIXTURE,
  },
  // multi-workspace's registry: a workspace row is keyed by its own id, which is the workspace.
  globalTables: ["mw_workspaces"],
  seed: async (db, { workspaceA, workspaceB }) => {
    const member = "INSERT OR IGNORE INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, ?)";
    await db.prepare(member).bind(workspaceA, CONFORMANCE_USER, "owner").run();
    await db.prepare(member).bind(workspaceB, CONFORMANCE_USER, "owner").run();
    await db.prepare(member).bind(workspaceA, A_ONLY, "member").run();
    // The same user has a notification in each workspace, so a probe from B is made by someone A's row belongs to.
    await db
      .prepare(
        "INSERT OR IGNORE INTO notif_notifications (id, workspace_id, user_id, title, body) VALUES ('ntf_conf_a', ?, ?, 'Confidential Item A', 'A only')",
      )
      .bind(workspaceA, CONFORMANCE_USER)
      .run();
    // Two unread in B against one in A, so B's own badge count can be told from a leak of A's.
    for (const id of ["ntf_conf_b1", "ntf_conf_b2"]) {
      await db
        .prepare("INSERT OR IGNORE INTO notif_notifications (id, workspace_id, user_id, title, body) VALUES (?, ?, ?, 'Item B', 'B only')")
        .bind(id, workspaceB, CONFORMANCE_USER)
        .run();
    }
  },
  testRequests: [
    { method: "GET", path: "/notifications?workspaceId=ws_conf_alpha" },
    { method: "GET", path: "/notifications/unread-count?workspaceId=ws_conf_alpha" },
    { method: "PATCH", path: "/notifications/ntf_conf_a/read" },
    { method: "DELETE", path: "/notifications/ntf_conf_a" },
    // B may not notify someone who belongs to A only: 404 NOT_A_MEMBER, and nothing is stored in either workspace.
    { method: "POST", path: "/notifications", body: { userId: A_ONLY, title: "Probe", body: "p" } },
  ],
  writeRequests: [
    { method: "POST", path: "/notifications", body: { title: "Build finished", body: "Your export is ready" } },
    { method: "POST", path: "/notifications/mark-all-read" },
  ],
  errorRequests: [
    // No identity at all.
    { method: "GET", path: "/notifications" },
    { method: "POST", path: "/notifications", body: { title: "t", body: "b" } },
    { method: "PATCH", path: "/notifications/ntf_missing/read" },
    // A signed-in caller with a bad request.
    { method: "POST", path: "/notifications", headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" }, body: "{not json" },
    { method: "POST", path: "/notifications", headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" }, body: { title: "" } },
    { method: "POST", path: "/notifications", headers: { "x-workspace-id": "ws_conf_err", "x-test-role": "member" }, body: { title: "t", body: "b" } },
    {
      method: "POST",
      path: "/notifications",
      headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" },
      body: { userId: "usr_outsider", title: "t", body: "b" },
    },
    { method: "PATCH", path: "/notifications/ntf_missing/read", headers: { "x-workspace-id": "ws_conf_err" } },
    { method: "DELETE", path: "/notifications/ntf_missing", headers: { "x-workspace-id": "ws_conf_err" } },
  ],
});

// Concurrency and cross-workspace regressions for the write paths (story 3.2).
describe("in-app-notifications: racing writes and cross-workspace ids", () => {
  const db = env.DB as D1Like;

  beforeEach(async () => {
    for (const t of ["notif_notifications", "mw_members", "mw_workspaces", "mw_invites"]) await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
    for (const m of [m0001, m0002, mw0001, mw0002]) await applyMigration(db, m);
    for (const ws of ["ws_conf_race", "ws_conf_other"]) {
      await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')").bind(ws, CONFORMANCE_USER).run();
    }
  });

  const post = (body: unknown, headers: Record<string, string> = {}) =>
    app.request(
      "/notifications",
      { method: "POST", headers: { "Content-Type": "application/json", "x-workspace-id": "ws_conf_race", ...headers }, body: JSON.stringify(body) },
      { DB: db },
    );
  const count = async (where = "1 = 1", params: unknown[] = []) =>
    Number(
      (
        await db
          .prepare(`SELECT COUNT(*) AS n FROM notif_notifications WHERE ${where}`)
          .bind(...params)
          .first<{ n: number }>()
      )?.n ?? 0,
    );

  it("two racing POSTs with one Idempotency-Key store one notification and answer with the same one", async () => {
    const body = { title: "Invoice ready", body: "Invoice 42" };
    const [a, b] = await Promise.all([post(body, { "Idempotency-Key": "race-1" }), post(body, { "Idempotency-Key": "race-1" })]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    const ja = (await a.json()) as { notification: { id: string } };
    const jb = (await b.json()) as { notification: { id: string } };
    expect(ja.notification.id).toBe(jb.notification.id);
    expect(await count("idempotency_key = 'race-1'")).toBe(1);
  });

  it("ten racing POSTs with one key still store exactly one row", async () => {
    const body = { title: "Burst", body: "b" };
    const results = await Promise.all(Array.from({ length: 10 }, () => post(body, { "Idempotency-Key": "burst" })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(9);
    expect(await count()).toBe(1);
  });

  it("the same key with a different notification is refused with 409 and stores nothing more", async () => {
    expect((await post({ title: "First", body: "b" }, { "Idempotency-Key": "k-reuse" })).status).toBe(201);
    const res = await post({ title: "Second", body: "b" }, { "Idempotency-Key": "k-reuse" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await count()).toBe(1);
  });

  it("the same key with different metadata is refused with 409; the same metadata in another key order is a replay", async () => {
    const first = { title: "Report", body: "b", metadata: { reportId: 7, tags: { a: 1, b: 2 } } };
    expect((await post(first, { "Idempotency-Key": "k-meta" })).status).toBe(201);
    const reordered = await post({ ...first, metadata: { tags: { b: 2, a: 1 }, reportId: 7 } }, { "Idempotency-Key": "k-meta" });
    expect(reordered.status).toBe(200);
    expect(((await reordered.json()) as { replayed: boolean }).replayed).toBe(true);
    const other = await post({ ...first, metadata: { reportId: 8, tags: { a: 1, b: 2 } } }, { "Idempotency-Key": "k-meta" });
    expect(other.status).toBe(409);
    expect(((await other.json()) as { error: { code: string } }).error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    const none = await post({ title: "Report", body: "b" }, { "Idempotency-Key": "k-meta" });
    expect(none.status).toBe(409);
    expect(await count()).toBe(1);
  });

  it("POST /notifications to a user who is not a member of the caller's workspace is 404 and stores nothing", async () => {
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES ('ws_conf_other', 'usr_other_only', 'member')").run();
    const res = await post({ userId: "usr_other_only", title: "x", body: "b" });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NOT_A_MEMBER");
    expect(await count()).toBe(0);
  });

  it("a key belongs to its workspace: the same key in another workspace is a different notification", async () => {
    const body = { title: "Same", body: "b" };
    expect((await post(body, { "Idempotency-Key": "shared-key" })).status).toBe(201);
    expect((await post(body, { "Idempotency-Key": "shared-key", "x-workspace-id": "ws_conf_other" })).status).toBe(201);
    expect(await count("idempotency_key = 'shared-key'")).toBe(2);
  });

  it("without a key every POST is a new notification (unchanged behaviour)", async () => {
    await Promise.all([post({ title: "x", body: "b" }), post({ title: "x", body: "b" })]);
    expect(await count()).toBe(2);
  });

  it("an over-long Idempotency-Key is a 400 in the error contract", async () => {
    const res = await post({ title: "x", body: "b" }, { "Idempotency-Key": "k".repeat(201) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
    expect(await count()).toBe(0);
  });

  it("regression: a user in two workspaces cannot mark read or delete workspace A's notification from workspace B", async () => {
    await db
      .prepare("INSERT INTO notif_notifications (id, workspace_id, user_id, title, body) VALUES ('ntf_x_a', 'ws_x_a', ?, 'A', 'A')")
      .bind(CONFORMANCE_USER)
      .run();
    const fromB = { "x-workspace-id": "ws_x_b" };
    const read = await app.request("/notifications/ntf_x_a/read", { method: "PATCH", headers: fromB }, { DB: db });
    expect(read.status).toBe(404);
    const del = await app.request("/notifications/ntf_x_a", { method: "DELETE", headers: fromB }, { DB: db });
    expect(del.status).toBe(404);
    expect(await count("id = 'ntf_x_a' AND is_read = 0")).toBe(1);

    // From its own workspace the same user can.
    const fromA = { "x-workspace-id": "ws_x_a" };
    expect((await app.request("/notifications/ntf_x_a/read", { method: "PATCH", headers: fromA }, { DB: db })).status).toBe(200);
    expect((await app.request("/notifications/ntf_x_a", { method: "DELETE", headers: fromA }, { DB: db })).status).toBe(200);
    expect(await count()).toBe(0);
  });

  it("a platform-wide notification (no workspace) stays reachable from any workspace", async () => {
    await db
      .prepare("INSERT INTO notif_notifications (id, workspace_id, user_id, title, body) VALUES ('ntf_x_global', NULL, ?, 'G', 'G')")
      .bind(CONFORMANCE_USER)
      .run();
    const res = await app.request("/notifications/ntf_x_global/read", { method: "PATCH", headers: { "x-workspace-id": "ws_x_b" } }, { DB: db });
    expect(res.status).toBe(200);
    expect(await count("id = 'ntf_x_global' AND is_read = 1")).toBe(1);
  });
});
