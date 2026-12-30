// Story 2.14: connected projects. Every row of the plan's API matrix, against made-up apps (`*.example`) only: the status
// endpoint and Cloudflare's Analytics Engine SQL API are stubs passed through the app's seams, and host resolution is an
// offline table, so no test reaches a real app or Cloudflare. The last block scans every answer, audit row and log line
// for the status key and the Cloudflare token.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import cp5DeployTokensSql from "../migrations/0003_cp5_deploy_tokens.sql?raw";
import connectedProjectsSql from "../migrations/0007_connected_projects.sql?raw";
import { createStudioApiApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { buildFlipDateSql, buildRouteGroupTrafficSql, buildTimeline, floorToHourIso, summarizeTrafficRows } from "../src/connected-projects.ts";
import { queryAnalyticsEngineSql, sharedRequestBudget } from "../../../packages/deploy/src/provisioner/cloudflare.ts";
import { joinOrgDirectly } from "./org-member.ts";
import { markDeployTokenVerificationStatus } from "../src/security/token-vault.ts";

const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;

const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_TOKEN_KEK: "studio-cp5-test-master-kek-v1-256bit-key-material-0001",
  PX_TOKEN_KEK_VERSION: "1",
  GITHUB_CLIENT_ID: "studio-gh-test-client-id",
  GITHUB_CLIENT_SECRET: "studio-gh-test-client-secret",
};

const STATUS_KEY = "status-key-canary-7f3a9c21e5b84d06";
/** Story 3.10: the key a rotation replaces STATUS_KEY with. */
const ROTATED_STATUS_KEY = "rotated-status-key-canary-41d7e0b9a2c3";
const ROTATED_CF_TOKEN = "cf-token-canary-rotated-5e6f7a8b9c0d1e2f";
const ROTATED_ACCOUNT_ID = "abcdef0123456789abcdef0123456789";
const CF_TOKEN = "cf-token-canary-0a1b2c3d4e5f6a7b8c9d";
const OTHER_CF_TOKEN = "cf-token-canary-other-org-99887766";
const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

// ---------------------------------------------------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------------------------------------------------

const PUBLIC_IP = "93.184.216.34";
/** Offline resolver: made-up public hosts resolve to a public address; `internal.example` to a private one. */
async function resolveHost(host: string): Promise<string[]> {
  if (host === "internal.example") return ["10.1.2.3"];
  if (host.endsWith(".example")) return [PUBLIC_IP];
  return [];
}

const statusBody = {
  version: 1,
  project: "shop",
  generatedAt: "2026-11-28T10:00:00.000Z",
  bricks: [
    { id: "core-auth", version: "1.0.0", internalPath: "/srv/secret" },
    { id: "credit-wallet", version: "1.2.0" },
  ],
  switch: { variable: "ROUTE_SWITCH", groups: { auth: "brick", wallet: "shadow" }, raw: "auth:brick,wallet:shadow" },
  shadow: [{ group: "wallet", exact: true, compared: 40, differing: 0, checkedAt: "2026-11-28T09:55:00.000Z", tenantId: "t_1" }],
  tenants: ["t_1", "t_2"],
};

const statusCalls: Array<{ url: string; authorization: string | null }> = [];
/** The key the made-up app accepts; a rotation test changes it, as an app owner rotating TANGEBRICKS_STATUS_KEY would. */
let acceptedStatusKey = STATUS_KEY;
async function statusFetch(request: Request): Promise<Response> {
  statusCalls.push({ url: request.url, authorization: request.headers.get("authorization") });
  const url = new URL(request.url);
  if (request.headers.get("authorization") !== `Bearer ${acceptedStatusKey}`) return new Response("not found", { status: 404 });
  switch (url.hostname) {
    case "shop.example":
      return Response.json(statusBody);
    case "missing.example":
      return new Response("not found", { status: 404 });
    case "redirect.example":
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    case "downgrade.example":
      // A public host, but over plain http: anyone on the path could answer.
      return new Response(null, { status: 302, headers: { location: "http://shop.example/_tangebricks/status" } });
    case "oddbricks.example":
      return Response.json({
        ...statusBody,
        bricks: [
          { id: "core-auth", version: "latest" },
          { id: "credit-wallet", version: "1.2.0" },
        ],
      });
    case "huge.example":
      return new Response(JSON.stringify({ ...statusBody, padding: "x".repeat(70_000) }), { headers: { "content-type": "application/json" } });
    case "garbage.example":
      return Response.json({ version: 2, hello: "world" });
    case "slow.example":
      return new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    default:
      throw new Error(`unexpected host ${url.hostname}`);
  }
}

let aeMode: "ok" | "forbidden" | "down" | "huge" | "flipDown" = "ok";
/** Rows of the traffic query (the viewer's window). */
let aeRows: Record<string, unknown>[] = [];
/** Rows of the flip-date query (the 90-day retention). */
let flipRows: Record<string, unknown>[] = [];
const isFlipSql = (sql: string) => sql.includes("INTERVAL '90' DAY");
const aeCalls: Array<{ url: string; authorization: string | null; sql: string }> = [];
async function cloudflareFetch(request: Request): Promise<Response> {
  const sql = await request.text();
  aeCalls.push({ url: request.url, authorization: request.headers.get("authorization"), sql });
  if (!/\/accounts\/[0-9a-f]{32}\/analytics_engine\/sql$/.test(new URL(request.url).pathname)) throw new Error(`unexpected Cloudflare call ${request.url}`);
  if (aeMode === "forbidden") return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 });
  if (aeMode === "down") throw new Error("connect ECONNREFUSED");
  if (aeMode === "huge") return Response.json({ meta: [], data: [{ grp: "auth", pad: "x".repeat(1_100_000) }], rows: 1 });
  if (isFlipSql(sql)) {
    if (aeMode === "flipDown") throw new Error("connect ECONNREFUSED");
    return Response.json({ meta: [], data: flipRows, rows: flipRows.length });
  }
  return Response.json({ meta: [], data: aeRows, rows: aeRows.length });
}

const app = createStudioApiApp({
  deploy: { fetch: cloudflareFetch },
  connectedProjects: { fetch: statusFetch, resolveHost, timeoutMs: 300 },
});

// ---------------------------------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------------------------------

const answers: string[] = [];
async function call(
  path: string,
  options: { method?: string; token?: string; body?: unknown; env?: StudioApiEnv } = {},
): Promise<{ status: number; json: any; text: string }> {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let body: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(options.body);
  }
  const res = await app.fetch(
    new Request(`https://example.test${path}`, { method: options.method ?? (body !== undefined ? "POST" : "GET"), headers, body }),
    options.env ?? TEST_ENV,
  );
  const text = await res.text();
  answers.push(text);
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, json, text };
}

async function signup(email: string): Promise<{ token: string; userId: string }> {
  const res = await call("/api/auth/signup", { body: { email, password: "Password123!x", displayName: email.split("@")[0] } });
  return { token: res.json.token, userId: res.json.user.id };
}

let owner: { token: string; userId: string };
let viewer: { token: string; userId: string };
let other: { token: string; userId: string };
let orgId = "";
let otherOrgId = "";
let tokenRef = "";
let otherTokenRef = "";
const logged: string[] = [];

beforeEach(async () => {
  await applyMigration(studioDb, studioAuthOrgsSql);
  await applyMigration(studioDb, studioSecretVaultSql);
  await applyMigration(studioDb, cp5DeployTokensSql);
  await applyMigration(studioDb, connectedProjectsSql);
  await studioDb.batch([
    studioDb.prepare("DELETE FROM connected_project_groups"),
    studioDb.prepare("DELETE FROM connected_projects"),
    studioDb.prepare("DELETE FROM deploy_token_audit_log"),
    studioDb.prepare("DELETE FROM deploy_tokens"),
    studioDb.prepare("DELETE FROM studio_audit_log"),
    studioDb.prepare("DELETE FROM studio_org_members"),
    studioDb.prepare("DELETE FROM studio_orgs"),
    studioDb.prepare('DELETE FROM "session"'),
    studioDb.prepare('DELETE FROM "account"'),
    studioDb.prepare('DELETE FROM "user"'),
  ]);
  statusCalls.length = 0;
  aeCalls.length = 0;
  answers.length = 0;
  logged.length = 0;
  aeMode = "ok";
  acceptedStatusKey = STATUS_KEY;
  aeRows = [
    { grp: "auth", handler: "brick", status: "2xx", requests: "900" },
    { grp: "auth", handler: "brick", status: "5xx", requests: 9 },
    { grp: "auth", handler: "app", status: "2xx", requests: 90 },
    { grp: "auth", handler: "app", status: "error", requests: 10 },
    { grp: "wallet", handler: "shadow", status: "2xx", requests: 400 },
    { grp: "Bad Group", handler: "brick", status: "2xx", requests: 5 },
    { grp: "wallet", handler: "other", status: "2xx", requests: 5 },
  ];
  flipRows = [
    { grp: "auth", handler: "brick", first_seen: "2026-11-20 09:15:00" },
    { grp: "wallet", handler: "shadow", first_seen: "2026-11-26 13:40:00" },
    { grp: "Bad Group", handler: "brick", first_seen: "2026-11-26 13:40:00" },
    { grp: "wallet", handler: "app", first_seen: "2026-11-01 00:00:00" },
  ];
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    });
  }

  owner = await signup("owner-cp@example.com");
  viewer = await signup("viewer-cp@example.com");
  other = await signup("other-cp@example.com");
  orgId = (await call("/api/orgs", { token: owner.token, body: { name: "Shop Org", slug: "shop-org" } })).json.id;
  otherOrgId = (await call("/api/orgs", { token: other.token, body: { name: "Other Org", slug: "other-org" } })).json.id;
  await joinOrgDirectly(studioDb, orgId, viewer.userId, "viewer");
  const created = await call(`/api/orgs/${orgId}/cloudflare-tokens`, { token: owner.token, body: { accountId: ACCOUNT_ID, token: CF_TOKEN } });
  expect(created.status).toBe(201);
  tokenRef = created.json.tokenRef;
  const otherCreated = await call(`/api/orgs/${otherOrgId}/cloudflare-tokens`, {
    token: other.token,
    body: { accountId: "fedcba9876543210fedcba9876543210", token: OTHER_CF_TOKEN },
  });
  otherTokenRef = otherCreated.json.tokenRef;
});

afterEach(() => {
  vi.restoreAllMocks();
});

function validBody(overrides: Record<string, unknown> = {}) {
  return { name: "Shop", baseUrl: "https://shop.example/", statusKey: STATUS_KEY, tokenRef, dataset: "shop_route_handlers", ...overrides };
}

async function connect(overrides: Record<string, unknown> = {}) {
  return call(`/api/orgs/${orgId}/connected-projects`, { token: owner.token, body: validBody(overrides) });
}

async function overview(id: string, window?: string) {
  return call(`/api/orgs/${orgId}/connected-projects/${id}/overview${window ? `?window=${window}` : ""}`, { token: owner.token });
}

async function auditRows(): Promise<Array<{ action: string; status: string; details_json: string | null }>> {
  return (
    (
      await studioDb.prepare("SELECT action, status, details_json FROM studio_audit_log WHERE action LIKE 'connected_project.%' ORDER BY created_at").all<{
        action: string;
        status: string;
        details_json: string | null;
      }>()
    ).results ?? []
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------------------------------------------------

describe("create", () => {
  test("a public https app, a key, a same-org vault token and a valid dataset: 201 without the key, and an audit row", async () => {
    const res = await connect();
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ name: "Shop", baseUrl: "https://shop.example", tokenRef, dataset: "shop_route_handlers" });
    expect(res.json.id).toMatch(/^cpj_/);
    expect(res.json.statusKeyHint).toBe(`••••${STATUS_KEY.slice(-4)}`);
    expect(res.text).not.toContain(STATUS_KEY);
    expect(Object.keys(res.json)).not.toContain("statusKey");

    const stored = await studioDb.prepare("SELECT * FROM connected_projects WHERE id = ?").bind(res.json.id).first();
    expect(JSON.stringify(stored)).not.toContain(STATUS_KEY);

    const audits = await auditRows();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: "connected_project.create", status: "succeeded" });

    const list = await call(`/api/orgs/${orgId}/connected-projects`, { token: owner.token });
    expect(list.status).toBe(200);
    expect(list.json.projects.map((p: { id: string }) => p.id)).toEqual([res.json.id]);
    const one = await call(`/api/orgs/${orgId}/connected-projects/${res.json.id}`, { token: owner.token });
    expect(one.status).toBe(200);
    expect(one.json.id).toBe(res.json.id);
  });

  test("story 11.11: a pending token is refused on create and on rotate (409 TOKEN_NOT_ACTIVE), and nothing is stored", async () => {
    const id = (await connect()).json.id;
    await studioDb.prepare("UPDATE deploy_tokens SET pending_at = ? WHERE token_ref = ?").bind(new Date().toISOString(), tokenRef).run();
    const created = await connect();
    expect(created.status).toBe(409);
    expect(created.json.error.code).toBe("TOKEN_NOT_ACTIVE");
    const rotated = await call(`/api/orgs/${orgId}/connected-projects/${id}`, { method: "PATCH", token: owner.token, body: { tokenRef } });
    expect(rotated.status).toBe(409);
    expect(rotated.json.error.code).toBe("TOKEN_NOT_ACTIVE");
    const count = await studioDb.prepare("SELECT COUNT(*) AS n FROM connected_projects WHERE org_id = ?").bind(orgId).first<{ n: number }>();
    expect(Number(count!.n)).toBe(1);
  });

  test.each([
    ["https://10.0.0.5", "URL_NOT_PUBLIC"],
    ["http://shop.example", "URL_NOT_HTTPS"],
    ["https://user:pw@shop.example", "URL_NOT_PUBLIC"],
    ["https://localhost", "URL_NOT_PUBLIC"],
    ["https://169.254.169.254", "URL_NOT_PUBLIC"],
    ["https://internal.example", "URL_NOT_PUBLIC"],
    ["https://unresolvable.invalid", "URL_NOT_PUBLIC"],
    ["not a url", "INVALID_URL"],
  ])("base URL %s is refused with %s", async (baseUrl, code) => {
    const res = await connect({ baseUrl });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe(code);
    expect(statusCalls).toHaveLength(0);
  });

  test.each(["x; DROP TABLE connected_projects", "Shop_Handlers", `a${"b".repeat(64)}`, "1abc", ""])("dataset %j is refused", async (dataset) => {
    const res = await connect({ dataset });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("INVALID_DATASET");
  });

  test.each([
    ["an empty key", ""],
    ["a key over 512 bytes", "k".repeat(513)],
    ["a key with an inner space", "status key with spaces 1234"],
    ["a key with a leading space", " status-key-leading-space"],
    ["a non-ASCII key", "statusschlüssel-ключ-0001"],
    ["a key with a control character", "status-key\twith-tab-0001"],
  ])("%s is refused and never echoed", async (_label, statusKey) => {
    const res = await connect({ statusKey });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("INVALID_STATUS_KEY");
    if (statusKey) expect(res.text).not.toContain(statusKey);
  });

  test("a token from another org is not found, and nothing about it leaks", async () => {
    const res = await connect({ tokenRef: otherTokenRef });
    expect([403, 404]).toContain(res.status);
    expect(res.text).not.toContain("fedcba9876543210fedcba9876543210");
    expect(await studioDb.prepare("SELECT COUNT(*) AS n FROM connected_projects").first<{ n: number }>()).toEqual({ n: 0 });
  });

  test("a member without token custody (viewer) is refused: create, delete and overview; a non-member is refused all", async () => {
    const created = await connect();
    const id = created.json.id;
    const viewerCreate = await call(`/api/orgs/${orgId}/connected-projects`, { token: viewer.token, body: validBody() });
    expect(viewerCreate.status).toBe(403);
    expect((await call(`/api/orgs/${orgId}/connected-projects/${id}`, { method: "DELETE", token: viewer.token })).status).toBe(403);
    expect((await call(`/api/orgs/${orgId}/connected-projects/${id}/overview`, { token: viewer.token })).status).toBe(403);
    // A viewer may list (read level).
    expect((await call(`/api/orgs/${orgId}/connected-projects`, { token: viewer.token })).status).toBe(200);

    for (const [method, path] of [
      ["GET", `/api/orgs/${orgId}/connected-projects`],
      ["GET", `/api/orgs/${orgId}/connected-projects/${id}`],
      ["GET", `/api/orgs/${orgId}/connected-projects/${id}/overview`],
      ["DELETE", `/api/orgs/${orgId}/connected-projects/${id}`],
    ] as const) {
      expect((await call(path, { method, token: other.token })).status).toBe(403);
      expect((await call(path, { method })).status).toBe(401);
    }
    const audits = await auditRows();
    expect(audits.filter((a) => a.status === "forbidden").length).toBeGreaterThanOrEqual(3);
  });

  test("delete removes the project and its saved flip dates, audited", async () => {
    const id = (await connect()).json.id;
    await overview(id);
    const res = await call(`/api/orgs/${orgId}/connected-projects/${id}`, { method: "DELETE", token: owner.token });
    expect(res.status).toBe(200);
    expect(await studioDb.prepare("SELECT COUNT(*) AS n FROM connected_project_groups WHERE project_id = ?").bind(id).first<{ n: number }>()).toEqual({ n: 0 });
    expect((await call(`/api/orgs/${orgId}/connected-projects/${id}`, { token: owner.token })).status).toBe(404);
    expect((await auditRows()).some((a) => a.action === "connected_project.delete" && a.status === "succeeded")).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------------------------------------------------

describe("overview", () => {
  test("status and traffic: validated status, per-handler totals and errors, and the timeline", async () => {
    const id = (await connect()).json.id;
    const res = await overview(id);
    expect(res.status).toBe(200);
    expect(res.json.window).toBe("7d");

    // The status is the documented shape only: fields outside it are dropped at every level.
    expect(res.json.status).toEqual({
      version: 1,
      project: "shop",
      generatedAt: "2026-11-28T10:00:00.000Z",
      bricks: [
        { id: "core-auth", version: "1.0.0" },
        { id: "credit-wallet", version: "1.2.0" },
      ],
      switch: { variable: "ROUTE_SWITCH", groups: { auth: "brick", wallet: "shadow" } },
      shadow: [{ group: "wallet", exact: true, compared: 40, differing: 0, checkedAt: "2026-11-28T09:55:00.000Z" }],
    });
    expect(res.text).not.toContain("tenants");
    expect(res.text).not.toContain("internalPath");

    expect(res.json.traffic).toEqual({
      window: "7d",
      groups: [
        { group: "auth", handlers: { app: { total: 100, errors: 10 }, brick: { total: 909, errors: 9 }, shadow: { total: 0, errors: 0 } } },
        { group: "wallet", handlers: { app: { total: 0, errors: 0 }, brick: { total: 0, errors: 0 }, shadow: { total: 400, errors: 0 } } },
      ],
    });
    expect(res.json.timeline).toEqual([
      { group: "auth", state: "brick", since: "2026-11-20T09:00:00.000Z" },
      {
        group: "wallet",
        state: "shadow",
        since: "2026-11-26T13:00:00.000Z",
        shadow: { group: "wallet", exact: true, compared: 40, differing: 0, checkedAt: "2026-11-28T09:55:00.000Z" },
      },
    ]);

    // The status request carried the key, to the status path, once; the SQL went to the vault token's account.
    expect(statusCalls).toEqual([{ url: "https://shop.example/_tangebricks/status", authorization: `Bearer ${STATUS_KEY}` }]);
    expect(aeCalls).toHaveLength(2);
    expect(aeCalls[0]!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/analytics_engine/sql`);
    expect(aeCalls[0]!.authorization).toBe(`Bearer ${CF_TOKEN}`);
    expect(aeCalls[0]!.sql).toContain("FROM shop_route_handlers");
    expect(aeCalls[0]!.sql).toContain("SUM(_sample_interval)");
    expect(aeCalls[0]!.sql).toContain("GROUP BY grp, handler, status");
    expect(aeCalls[0]!.sql).toContain("INTERVAL '7' DAY");
    expect(aeCalls[0]!.sql).toMatch(/ LIMIT 200$/);
    // The flip dates come from a second statement over the whole 90-day retention.
    expect(aeCalls[1]!.sql).toBe(
      "SELECT blob1 AS grp, blob2 AS handler, MIN(timestamp) AS first_seen FROM shop_route_handlers " +
        "WHERE timestamp > NOW() - INTERVAL '90' DAY AND blob2 IN ('brick', 'shadow') GROUP BY grp, handler LIMIT 100",
    );
    expect(aeCalls[1]!.authorization).toBe(`Bearer ${CF_TOKEN}`);

    // The vault wrote its own audit row for the token read, under this connected project.
    const tokenAudit = await studioDb
      .prepare("SELECT deploy_id, action FROM deploy_token_audit_log WHERE token_ref = ? AND action = 'analytics.read'")
      .bind(tokenRef)
      .all<{ deploy_id: string; action: string }>();
    expect(tokenAudit.results).toEqual([{ deploy_id: `connected-project:${id}`, action: "analytics.read" }]);
    expect((await auditRows()).some((a) => a.action === "connected_project.overview" && a.status === "succeeded")).toBe(true);
  });

  test.each([
    ["24h", "INTERVAL '1' DAY"],
    ["30d", "INTERVAL '30' DAY"],
  ])("window %s is a fixed interval", async (window, interval) => {
    const id = (await connect()).json.id;
    const res = await overview(id, window);
    expect(res.status).toBe(200);
    expect(res.json.traffic.window).toBe(window);
    expect(aeCalls[0]!.sql).toContain(interval);
  });

  test("an unknown window is 400, audited, and nothing is fetched", async () => {
    const id = (await connect()).json.id;
    const res = await overview(id, "1y");
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("INVALID_WINDOW");
    expect(statusCalls).toHaveLength(0);
    expect(aeCalls).toHaveLength(0);
    const audit = (await auditRows()).find((a) => a.action === "connected_project.overview");
    expect(audit).toMatchObject({ status: "invalid_window" });
    expect(JSON.parse(audit!.details_json!)).toEqual({ connectedProjectId: id });
  });

  test.each([
    ["missing.example", "STATUS_UNAVAILABLE"],
    ["slow.example", "STATUS_UNAVAILABLE"],
    ["redirect.example", "STATUS_REFUSED"],
    ["downgrade.example", "STATUS_REFUSED"],
    ["huge.example", "STATUS_TOO_LARGE"],
    ["garbage.example", "STATUS_INVALID"],
  ])("status at %s: status.error %s, traffic still present", async (host, code) => {
    const id = (await connect({ baseUrl: `https://${host}` })).json.id;
    const res = await overview(id);
    expect(res.status).toBe(200);
    expect(res.json.status).toEqual({ error: code });
    expect(res.json.traffic.groups).toHaveLength(2);
    // Without a status, the switch state is unknown, but the saved flip dates still show in the rows.
    expect(res.json.timeline.map((t: { group: string; state: string }) => [t.group, t.state])).toEqual([
      ["auth", "unknown"],
      ["wallet", "unknown"],
    ]);
  });

  test("a redirect to the metadata address is never followed", async () => {
    const id = (await connect({ baseUrl: "https://redirect.example" })).json.id;
    await overview(id);
    expect(statusCalls.map((c) => new URL(c.url).hostname)).toEqual(["redirect.example"]);
  });

  test("an https to http redirect is refused, even to a public host, and the http hop is never sent", async () => {
    const id = (await connect({ baseUrl: "https://downgrade.example" })).json.id;
    const res = await overview(id);
    expect(res.json.status).toEqual({ error: "STATUS_REFUSED" });
    expect(statusCalls.map((c) => c.url)).toEqual(["https://downgrade.example/_tangebricks/status"]);
  });

  test("a brick entry with a non-semver version is dropped; the rest of the status stays", async () => {
    const id = (await connect({ baseUrl: "https://oddbricks.example" })).json.id;
    const res = await overview(id);
    expect(res.json.status.bricks).toEqual([{ id: "credit-wallet", version: "1.2.0" }]);
    expect(res.json.status.switch.groups).toEqual({ auth: "brick", wallet: "shadow" });
  });

  test("Analytics Engine forbidden: traffic.error ANALYTICS_FORBIDDEN, status still present", async () => {
    const id = (await connect()).json.id;
    aeMode = "forbidden";
    const res = await overview(id);
    expect(res.status).toBe(200);
    expect(res.json.traffic).toEqual({ error: "ANALYTICS_FORBIDDEN" });
    expect(res.json.status.switch.groups).toEqual({ auth: "brick", wallet: "shadow" });
  });

  test("an Analytics Engine answer over 1 MB: traffic.error ANALYTICS_TOO_LARGE, status still present", async () => {
    const id = (await connect()).json.id;
    aeMode = "huge";
    const res = await overview(id);
    expect(res.status).toBe(200);
    expect(res.json.traffic).toEqual({ error: "ANALYTICS_TOO_LARGE" });
    expect(res.json.status.switch.groups).toEqual({ auth: "brick", wallet: "shadow" });
  });

  test("the flip-date query failing leaves the traffic shown, with the saved dates", async () => {
    const id = (await connect()).json.id;
    await overview(id);
    aeMode = "flipDown";
    const res = await overview(id);
    expect(res.status).toBe(200);
    expect(res.json.traffic.groups).toHaveLength(2);
    expect(res.json.timeline[0]).toMatchObject({ group: "auth", since: "2026-11-20T09:00:00.000Z" });
  });

  test("saving flip dates failing never fails the overview", async () => {
    const id = (await connect()).json.id;
    // Every write to the flip-date table fails (the schema bootstrap would recreate a dropped table).
    await studioDb.prepare("CREATE TRIGGER cp_test_fail_flip BEFORE INSERT ON connected_project_groups BEGIN SELECT RAISE(ABORT, 'write refused'); END").run();
    try {
      const res = await overview(id);
      expect(res.status).toBe(200);
      expect(res.json.traffic.groups).toHaveLength(2);
      expect(res.json.timeline[0]).toMatchObject({ group: "auth", state: "brick", since: null });
    } finally {
      await studioDb.prepare("DROP TRIGGER IF EXISTS cp_test_fail_flip").run();
    }
  });

  test("at most 100 groups' flip dates are written per overview", async () => {
    const id = (await connect()).json.id;
    flipRows = Array.from({ length: 150 }, (_, i) => ({ grp: `g${String(i).padStart(3, "0")}`, handler: "brick", first_seen: "2026-11-20 09:00:00" }));
    await overview(id);
    expect(await studioDb.prepare("SELECT COUNT(*) AS n FROM connected_project_groups WHERE project_id = ?").bind(id).first<{ n: number }>()).toEqual({
      n: 100,
    });
  });

  test("analytics reads never draw on the account's deploy request budget", async () => {
    const budget = sharedRequestBudget(ACCOUNT_ID);
    const before = budget.available();
    await queryAnalyticsEngineSql({ accountId: ACCOUNT_ID, token: CF_TOKEN, sql: "SELECT 1", fetch: cloudflareFetch });
    expect(budget.available()).toBeGreaterThanOrEqual(before);
    expect(budget.available()).toBe(budget.limit);
  });

  test("Analytics Engine unreachable: traffic.error ANALYTICS_UNAVAILABLE, never a 500", async () => {
    const id = (await connect()).json.id;
    aeMode = "down";
    const res = await overview(id);
    expect(res.status).toBe(200);
    expect(res.json.traffic).toEqual({ error: "ANALYTICS_UNAVAILABLE" });
  });

  test("a revoked vault token: traffic.error TOKEN_UNAVAILABLE, no Cloudflare call", async () => {
    const id = (await connect()).json.id;
    await call(`/api/orgs/${orgId}/cloudflare-tokens/${tokenRef}`, { method: "DELETE", token: owner.token });
    const res = await overview(id);
    expect(res.status).toBe(200);
    expect(res.json.traffic).toEqual({ error: "TOKEN_UNAVAILABLE" });
    expect(aeCalls).toHaveLength(0);
  });

  test("story 11.11: a token that turned pending is never decrypted for analytics: TOKEN_UNAVAILABLE, no Cloudflare call", async () => {
    const id = (await connect()).json.id;
    await studioDb.prepare("UPDATE deploy_tokens SET pending_at = ? WHERE token_ref = ?").bind(new Date().toISOString(), tokenRef).run();
    const res = await overview(id);
    expect(res.status).toBe(200);
    expect(res.json.traffic).toEqual({ error: "TOKEN_UNAVAILABLE" });
    expect(aeCalls).toHaveLength(0);
    const decrypts = await studioDb
      .prepare("SELECT COUNT(*) AS n FROM deploy_token_audit_log WHERE token_ref = ? AND action = 'analytics.read'")
      .bind(tokenRef)
      .first<{ n: number }>();
    expect(Number(decrypts!.n)).toBe(0);
  });

  test("a stored dataset that no longer matches the pattern is checked again and never queried", async () => {
    const id = (await connect()).json.id;
    await studioDb.prepare("UPDATE connected_projects SET dataset = ? WHERE id = ?").bind("x; DROP TABLE t", id).run();
    const res = await overview(id);
    expect(res.json.traffic).toEqual({ error: "INVALID_DATASET" });
    expect(aeCalls).toHaveLength(0);
    expect(() => buildRouteGroupTrafficSql("x; DROP", "7d")).toThrow("INVALID_DATASET");
    expect(() => buildFlipDateSql("x; DROP")).toThrow("INVALID_DATASET");
  });

  test("flip date: the 90-day query decides it, whatever the viewer's window", async () => {
    const id = (await connect()).json.id;
    // The viewer asks for 24h; the traffic rows carry no date. The flip-date query finds the first brick hour 2 months back.
    aeRows = [{ grp: "auth", handler: "brick", status: "2xx", requests: 10 }];
    flipRows = [{ grp: "auth", handler: "brick", first_seen: "2026-09-30 22:10:00" }];
    expect((await overview(id, "24h")).json.timeline[0].since).toBe("2026-09-30T22:00:00.000Z");
    expect(aeCalls.filter((c) => isFlipSql(c.sql))).toHaveLength(1);
  });

  test("flip date: first seen as brick at T1, then only later hours: since stays T1 across overviews; an earlier hour moves it", async () => {
    const id = (await connect()).json.id;
    flipRows = [{ grp: "auth", handler: "brick", first_seen: "2026-11-20 09:15:00" }];
    expect((await overview(id)).json.timeline[0].since).toBe("2026-11-20T09:00:00.000Z");

    // Later, retention no longer reaches T1: Analytics Engine's earliest is T2 > T1. The saved T1 stays.
    flipRows = [{ grp: "auth", handler: "brick", first_seen: "2026-11-27 18:00:00" }];
    expect((await overview(id, "24h")).json.timeline[0].since).toBe("2026-11-20T09:00:00.000Z");

    // Analytics Engine down: the saved date still shows.
    aeMode = "down";
    const down = await overview(id);
    expect(down.json.timeline[0]).toMatchObject({ group: "auth", state: "brick", since: "2026-11-20T09:00:00.000Z" });

    aeMode = "ok";
    flipRows = [{ grp: "auth", handler: "brick", first_seen: "2026-11-02 03:59:59" }];
    expect((await overview(id, "30d")).json.timeline[0].since).toBe("2026-11-02T03:00:00.000Z");
  });

  test("another org's project id is 404 for the owner of this org", async () => {
    const otherOrgTokenRes = await call(`/api/orgs/${otherOrgId}/connected-projects`, {
      token: other.token,
      body: { ...validBody(), tokenRef: otherTokenRef },
    });
    expect(otherOrgTokenRes.status).toBe(201);
    const foreignId = otherOrgTokenRes.json.id;
    expect((await overview(foreignId)).status).toBe(404);
    expect((await call(`/api/orgs/${orgId}/connected-projects/${foreignId}`, { method: "DELETE", token: owner.token })).status).toBe(404);
    expect(statusCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Rotate (story 3.10): replace the status key and/or the analytics token in place
// ---------------------------------------------------------------------------------------------------------------------

describe("rotate", () => {
  async function rotate(id: string, body: unknown, token = owner.token) {
    return call(`/api/orgs/${orgId}/connected-projects/${id}`, { method: "PATCH", token, body });
  }
  async function storedRow(id: string) {
    return studioDb.prepare("SELECT * FROM connected_projects WHERE id = ?").bind(id).first<Record<string, unknown>>();
  }
  async function flipDates(id: string) {
    return (
      (
        await studioDb
          .prepare(`SELECT "group" AS grp, handler, first_seen_at FROM connected_project_groups WHERE project_id = ? ORDER BY grp, handler`)
          .bind(id)
          .all()
      ).results ?? []
    );
  }
  async function updateAudits() {
    return (await auditRows()).filter((a) => a.action === "connected_project.update");
  }
  async function saveSecondToken(): Promise<string> {
    const res = await call(`/api/orgs/${orgId}/cloudflare-tokens`, { token: owner.token, body: { accountId: ACCOUNT_ID, token: ROTATED_CF_TOKEN } });
    expect(res.status).toBe(201);
    return res.json.tokenRef;
  }
  /**
   * STUDIO_DB as the route sees it, with `beforeWrite` run once just before the project's UPDATE: what another request
   * does between the route's checks and its write.
   */
  function racingEnv(beforeWrite: () => Promise<void>): StudioApiEnv {
    let fired = false;
    const real = studioDb as any;
    const db = new Proxy(real, {
      get(target, prop) {
        if (prop !== "prepare") {
          const value = target[prop];
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (fired || !sql.trimStart().startsWith("UPDATE connected_projects")) return stmt;
          return {
            bind: (...args: unknown[]) => {
              const bound = stmt.bind(...args);
              return {
                run: async () => {
                  fired = true;
                  await beforeWrite();
                  return bound.run();
                },
              };
            },
          };
        };
      },
    });
    return { ...TEST_ENV, STUDIO_DB: db };
  }

  test("a new status key: 200 with the new hint, every other field and the flip dates kept, audited without the key", async () => {
    const created = (await connect()).json;
    const id = created.id;
    await overview(id);
    const datesBefore = await flipDates(id);
    expect(datesBefore.length).toBe(2);

    // The app owner rotates TANGEBRICKS_STATUS_KEY: the stored key no longer opens the status endpoint.
    acceptedStatusKey = ROTATED_STATUS_KEY;
    expect((await overview(id)).json.status).toEqual({ error: "STATUS_UNAVAILABLE" });

    const res = await rotate(id, { statusKey: ROTATED_STATUS_KEY });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ...created, statusKeyHint: `••••${ROTATED_STATUS_KEY.slice(-4)}` });
    expect(res.text).not.toContain(ROTATED_STATUS_KEY);
    expect(Object.keys(res.json)).not.toContain("statusKey");
    expect(JSON.stringify(await storedRow(id))).not.toContain(ROTATED_STATUS_KEY);
    expect(await flipDates(id)).toEqual(datesBefore);

    const audits = await updateAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]!.status).toBe("succeeded");
    expect(JSON.parse(audits[0]!.details_json!)).toEqual({ connectedProjectId: id, changed: ["statusKey"] });

    // The overview reads the status with the new key; with Analytics Engine past the old dates, the saved ones still show.
    statusCalls.length = 0;
    flipRows = [{ grp: "auth", handler: "brick", first_seen: "2026-11-28 08:00:00" }];
    const after = await overview(id);
    expect(statusCalls.map((c) => c.authorization)).toEqual([`Bearer ${ROTATED_STATUS_KEY}`]);
    expect(after.json.status.switch.groups).toEqual({ auth: "brick", wallet: "shadow" });
    expect(after.json.timeline[0]).toMatchObject({ group: "auth", state: "brick", since: "2026-11-20T09:00:00.000Z" });
    expect(after.json.project.id).toBe(id);
  });

  test("a new token reference from the same org: 200, the overview uses the new token, the key and flip dates kept", async () => {
    const created = (await connect()).json;
    const id = created.id;
    await overview(id);
    const datesBefore = await flipDates(id);
    const rowBefore = await storedRow(id);

    // The old token is revoked: the overview cannot read traffic until the project points at a new one.
    await call(`/api/orgs/${orgId}/cloudflare-tokens/${tokenRef}`, { method: "DELETE", token: owner.token });
    expect((await overview(id)).json.traffic).toEqual({ error: "TOKEN_UNAVAILABLE" });

    const newRef = await saveSecondToken();
    const res = await rotate(id, { tokenRef: newRef });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ...created, tokenRef: newRef });
    expect(res.text).not.toContain(ROTATED_CF_TOKEN);
    const rowAfter = await storedRow(id);
    expect({ ...rowAfter, token_ref: rowBefore!.token_ref }).toEqual(rowBefore);
    expect(await flipDates(id)).toEqual(datesBefore);
    expect(JSON.parse((await updateAudits())[0]!.details_json!)).toEqual({ connectedProjectId: id, changed: ["tokenRef"] });

    aeCalls.length = 0;
    const after = await overview(id);
    expect(after.json.traffic.groups).toHaveLength(2);
    expect(aeCalls.length).toBeGreaterThan(0);
    for (const callMade of aeCalls) {
      expect(callMade.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/analytics_engine/sql`);
      expect(callMade.authorization).toBe(`Bearer ${ROTATED_CF_TOKEN}`);
    }
    expect(after.json.timeline[0]).toMatchObject({ group: "auth", since: "2026-11-20T09:00:00.000Z" });
  });

  test("both at once: both change, audited as both", async () => {
    const id = (await connect()).json.id;
    const newRef = await saveSecondToken();
    const res = await rotate(id, { statusKey: ROTATED_STATUS_KEY, tokenRef: newRef });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ tokenRef: newRef, statusKeyHint: `••••${ROTATED_STATUS_KEY.slice(-4)}` });
    expect(JSON.parse((await updateAudits())[0]!.details_json!)).toEqual({ connectedProjectId: id, changed: ["statusKey", "tokenRef"] });
  });

  test("a token reference from another org is 404 TOKEN_NOT_FOUND, and nothing changes", async () => {
    const id = (await connect()).json.id;
    const before = await storedRow(id);
    const res = await rotate(id, { tokenRef: otherTokenRef });
    expect(res.status).toBe(404);
    expect(res.json.error.code).toBe("TOKEN_NOT_FOUND");
    expect(res.text).not.toContain("fedcba9876543210fedcba9876543210");
    expect(await storedRow(id)).toEqual(before);
    expect(await updateAudits()).toMatchObject([{ status: "not_found" }]);
  });

  test("a revoked token is 409 TOKEN_NOT_ACTIVE, and nothing changes", async () => {
    const id = (await connect()).json.id;
    const newRef = await saveSecondToken();
    await call(`/api/orgs/${orgId}/cloudflare-tokens/${newRef}`, { method: "DELETE", token: owner.token });
    const before = await storedRow(id);
    const res = await rotate(id, { tokenRef: newRef });
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("TOKEN_NOT_ACTIVE");
    expect(await storedRow(id)).toEqual(before);
  });

  test("a token of another Cloudflare account is 409 TOKEN_ACCOUNT_MISMATCH: the dataset stays read from its own account", async () => {
    const id = (await connect()).json.id;
    const before = await storedRow(id);
    const foreignAccount = await call(`/api/orgs/${orgId}/cloudflare-tokens`, {
      token: owner.token,
      body: { accountId: ROTATED_ACCOUNT_ID, token: "cf-token-canary-other-account-1234" },
    });
    const res = await rotate(id, { tokenRef: foreignAccount.json.tokenRef });
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("TOKEN_ACCOUNT_MISMATCH");
    expect(await storedRow(id)).toEqual(before);
    expect(await updateAudits()).toMatchObject([{ status: "rejected" }]);
  });

  test("the token already in use is no change: 200, nothing written, audited with changed []; with a key, only the key changes", async () => {
    const created = (await connect()).json;
    const id = created.id;
    const before = await storedRow(id);
    const res = await rotate(id, { tokenRef });
    expect(res.status).toBe(200);
    expect(res.json).toEqual(created);
    expect(await storedRow(id)).toEqual(before);
    expect(JSON.parse((await updateAudits())[0]!.details_json!)).toEqual({ connectedProjectId: id, changed: [] });

    const withKey = await rotate(id, { tokenRef, statusKey: ROTATED_STATUS_KEY });
    expect(withKey.status).toBe(200);
    expect(JSON.parse((await updateAudits())[1]!.details_json!)).toEqual({ connectedProjectId: id, changed: ["statusKey"] });
  });

  test("race: a token rotation landing during a key rotation is kept; each writes only its own columns", async () => {
    const id = (await connect()).json.id;
    const newRef = await saveSecondToken();
    // The key rotation has passed its checks; before its write, another request rotates the token.
    const env = racingEnv(async () => {
      expect((await rotate(id, { tokenRef: newRef })).status).toBe(200);
    });
    const res = await call(`/api/orgs/${orgId}/connected-projects/${id}`, {
      method: "PATCH",
      token: owner.token,
      body: { statusKey: ROTATED_STATUS_KEY },
      env,
    });
    expect(res.status).toBe(200);
    // The answer is the row as stored after the write: both rotations.
    expect(res.json).toMatchObject({ tokenRef: newRef, statusKeyHint: `••••${ROTATED_STATUS_KEY.slice(-4)}` });
    expect(await storedRow(id)).toMatchObject({ token_ref: newRef, status_key_hint: `••••${ROTATED_STATUS_KEY.slice(-4)}` });
  });

  test("race: the project removed between the checks and the write is 404, audited not_found", async () => {
    const id = (await connect()).json.id;
    const env = racingEnv(async () => {
      expect((await call(`/api/orgs/${orgId}/connected-projects/${id}`, { method: "DELETE", token: owner.token })).status).toBe(200);
    });
    const res = await call(`/api/orgs/${orgId}/connected-projects/${id}`, {
      method: "PATCH",
      token: owner.token,
      body: { statusKey: ROTATED_STATUS_KEY },
      env,
    });
    expect(res.status).toBe(404);
    expect(res.json.error.code).toBe("CONNECTED_PROJECT_NOT_FOUND");
    expect(await storedRow(id)).toBeNull();
    expect(await updateAudits()).toMatchObject([{ status: "not_found" }]);
  });

  test("race: the new token revoked between the checks and the write is 409 TOKEN_NOT_ACTIVE, and nothing changes", async () => {
    const id = (await connect()).json.id;
    const newRef = await saveSecondToken();
    const before = await storedRow(id);
    const env = racingEnv(async () => {
      expect((await call(`/api/orgs/${orgId}/cloudflare-tokens/${newRef}`, { method: "DELETE", token: owner.token })).status).toBe(200);
    });
    const res = await call(`/api/orgs/${orgId}/connected-projects/${id}`, {
      method: "PATCH",
      token: owner.token,
      body: { tokenRef: newRef, statusKey: ROTATED_STATUS_KEY },
      env,
    });
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("TOKEN_NOT_ACTIVE");
    expect(await storedRow(id)).toEqual(before);
  });

  test.each([
    ["an empty key", ""],
    ["a key over 512 bytes", "k".repeat(513)],
    ["a key with an inner space", "status key with spaces 1234"],
    ["a non-ASCII key", "statusschlüssel-ключ-0001"],
    ["a key with a control character", "status-key\twith-tab-0001"],
  ])("%s is 400 INVALID_STATUS_KEY, never echoed, and nothing changes", async (_label, statusKey) => {
    const id = (await connect()).json.id;
    const before = await storedRow(id);
    const res = await rotate(id, { statusKey });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("INVALID_STATUS_KEY");
    if (statusKey) expect(res.text).not.toContain(statusKey);
    expect(await storedRow(id)).toEqual(before);
  });

  test.each([
    ["an empty body", {}],
    ["no JSON body", undefined],
    ["a null body", null],
    ["a field that cannot be replaced", { name: "Renamed" }],
    ["a replaceable field next to one that cannot be", { statusKey: ROTATED_STATUS_KEY, baseUrl: "https://other.example" }],
    ["a non-string key", { statusKey: 12345 }],
    ["an empty token reference", { tokenRef: "" }],
  ])("%s is 400, never echoes the key, and nothing changes", async (_label, body) => {
    const id = (await connect()).json.id;
    const before = await storedRow(id);
    const res = await rotate(id, body);
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("INVALID_CONNECTED_PROJECT_BODY");
    expect(res.text).not.toContain(ROTATED_STATUS_KEY);
    expect(await storedRow(id)).toEqual(before);
  });

  test("a caller without custody is 403 (viewer, non-member), no credentials 401; another org's project is 404", async () => {
    const id = (await connect()).json.id;
    const before = await storedRow(id);
    expect((await rotate(id, { statusKey: ROTATED_STATUS_KEY }, viewer.token)).status).toBe(403);
    expect((await rotate(id, { statusKey: ROTATED_STATUS_KEY }, other.token)).status).toBe(403);
    expect((await call(`/api/orgs/${orgId}/connected-projects/${id}`, { method: "PATCH", body: { statusKey: ROTATED_STATUS_KEY } })).status).toBe(401);
    expect(await storedRow(id)).toEqual(before);
    expect((await updateAudits()).filter((a) => a.status === "forbidden").length).toBeGreaterThanOrEqual(1);

    const foreign = await call(`/api/orgs/${otherOrgId}/connected-projects`, { token: other.token, body: { ...validBody(), tokenRef: otherTokenRef } });
    const foreignBefore = await storedRow(foreign.json.id);
    const res = await rotate(foreign.json.id, { statusKey: ROTATED_STATUS_KEY });
    expect(res.status).toBe(404);
    expect(res.json.error.code).toBe("CONNECTED_PROJECT_NOT_FOUND");
    expect(await storedRow(foreign.json.id)).toEqual(foreignBefore);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Units
// ---------------------------------------------------------------------------------------------------------------------

describe("units", () => {
  test("floorToHourIso reads Analytics Engine and ISO timestamps", () => {
    expect(floorToHourIso("2026-11-20 09:15:00")).toBe("2026-11-20T09:00:00.000Z");
    expect(floorToHourIso("2026-11-20T09:15:00Z")).toBe("2026-11-20T09:00:00.000Z");
    expect(floorToHourIso("nope")).toBeNull();
    expect(floorToHourIso(null)).toBeNull();
  });

  test("summarizeTrafficRows drops rows outside the documented blobs", () => {
    const groups = summarizeTrafficRows([
      { grp: "auth", handler: "brick", status: "2xx", requests: 3 },
      { grp: "auth", handler: "brick", status: "teapot", requests: 3 },
      { grp: "AUTH", handler: "brick", status: "2xx", requests: 3 },
      { grp: "auth", handler: "brick", status: "2xx", requests: "-4" },
    ]);
    expect(groups).toEqual([{ group: "auth", handlers: { app: { total: 0, errors: 0 }, brick: { total: 3, errors: 0 }, shadow: { total: 0, errors: 0 } } }]);
  });

  test("buildTimeline: an unlisted group is app with no since", () => {
    const timeline = buildTimeline(
      { version: 1, generatedAt: "2026-11-28T10:00:00.000Z", bricks: [], switch: { variable: "ROUTE_SWITCH", groups: {} }, shadow: [] },
      [{ group: "health", handlers: { app: { total: 1, errors: 0 }, brick: { total: 0, errors: 0 }, shadow: { total: 0, errors: 0 } } }],
      new Map([["health", { brick: "2026-11-01T00:00:00.000Z" }]]),
    );
    expect(timeline).toEqual([{ group: "health", state: "app", since: null }]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Key-leak scan
// ---------------------------------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------------------------------
// Deploy fallback
// ---------------------------------------------------------------------------------------------------------------------

describe("an analytics-only token is never a deploy target", () => {
  const slug = (prefix: string) => `${prefix}-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;

  /** As after a Re-check that passed, so only a token's scopes decide here (an unchecked token is no deploy target either). */
  async function markChecked(ref: string): Promise<void> {
    await markDeployTokenVerificationStatus(studioDb, ref, "active", undefined, { ok: true, status: "active", isGlobalApiKey: false, missingPermissions: [] });
  }

  async function saveAnalyticsToken(inOrg: string, token: string): Promise<string> {
    const res = await call(`/api/orgs/${inOrg}/cloudflare-tokens`, {
      token: owner.token,
      body: { accountId: "abcdefabcdefabcdefabcdefabcdefab", accountName: "Analytics", token, scopes: ["analytics:read"] },
    });
    expect(res.status).toBe(201);
    await markChecked(res.json.tokenRef);
    return res.json.tokenRef;
  }

  test("with only an analytics-only token in the org, a deploy plan answers DEPLOY_TARGET_NOT_CONNECTED", async () => {
    const analyticsOrg = (await call("/api/orgs", { token: owner.token, body: { name: "Analytics Org", slug: slug("analytics-org") } })).json.id;
    await saveAnalyticsToken(analyticsOrg, "cf-analytics-only-token-0001");
    const project = slug("cp-fallback");
    expect((await call(`/api/orgs/${analyticsOrg}/projects`, { token: owner.token, body: { project } })).status).toBe(201);

    const plan = await call(`/api/projects/${project}/environments/preview/plan?orgId=${analyticsOrg}`, { token: owner.token, body: {} });
    expect(plan.status).toBe(422);
    expect(plan.json.error.code).toBe("DEPLOY_TARGET_NOT_CONNECTED");
    expect(await studioDb.prepare("SELECT COUNT(*) AS n FROM project_environments WHERE project_id = ?").bind(project).first<{ n: number }>()).toEqual({
      n: 0,
    });
    expect(aeCalls).toHaveLength(0);
  });

  test("a project rotated onto an analytics-only token: the token still never becomes a deploy target", async () => {
    const analyticsOrg = (await call("/api/orgs", { token: owner.token, body: { name: "Rotate Org", slug: slug("rotate-org") } })).json.id;
    const firstRef = await saveAnalyticsToken(analyticsOrg, "cf-analytics-only-token-0003");
    const connected = await call(`/api/orgs/${analyticsOrg}/connected-projects`, { token: owner.token, body: validBody({ tokenRef: firstRef }) });
    expect(connected.status).toBe(201);
    const secondRef = await saveAnalyticsToken(analyticsOrg, "cf-analytics-only-token-0004");
    const rotated = await call(`/api/orgs/${analyticsOrg}/connected-projects/${connected.json.id}`, {
      method: "PATCH",
      token: owner.token,
      body: { tokenRef: secondRef },
    });
    expect(rotated.status).toBe(200);
    expect(rotated.json.tokenRef).toBe(secondRef);

    const project = slug("cp-fallback");
    expect((await call(`/api/orgs/${analyticsOrg}/projects`, { token: owner.token, body: { project } })).status).toBe(201);
    const plan = await call(`/api/projects/${project}/environments/preview/plan?orgId=${analyticsOrg}`, { token: owner.token, body: {} });
    expect(plan.status).toBe(422);
    expect(plan.json.error.code).toBe("DEPLOY_TARGET_NOT_CONNECTED");
  });

  test("with an analytics token newer than a deploy token, the deploy token is chosen", async () => {
    const analyticsRef = await saveAnalyticsToken(orgId, "cf-analytics-only-token-0002");
    await markChecked(tokenRef);
    // Newest first decides the fallback: make the analytics token unambiguously the newer one.
    await studioDb.prepare("UPDATE deploy_tokens SET created_at = ? WHERE token_ref = ?").bind("2999-01-01T00:00:00.000Z", analyticsRef).run();
    const project = slug("cp-fallback");
    expect((await call(`/api/orgs/${orgId}/projects`, { token: owner.token, body: { project } })).status).toBe(201);

    const envs = await call(`/api/projects/${project}/environments?orgId=${orgId}`, { token: owner.token });
    expect(envs.status).toBe(200);
    const rows = await studioDb.prepare("SELECT token_ref FROM project_environments WHERE project_id = ?").bind(project).all<{ token_ref: string }>();
    expect((rows.results ?? []).length).toBeGreaterThan(0);
    expect((rows.results ?? []).every((r) => r.token_ref === tokenRef)).toBe(true);
  });
});

describe("the status key and the Cloudflare token never leak", () => {
  test("through any route, error, audit row or log line", async () => {
    const created = await connect();
    const id = created.json.id;
    await call(`/api/orgs/${orgId}/connected-projects`, { token: owner.token });
    await call(`/api/orgs/${orgId}/connected-projects/${id}`, { token: owner.token });
    await overview(id);
    aeMode = "forbidden";
    await overview(id, "24h");
    aeMode = "down";
    await overview(id, "30d");
    await connect({ baseUrl: "https://10.0.0.5" });
    await connect({ dataset: "BAD" });
    await connect({ tokenRef: otherTokenRef });
    await connect({ statusKey: `${STATUS_KEY}${"z".repeat(600)}` });
    await call(`/api/orgs/${orgId}/connected-projects`, { token: viewer.token, body: validBody() });
    const slow = (await connect({ baseUrl: "https://slow.example" })).json.id;
    await overview(slow);
    const redirect = (await connect({ baseUrl: "https://redirect.example" })).json.id;
    await overview(redirect);
    // Story 3.10: every rotate path, accepted and refused, with the old and the new secrets.
    const patch = (body: unknown, token = owner.token) => call(`/api/orgs/${orgId}/connected-projects/${id}`, { method: "PATCH", token, body });
    const rotatedRef = (await call(`/api/orgs/${orgId}/cloudflare-tokens`, { token: owner.token, body: { accountId: ACCOUNT_ID, token: ROTATED_CF_TOKEN } }))
      .json.tokenRef;
    await patch({ statusKey: ROTATED_STATUS_KEY });
    await patch({ tokenRef: rotatedRef });
    await patch({ statusKey: STATUS_KEY, tokenRef });
    await patch({ statusKey: `${ROTATED_STATUS_KEY} with a space` });
    await patch({ statusKey: ROTATED_STATUS_KEY, name: "Renamed" });
    await patch({ tokenRef: otherTokenRef });
    await patch({});
    await patch({ statusKey: ROTATED_STATUS_KEY }, viewer.token);
    acceptedStatusKey = ROTATED_STATUS_KEY;
    await patch({ statusKey: ROTATED_STATUS_KEY, tokenRef: rotatedRef });
    await overview(id);
    await call(`/api/orgs/${orgId}/connected-projects/${id}`, { method: "DELETE", token: owner.token });

    const audit = JSON.stringify([
      (await studioDb.prepare("SELECT * FROM studio_audit_log").all()).results,
      (
        await studioDb
          .prepare("SELECT * FROM studio_audit_logs")
          .all()
          .catch(() => ({ results: [] }))
      ).results,
      (await studioDb.prepare("SELECT * FROM deploy_token_audit_log").all()).results,
      (await studioDb.prepare("SELECT * FROM connected_projects").all()).results,
      (await studioDb.prepare("SELECT * FROM connected_project_groups").all()).results,
    ]);
    const everything = [...answers, audit, ...logged].join("\n");
    expect(answers.length).toBeGreaterThan(10);
    for (const secret of [STATUS_KEY, CF_TOKEN, OTHER_CF_TOKEN, ROTATED_STATUS_KEY, ROTATED_CF_TOKEN]) {
      expect(everything).not.toContain(secret);
      expect(everything).not.toContain(encodeURIComponent(secret));
    }
  });
});
