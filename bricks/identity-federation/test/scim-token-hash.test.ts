// Issue #152: a connection's SCIM bearer token is stored only as `sha256:<hex>`, checked in constant time, and a legacy
// plain-text token is rewritten as its hash on its first successful use.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import migration1 from "../migrations/0001_identity_federation.sql?raw";
import migration2 from "../migrations/0002_auth_requests.sql?raw";
import workspaceMigration from "../../multi-workspace/migrations/0001_multi_workspace.sql?raw";
import { IdentityFederationService, createSsoRoutes, hashScimToken } from "../src/index.ts";
import type { SsoEnv } from "../src/middleware.ts";
import { stubWorkspaceContext } from "../../multi-workspace/test/support/stub-workspace-context.ts";

const db = env.DB as D1Like;
const WS = "ws_scim_hash";
const TOKEN = "scim-token-first-0123456789abcdef";
const TOKEN_2 = "scim-token-second-fedcba9876543210";
const HASH_SHAPE = /^sha256:[0-9a-f]{64}$/;
const SCIM_USER = { id: "ext_1", userName: "ada@hash.test", displayName: "Ada" };

async function resetDb(): Promise<void> {
  await db.prepare("DROP TABLE IF EXISTS sso_auth_requests").run();
  await db.prepare("DROP TABLE IF EXISTS sso_federated_identities").run();
  await db.prepare("DROP TABLE IF EXISTS sso_connections").run();
  await applyMigration(db, migration1);
  await applyMigration(db, migration2);
  await db.prepare("DROP TABLE IF EXISTS mw_invites").run();
  await db.prepare("DROP TABLE IF EXISTS mw_members").run();
  await db.prepare("DROP TABLE IF EXISTS mw_workspaces").run();
  await applyMigration(db, workspaceMigration);
  await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, 'Hash', 'o')").bind(WS).run();
}

beforeEach(async () => {
  expect.hasAssertions();
  await resetDb();
});

function create(service: IdentityFederationService, scimToken?: string) {
  return service.createConnection({
    workspaceId: WS,
    domain: "hash.test",
    providerType: "oidc",
    displayName: "Hash IdP",
    clientId: "client_hash",
    issuerUrl: "https://idp.hash.test",
    scimToken,
  });
}

async function storedToken(id: string): Promise<string | null> {
  const row = await db.prepare("SELECT scim_token FROM sso_connections WHERE id = ?").bind(id).first<{ scim_token: string | null }>();
  return row?.scim_token ?? null;
}

async function identityCount(): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM sso_federated_identities").first<{ n: number }>();
  return Number(row?.n ?? 0);
}

describe("SCIM tokens are stored as hashes (issue #152)", () => {
  it("hashScimToken is sha256: and lowercase hex of the trimmed token", async () => {
    const hash = await hashScimToken(TOKEN);
    expect(hash).toMatch(HASH_SHAPE);
    expect(await hashScimToken(`  ${TOKEN}\n`)).toBe(hash);
    expect(await hashScimToken(TOKEN_2)).not.toBe(hash);
  });

  it("create stores the hash, not the token", async () => {
    const service = new IdentityFederationService(db);
    const conn = await create(service, ` ${TOKEN} `);
    const stored = await storedToken(conn.id);
    expect(stored).toBe(await hashScimToken(TOKEN));
    expect(stored).not.toContain(TOKEN);
    expect(conn.scim_token).toBe(stored);
  });

  it("update stores the new token's hash and the old token stops working", async () => {
    const service = new IdentityFederationService(db);
    const first = await create(service, TOKEN);
    const second = await create(service, TOKEN_2);
    expect(second.id).toBe(first.id);
    const stored = await storedToken(first.id);
    expect(stored).toBe(await hashScimToken(TOKEN_2));
    expect(stored).not.toContain(TOKEN_2);
    expect(await service.scimSyncUser(first.id, TOKEN, SCIM_USER)).toEqual({ ok: false, error: "Invalid SCIM bearer token" });
    expect((await service.scimSyncUser(first.id, TOKEN_2, SCIM_USER)).ok).toBe(true);
  });

  it("no token (missing or blank) stores NULL and every sync is refused", async () => {
    const service = new IdentityFederationService(db);
    for (const scimToken of [undefined, "   "]) {
      const conn = await create(service, scimToken);
      expect(await storedToken(conn.id)).toBeNull();
      for (const presented of ["", "x", TOKEN, "null"]) {
        expect(await service.scimSyncUser(conn.id, presented, SCIM_USER)).toEqual({ ok: false, error: "Invalid SCIM bearer token" });
      }
    }
    expect(await identityCount()).toBe(0);
  });

  it("the right token syncs and links the identity", async () => {
    const service = new IdentityFederationService(db);
    const conn = await create(service, TOKEN);
    const result = await service.scimSyncUser(conn.id, TOKEN, SCIM_USER);
    expect(result.ok).toBe(true);
    expect(result.identity?.email).toBe("ada@hash.test");
    expect(await storedToken(conn.id)).toBe(await hashScimToken(TOKEN));
  });

  it("a wrong, empty, whitespace-only or missing token gets one error and leaves the row unchanged", async () => {
    const service = new IdentityFederationService(db);
    const conn = await create(service, TOKEN);
    const before = await storedToken(conn.id);
    const hash = await hashScimToken(TOKEN);
    for (const presented of ["x", "", "   ", undefined as unknown as string, hash, hash.slice("sha256:".length)]) {
      expect(await service.scimSyncUser(conn.id, presented, SCIM_USER)).toEqual({ ok: false, error: "Invalid SCIM bearer token" });
    }
    expect(await storedToken(conn.id)).toBe(before);
    expect(await identityCount()).toBe(0);
  });

  it("a legacy plain-text token still works once and is rewritten as its hash", async () => {
    const service = new IdentityFederationService(db);
    const conn = await create(service);
    await db.prepare("UPDATE sso_connections SET scim_token = ? WHERE id = ?").bind(TOKEN, conn.id).run();

    expect((await service.scimSyncUser(conn.id, TOKEN, SCIM_USER)).ok).toBe(true);
    const stored = await storedToken(conn.id);
    expect(stored).toBe(await hashScimToken(TOKEN));
    expect(stored).not.toContain(TOKEN);

    expect((await service.scimSyncUser(conn.id, TOKEN, SCIM_USER)).ok).toBe(true);
    expect(await storedToken(conn.id)).toBe(stored);
  });

  it("a legacy token that merely starts with sha256: is still treated as plain text", async () => {
    const service = new IdentityFederationService(db);
    const conn = await create(service);
    const legacy = "sha256:not-a-hash-but-an-old-token";
    await db.prepare("UPDATE sso_connections SET scim_token = ? WHERE id = ?").bind(legacy, conn.id).run();

    expect((await service.scimSyncUser(conn.id, legacy, SCIM_USER)).ok).toBe(true);
    expect(await storedToken(conn.id)).toBe(await hashScimToken(legacy));
  });

  it("a wrong token against a legacy row is refused and the row stays plain", async () => {
    const service = new IdentityFederationService(db);
    const conn = await create(service);
    await db.prepare("UPDATE sso_connections SET scim_token = ? WHERE id = ?").bind(TOKEN, conn.id).run();
    for (const presented of ["x", "", "   ", await hashScimToken(TOKEN)]) {
      expect(await service.scimSyncUser(conn.id, presented, SCIM_USER)).toEqual({ ok: false, error: "Invalid SCIM bearer token" });
    }
    expect(await storedToken(conn.id)).toBe(TOKEN);
    expect(await identityCount()).toBe(0);
  });

  // The brick has no list or get-by-id route: create, discovery and SCIM sync are the responses about a connection.
  it("routes show has_scim_token only: no token and no hash in create, discover or SCIM responses", async () => {
    const app = new Hono<SsoEnv>();
    app.use("/api/*", stubWorkspaceContext);
    app.route("/api", createSsoRoutes());
    const admin = { "Content-Type": "application/json", "x-workspace-id": WS, "x-test-user": "usr_admin", "x-test-role": "admin" };
    const hexes = [(await hashScimToken(TOKEN)).slice("sha256:".length), (await hashScimToken(TOKEN_2)).slice("sha256:".length)];
    const noSecret = (text: string) => {
      for (const secret of [TOKEN, TOKEN_2, ...hexes]) expect(text).not.toContain(secret);
      expect(text).not.toContain('"scim_token"');
    };

    // Create with TOKEN_2, then rotate to TOKEN through the same route.
    for (const token of [TOKEN_2, TOKEN]) {
      const body = JSON.stringify({
        domain: "hash.test",
        providerType: "oidc",
        displayName: "Hash IdP",
        clientId: "c",
        issuerUrl: "https://idp.hash.test",
        scimToken: token,
      });
      const created = await app.request("/api/sso/connections", { method: "POST", headers: admin, body }, { DB: db });
      expect(created.status).toBe(201);
      const text = await created.text();
      noSecret(text);
      expect(text).toContain('"has_scim_token":true');
    }
    const id = (await db.prepare("SELECT id FROM sso_connections").first<{ id: string }>())!.id;

    noSecret(await (await app.request("/api/sso/discover?email=a@hash.test", {}, { DB: db })).text());
    const scim = (authorization: string) =>
      app.request(
        "/api/sso/scim/v2/Users",
        { method: "POST", headers: { "Content-Type": "application/json", authorization, "x-connection-id": id }, body: JSON.stringify(SCIM_USER) },
        { DB: db },
      );
    const ok = await scim(`Bearer ${TOKEN}`);
    expect(ok.status).toBe(201);
    noSecret(await ok.text());
    const refused = await scim("Bearer wrong");
    expect(refused.status).toBe(400);
    noSecret(await refused.text());
  });
});
