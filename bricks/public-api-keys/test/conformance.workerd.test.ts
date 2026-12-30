import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { PX_RATE_LIMITS_DDL, applyMigration, type D1Like } from "@tangebricks/sdk";
import { runBrickConformance } from "@tangebricks/harness/conformance";
import { conformanceContext, CONFORMANCE_USER } from "../../multi-workspace/test/support/conformance-context.ts";
import m0001 from "../migrations/0001_public_api_keys.sql?raw";
import m0002 from "../migrations/0002_key_role_and_creator.sql?raw";
import m0003 from "../migrations/0003_key_idempotency.sql?raw";
import m0004 from "../migrations/0004_key_membership.sql?raw";
import mw0001 from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import { apiKeyIdentity, createApiKeyRoutes, type ApiKeyEnv } from "../src/index.ts";

// The management routes read the workspace and role from the verified context only. conformanceContext stands in for the
// identity and workspace middleware (the same user acts in every workspace, as owner). The management routes read no
// membership; the key's creator re-check at authentication reads multi-workspace's tables, which the key identity test
// below seeds explicitly.
const app = new Hono();
app.use("*", conformanceContext());
app.route("/", createApiKeyRoutes());

/** A 64-hex stand-in for a key hash in seeded rows (never a real key's hash). */
const fakeHash = (c: string) => c.repeat(64);

runBrickConformance({
  brickDir: "bricks/public-api-keys",
  app,
  seed: async (db, { workspaceA, workspaceB }) => {
    const insert =
      "INSERT OR IGNORE INTO key_api_keys (id, workspace_id, key_prefix, key_hash, name, scopes_json, role, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
    await db.prepare(insert).bind("key_conf_a", workspaceA, "sk_live_aaaaaaaa", fakeHash("a"), "Confidential Item A", '["*"]', "admin", CONFORMANCE_USER).run();
    // Two keys in B against one in A, so B's own list can be told from a leak of A's.
    await db.prepare(insert).bind("key_conf_b1", workspaceB, "sk_live_bbbbbbbb", fakeHash("b"), "Key B1", '["read"]', "member", CONFORMANCE_USER).run();
    await db.prepare(insert).bind("key_conf_b2", workspaceB, "sk_live_cccccccc", fakeHash("c"), "Key B2", '["read"]', "member", CONFORMANCE_USER).run();
  },
  testRequests: [
    { method: "GET", path: "/api-keys?workspaceId=ws_conf_alpha" },
    { method: "DELETE", path: "/api-keys/key_conf_a" },
  ],
  writeRequests: [{ method: "POST", path: "/api-keys", body: { name: "CI deploy key", scopes: ["read"], role: "member" } }],
  errorRequests: [
    // No workspace context.
    { method: "GET", path: "/api-keys" },
    { method: "POST", path: "/api-keys", body: { name: "x" } },
    { method: "DELETE", path: "/api-keys/key_missing" },
    // A plain member, then an owner with bad requests.
    { method: "GET", path: "/api-keys", headers: { "x-workspace-id": "ws_conf_err", "x-test-role": "member" } },
    { method: "POST", path: "/api-keys", headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" }, body: "{not json" },
    { method: "POST", path: "/api-keys", headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" }, body: { name: "" } },
    { method: "POST", path: "/api-keys", headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" }, body: { name: "x", role: "owner" } },
    {
      method: "POST",
      path: "/api-keys",
      headers: { "x-workspace-id": "ws_conf_err", "Content-Type": "application/json" },
      body: { name: "x", scopes: ["records:write"] },
    },
    {
      method: "POST",
      path: "/api-keys",
      headers: { "x-workspace-id": "ws_conf_err", "x-test-role": "admin", "Content-Type": "application/json" },
      body: { name: "x", expiresDays: 99999 },
    },
    { method: "DELETE", path: "/api-keys/key_missing", headers: { "x-workspace-id": "ws_conf_err" } },
  ],
});

// Concurrency, key replay and the key identity across workspaces (story 3.2).
describe("public-api-keys: racing creates and keys across workspaces", () => {
  const db = env.DB as D1Like;

  beforeEach(async () => {
    for (const table of ["key_api_keys", "mw_members", "mw_workspaces", "mw_invites", "px_rate_limits"])
      await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
    for (const m of [m0001, m0002, m0003, m0004, PX_RATE_LIMITS_DDL]) await applyMigration(db, m);
  });

  const create = (body: unknown, headers: Record<string, string> = {}) =>
    app.request(
      "/api-keys",
      { method: "POST", headers: { "Content-Type": "application/json", "x-workspace-id": "ws_conf_race", ...headers }, body: JSON.stringify(body) },
      { DB: db },
    );
  const count = async (where = "1 = 1") => Number((await db.prepare(`SELECT COUNT(*) AS n FROM key_api_keys WHERE ${where}`).first<{ n: number }>())?.n ?? 0);

  it("two racing creates with one Idempotency-Key make one key; only the first answer carries the secret", async () => {
    const body = { name: "Worker", scopes: ["*"], role: "admin" };
    const [a, b] = await Promise.all([create(body, { "Idempotency-Key": "mint-1" }), create(body, { "Idempotency-Key": "mint-1" })]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    const [ja, jb] = (await Promise.all([a.json(), b.json()])) as Array<{ rawKey: string | null; key: { id: string }; replayed?: boolean }>;
    expect(ja!.key.id).toBe(jb!.key.id);
    const secrets = [ja!.rawKey, jb!.rawKey].filter((k) => k !== null);
    expect(secrets).toHaveLength(1);
    expect(secrets[0]).toMatch(/^sk_live_[a-f0-9]{48}$/);
    expect(await count()).toBe(1);
  });

  it("ten racing creates with one key make exactly one key", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => create({ name: "Burst" }, { "Idempotency-Key": "burst" })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(9);
    expect(await count()).toBe(1);
  });

  it("the same Idempotency-Key with a different key request is 409 IDEMPOTENCY_KEY_REUSED and makes nothing", async () => {
    expect((await create({ name: "First" }, { "Idempotency-Key": "k-reuse" })).status).toBe(201);
    for (const body of [{ name: "Second" }, { name: "First", scopes: ["read"] }, { name: "First", role: "admin" }, { name: "First", expiresDays: 30 }]) {
      const res = await create(body, { "Idempotency-Key": "k-reuse" });
      expect(res.status, JSON.stringify(body)).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    }
    expect(await count()).toBe(1);
  });

  it("a retry after the key was revoked is 409 IDEMPOTENCY_KEY_USED_BY_REVOKED_KEY and creates nothing; a new header value works", async () => {
    const body = { name: "Rotated" };
    const first = (await (await create(body, { "Idempotency-Key": "k-revoked" })).json()) as { key: { id: string } };
    const revoke = await app.request(`/api-keys/${first.key.id}`, { method: "DELETE", headers: { "x-workspace-id": "ws_conf_race" } }, { DB: db });
    expect(revoke.status).toBe(200);
    const retry = await create(body, { "Idempotency-Key": "k-revoked" });
    expect(retry.status).toBe(409);
    expect(((await retry.json()) as { error: { code: string } }).error.code).toBe("IDEMPOTENCY_KEY_USED_BY_REVOKED_KEY");
    expect(await count()).toBe(1);
    const fresh = await create(body, { "Idempotency-Key": "k-revoked-2" });
    expect(fresh.status).toBe(201);
    expect(((await fresh.json()) as { rawKey: string }).rawKey).toMatch(/^sk_live_/);
    expect(await count("revoked = 0")).toBe(1);
  });

  it("an Idempotency-Key belongs to its workspace", async () => {
    expect((await create({ name: "Same" }, { "Idempotency-Key": "shared" })).status).toBe(201);
    expect((await create({ name: "Same" }, { "Idempotency-Key": "shared", "x-workspace-id": "ws_conf_other" })).status).toBe(201);
    expect(await count("idempotency_key = 'shared'")).toBe(2);
  });

  it("without the header every create is a new key (unchanged), and an over-long header is a 400", async () => {
    await Promise.all([create({ name: "x" }), create({ name: "x" })]);
    expect(await count()).toBe(2);
    const res = await create({ name: "x" }, { "Idempotency-Key": "k".repeat(201) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("VALIDATION_ERROR");
    expect(await count()).toBe(2);
  });

  it("racing revokes of one key leave one revoked row and never touch another workspace's key", async () => {
    const created = (await (await create({ name: "to revoke" })).json()) as { key: { id: string } };
    const other = (await (await create({ name: "other ws" }, { "x-workspace-id": "ws_conf_other" })).json()) as { key: { id: string } };
    const revoke = (id: string, ws = "ws_conf_race") => app.request(`/api-keys/${id}`, { method: "DELETE", headers: { "x-workspace-id": ws } }, { DB: db });
    const results = await Promise.all([revoke(created.key.id), revoke(created.key.id)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await count("revoked = 1")).toBe(1);
    // The same user, acting in ws_conf_race, cannot revoke ws_conf_other's key by id.
    expect((await revoke(other.key.id)).status).toBe(404);
    expect(await count(`id = '${other.key.id}' AND revoked = 0`)).toBe(1);
  });

  it("a key authenticates only into its own workspace, whatever workspace the request names", async () => {
    const keyApp = new Hono<ApiKeyEnv>();
    keyApp.use("*", apiKeyIdentity);
    keyApp.get("/whoami", (c) => c.json({ ctx: c.get("ctx") }));
    const created = (await (await create({ name: "probe" })).json()) as { rawKey: string };
    // The creator re-check reads the creator's membership and the workspace row (its suspension state).
    await applyMigration(db, mw0001);
    await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws_conf_race', 'Race', ?)").bind(CONFORMANCE_USER).run();
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES ('ws_conf_race', ?, 'owner')").bind(CONFORMANCE_USER).run();
    const res = await keyApp.request(
      "/whoami?workspaceId=ws_conf_other",
      { headers: { "X-API-Key": created.rawKey, "x-workspace-id": "ws_conf_other" } },
      { DB: db },
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ctx: { workspaceId: string } }).ctx.workspaceId).toBe("ws_conf_race");
    const bad = await keyApp.request("/whoami", { headers: { "X-API-Key": `sk_live_${"0".repeat(48)}` } }, { DB: db });
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({ error: { code: "INVALID_API_KEY", message: "Invalid, expired, or revoked API key" } });
  });
});
