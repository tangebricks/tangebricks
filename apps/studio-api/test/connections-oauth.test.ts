import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { ensurePxConnectionsTable, unsealConnectionCredentials } from "@tangebricks/runtime";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import { app as studioApp } from "../src/index.ts";
import { giveOAuthClient } from "./oauth-client.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { computeSecretKeyHint } from "../src/secrets-vault.ts";

const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;
// px_connections lives in STUDIO_DB: Studio reads no other database (story 11.25).
const envDb = studioDb;
const PX_CONN_KEY = "studio-api-oauth-test-conn-key-2026";

const BASE_TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_CONN_KEY,
  GITHUB_CLIENT_ID: "studio-gh-test-client-id",
  GITHUB_CLIENT_SECRET: "studio-gh-test-client-secret",
};

interface CallOptions {
  method?: string;
  token?: string;
  cookie?: string;
  orgId?: string;
  headers?: Record<string, string>;
  body?: unknown;
  env?: StudioApiEnv;
}

async function callStudio(path: string, options: CallOptions = {}): Promise<Response> {
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.cookie) headers.set("cookie", options.cookie);
  // Story 0.14: a cookie-authenticated write must come from an allowed Origin (CSRF guard); this is the same origin.
  if (options.cookie && !headers.has("origin")) headers.set("origin", "https://example.test");
  if (options.orgId) headers.set("x-org-id", options.orgId);

  let rawBody: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    rawBody = JSON.stringify(options.body);
  }

  return studioApp.fetch(
    new Request(`https://example.test${path}`, {
      method: options.method ?? (rawBody !== undefined ? "POST" : "GET"),
      headers,
      body: rawBody,
    }),
    options.env ?? BASE_TEST_ENV,
  );
}

async function seedHumanOwnerAndAgentToken(): Promise<{
  aliceCookie: string;
  orgId: string;
  mcpToken: string;
}> {
  await callStudio("/api/auth/sign-up/email", {
    body: {
      email: "alice@connections-oauth.test",
      password: "alice-strong-password-123",
      name: "Alice Owner",
    },
  });
  const signInRes = await callStudio("/api/auth/sign-in/email", {
    body: {
      email: "alice@connections-oauth.test",
      password: "alice-strong-password-123",
    },
  });
  const aliceCookie = (signInRes.headers.get("set-cookie") ?? "").split(";")[0]!;

  const orgRes = await callStudio("/api/orgs", {
    cookie: aliceCookie,
    body: { name: "OAuth Connections Org", slug: "oauth-conn-org" },
  });
  const orgId = ((await orgRes.json()) as { org: { id: string } }).org.id;

  // Story 0.15: an MCP token is bound to one project of the org.
  const projRes = await callStudio(`/api/orgs/${orgId}/projects`, {
    cookie: aliceCookie,
    body: { project: "oauth-proj" },
  });
  expect(projRes.status).toBe(201);
  const tokRes = await callStudio(`/api/orgs/${orgId}/mcp-tokens`, {
    cookie: aliceCookie,
    body: {
      clientName: "claude-code",
      projectId: "oauth-proj",
      scopes: ["read", "edit"],
    },
  });
  expect(tokRes.status).toBe(201);
  const mcpToken = ((await tokRes.json()) as { token: string }).token;

  await giveOAuthClient(BASE_TEST_ENV, orgId);
  return { aliceCookie, orgId, mcpToken };
}

describe("Story 10.2 — OAuth2 PKCE S256 Start/Callback, Case A Connections Vault & Agent Access Enforcement", () => {
  beforeEach(async () => {
    for (const table of [
      "studio_connections_metadata",
      "studio_oauth_states",
      "studio_connection_requests",
      "studio_secret_vault",
      "studio_audit_log",
      "studio_mcp_tokens",
      "studio_org_members",
      "studio_orgs",
      "studio_builds",
      "projects",
      "session",
      "account",
      "verification",
      "user",
    ]) {
      await studioDb
        .prepare(`DROP TABLE IF EXISTS "${table}"`)
        .run()
        .catch(() => {});
    }
    await applyMigration(studioDb, studioAuthOrgsSql);
    await applyMigration(studioDb, studioSecretVaultSql);
    await ensurePxConnectionsTable(envDb);
    await envDb.prepare("DELETE FROM px_connections").run();
  });

  test("1. OAuth2 PKCE S256 start + callback exchanges code with code_verifier, seals tokens into px_connections, and stores only metadata in STUDIO_DB", async () => {
    const { aliceCookie, orgId } = await seedHumanOwnerAndAgentToken();

    let capturedTokenRequestBody = "";
    let capturedTokenUrl = "";

    const mockOAuthFetcher: typeof fetch = async (input, init) => {
      capturedTokenUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      capturedTokenRequestBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          access_token: "xoxb_pkce_oauth_access_token_7788",
          refresh_token: "xoxr_pkce_oauth_refresh_token_6655",
          expires_in: 3600,
          scope: "chat:write,channels:read",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const testEnv: StudioApiEnv = {
      ...BASE_TEST_ENV,
      __OAUTH_FETCHER: mockOAuthFetcher,
    };

    // 1. Start OAuth2 PKCE flow
    const startRes = await callStudio("/api/projects/oauth-proj/connections/oauth/slack/start", {
      cookie: aliceCookie,
      orgId,
      env: testEnv,
      body: {
        ref: "sec_slack_pkce",
        scopes: ["chat:write", "channels:read"],
      },
    });
    expect(startRes.status).toBe(200);
    const startJson = (await startRes.json()) as {
      ok: boolean;
      state: string;
      codeChallenge: string;
      codeChallengeMethod: string;
      authorizeUrl: string;
    };
    expect(startJson.ok).toBe(true);
    expect(startJson.codeChallengeMethod).toBe("S256");
    expect(startJson.codeChallenge.length).toBeGreaterThan(20);
    expect(startJson.authorizeUrl).toContain("code_challenge_method=S256");
    expect(startJson.authorizeUrl).toContain(`state=${encodeURIComponent(startJson.state)}`);

    // 2. Complete OAuth2 callback with valid state
    const cbRes = await callStudio(`/api/connections/oauth/slack/callback?state=${encodeURIComponent(startJson.state)}&code=auth_code_12345`, {
      method: "GET",
      cookie: aliceCookie,
      env: testEnv,
    });
    expect(cbRes.status).toBe(200);
    const cbJson = (await cbRes.json()) as {
      ok: boolean;
      connection: {
        ref: string;
        app: string;
        authType: string;
        keyHint: string;
        status: string;
      };
    };
    expect(cbJson.ok).toBe(true);
    expect(cbJson.connection.ref).toBe("sec_slack_pkce");
    expect(cbJson.connection.keyHint).toBe("••••7788");
    expect(cbJson.connection.status).toBe("connected");
    expect(JSON.stringify(cbJson)).not.toContain("xoxb_pkce_oauth_access_token_7788");
    expect(JSON.stringify(cbJson)).not.toContain("xoxr_pkce_oauth_refresh_token_6655");

    // Verify token exchange included PKCE code_verifier
    expect(capturedTokenUrl).toContain("slack");
    expect(capturedTokenRequestBody).toContain("grant_type=authorization_code");
    expect(capturedTokenRequestBody).toContain("code=auth_code_12345");
    expect(capturedTokenRequestBody).toContain("code_verifier=");

    // Verify px_connections row is AES-GCM sealed and decrypts with PX_CONN_KEY
    const pxRow = await envDb
      .prepare("SELECT ciphertext_b64, iv_b64, key_hint, status FROM px_connections WHERE ref = ?")
      .bind("sec_slack_pkce")
      .first<{ ciphertext_b64: string; iv_b64: string; key_hint: string; status: string }>();
    expect(pxRow).toBeTruthy();
    expect(pxRow?.ciphertext_b64).not.toContain("xoxb_pkce_oauth_access_token_7788");
    const unsealed = await unsealConnectionCredentials(pxRow!.ciphertext_b64, pxRow!.iv_b64, PX_CONN_KEY);
    expect(unsealed.accessToken).toBe("xoxb_pkce_oauth_access_token_7788");
    expect(unsealed.refreshToken).toBe("xoxr_pkce_oauth_refresh_token_6655");

    // Verify studio_connections_metadata contains ONLY non-secret metadata
    const metaRows = await studioDb.prepare("SELECT * FROM studio_connections_metadata WHERE ref = ?").bind("sec_slack_pkce").all<Record<string, unknown>>();
    expect((metaRows.results ?? []).length).toBe(1);
    const metaJson = JSON.stringify(metaRows.results);
    expect(metaJson).not.toContain("xoxb_pkce_oauth_access_token_7788");
    expect(metaJson).not.toContain("xoxr_pkce_oauth_refresh_token_6655");
    expect(metaJson).not.toContain(pxRow!.ciphertext_b64);
  });

  test("2. Tampered OAuth2 state on /api/connections/oauth/:app/callback returns 400 OAUTH_STATE_MISMATCH and writes zero connection rows", async () => {
    const { aliceCookie } = await seedHumanOwnerAndAgentToken();
    const cbRes = await callStudio("/api/connections/oauth/slack/callback?state=st_tampered_csrf_99999&code=evil_code", { method: "GET", cookie: aliceCookie });
    expect(cbRes.status).toBe(400);
    const body = (await cbRes.json()) as { error: { code: string } };
    expect(body.error.code).toBe("OAUTH_STATE_MISMATCH");

    const rows = await envDb.prepare("SELECT COUNT(*) as cnt FROM px_connections").first<{ cnt: number }>();
    expect(Number(rows?.cnt ?? 0)).toBe(0);
  });

  test("3. Supports sealing API key connections, testing, re-authorizing, listing pending requests, and deleting connections", async () => {
    const { aliceCookie, orgId } = await seedHumanOwnerAndAgentToken();

    // Seal API key connection
    const createRes = await callStudio("/api/projects/oauth-proj/connections", {
      cookie: aliceCookie,
      orgId,
      body: {
        ref: "sec_resend_live",
        app: "resend",
        authType: "apiKey",
        label: "Resend Production Key",
        value: "re_live_api_key_secret_3344",
      },
    });
    expect(createRes.status).toBe(200);

    // Create a pending connection request
    const reqRes = await callStudio("/api/projects/oauth-proj/connections/requests", {
      cookie: aliceCookie,
      orgId,
      body: {
        app: "github",
        reason: "Create issues on failure",
        scopes: ["repo"],
        suggestedRef: "sec_github",
      },
    });
    expect(reqRes.status).toBe(200);

    // List connections & requests
    const listRes = await callStudio("/api/projects/oauth-proj/connections", {
      method: "GET",
      cookie: aliceCookie,
      orgId,
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      connections: Array<{ ref: string; keyHint: string; status: string }>;
      connectionRequests: Array<{ app: string; status: string }>;
    };
    expect(listJson.connections.some((c) => c.ref === "sec_resend_live" && c.keyHint === "••••3344")).toBe(true);
    expect(listJson.connectionRequests.some((r) => r.app === "github" && r.status === "pending")).toBe(true);
    expect(JSON.stringify(listJson)).not.toContain("re_live_api_key_secret_3344");

    // Test connection
    const testRes = await callStudio("/api/projects/oauth-proj/connections/sec_resend_live/test", { method: "POST", cookie: aliceCookie, orgId });
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as { ok: boolean; status: string };
    expect(testJson.ok).toBe(true);
    expect(testJson.status).toBe("connected");

    // Re-authorize connection with rotated key
    const reauthRes = await callStudio("/api/projects/oauth-proj/connections/sec_resend_live/reauthorize", {
      cookie: aliceCookie,
      orgId,
      body: { value: "re_live_rotated_key_5566" },
    });
    expect(reauthRes.status).toBe(200);

    // Delete connection
    const delRes = await callStudio("/api/projects/oauth-proj/connections/sec_resend_live", { method: "DELETE", cookie: aliceCookie, orgId });
    expect(delRes.status).toBe(200);
    const afterDel = await envDb.prepare("SELECT * FROM px_connections WHERE ref = ?").bind("sec_resend_live").first();
    expect(afterDel).toBeNull();
  });

  test("4. Enforces 403 FORBIDDEN_AGENT_SECRET_ACCESS when an MCP agent attempts to create or authorize connections", async () => {
    const { orgId, mcpToken } = await seedHumanOwnerAndAgentToken();

    const resCreate = await callStudio("/api/projects/oauth-proj/connections", {
      token: mcpToken,
      orgId,
      body: {
        ref: "sec_agent_attempt",
        app: "slack",
        value: "xox" + "b-agent-should-be-blocked",
      },
    });
    expect(resCreate.status).toBe(403);
    const errCreate = (await resCreate.json()) as { error: { code: string } };
    expect(errCreate.error.code).toBe("FORBIDDEN_AGENT_SECRET_ACCESS");

    const resStart = await callStudio("/api/projects/oauth-proj/connections/oauth/slack/start", {
      token: mcpToken,
      orgId,
      body: {},
    });
    expect(resStart.status).toBe(403);
  });

  test("5. Story 1.17: a connection's workspace is trimmed and must be `default` or one of the project's own workspaces", async () => {
    const { aliceCookie, orgId } = await seedHumanOwnerAndAgentToken();
    const create = (ref: string, workspaceId: string) =>
      callStudio("/api/projects/oauth-proj/connections", {
        cookie: aliceCookie,
        orgId,
        body: { ref, app: "resend", authType: "apiKey", value: "re_test_api_key_s117_0001", workspaceId },
      });
    const shared = await create("sec_s117_default", " default ");
    expect(shared.status).toBe(200);
    const stored = await envDb.prepare("SELECT workspace_id FROM px_connections WHERE ref = ?").bind("sec_s117_default").first<{ workspace_id: string }>();
    expect(stored?.workspace_id).toBe("default");

    // Studio's preview workspace is the project's own; a foreign workspace is 403; a malformed one is 400.
    expect((await create("sec_s117_preview", " ws_default ")).status).toBe(200);
    const trimmed = await envDb.prepare("SELECT workspace_id FROM px_connections WHERE ref = ?").bind("sec_s117_preview").first<{ workspace_id: string }>();
    expect(trimmed?.workspace_id).toBe("ws_default");
    const foreign = await create("sec_s117_foreign", "ws_someone_else");
    expect(foreign.status).toBe(403);
    expect(((await foreign.json()) as { error: { code: string } }).error.code).toBe("WORKSPACE_NOT_IN_PROJECT");
    expect((await create("sec_s117_bad", "ws bad")).status).toBe(400);
    const rows = await envDb.prepare("SELECT COUNT(*) AS c FROM px_connections WHERE ref IN ('sec_s117_foreign', 'sec_s117_bad')").first<{ c: number }>();
    expect(Number(rows?.c ?? 0)).toBe(0);

    // The OAuth start refuses a foreign workspace the same way, before any state is stored.
    const start = await callStudio("/api/projects/oauth-proj/connections/oauth/slack/start", {
      cookie: aliceCookie,
      orgId,
      body: { workspaceId: "ws_someone_else" },
    });
    expect(start.status).toBe(403);
  });

  test("6. Story 11.10: only the OAuth callback sets authorizedAt; start and reauthorize answer the server's time, and a Test is no sign-in", async () => {
    const { aliceCookie, orgId } = await seedHumanOwnerAndAgentToken();
    type Listed = { connections: Array<{ ref: string; status: string; authorizedAt: string | null; updatedAt: string }> };
    const listed = async () =>
      ((await (await callStudio("/api/projects/oauth-proj/connections", { method: "GET", cookie: aliceCookie, orgId })).json()) as Listed).connections.find(
        (c) => c.ref === "sec_slack_reauth",
      );

    const start = await callStudio("/api/projects/oauth-proj/connections/oauth/slack/start", { cookie: aliceCookie, orgId, body: { ref: "sec_slack_reauth" } });
    expect(start.status).toBe(200);
    const started = (await start.json()) as { state: string; serverTime: string };
    expect(Number.isFinite(Date.parse(started.serverTime))).toBe(true);
    const cb = await callStudio(`/api/connections/oauth/slack/callback?state=${encodeURIComponent(started.state)}&code=studio_local_code_s1110`, {
      method: "GET",
      cookie: aliceCookie,
    });
    expect(cb.status).toBe(200);
    const first = await listed();
    expect(first?.authorizedAt).toBeTruthy();
    expect(Date.parse(first!.authorizedAt!)).toBeGreaterThanOrEqual(Date.parse(started.serverTime));

    // Re-authorize: the answer carries the server's time; a Test while it waits moves updatedAt, never authorizedAt.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const reauth = await callStudio("/api/projects/oauth-proj/connections/sec_slack_reauth/reauthorize", { cookie: aliceCookie, orgId, body: {} });
    expect(reauth.status).toBe(200);
    const reauthJson = (await reauth.json()) as { authorizationUrl: string; serverTime: string };
    expect(Date.parse(reauthJson.serverTime)).toBeGreaterThan(Date.parse(first!.authorizedAt!));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const tested = await callStudio("/api/projects/oauth-proj/connections/sec_slack_reauth/test", { method: "POST", cookie: aliceCookie, orgId });
    expect(((await tested.json()) as { status: string }).status).toBe("connected");
    const afterTest = await listed();
    expect(afterTest?.status).toBe("connected");
    expect(afterTest?.authorizedAt).toBe(first!.authorizedAt);
    expect(Date.parse(afterTest!.authorizedAt!) > Date.parse(reauthJson.serverTime)).toBe(false);

    // The new sign-in completes: authorizedAt is now later than the reauthorize's server time.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const reauthState = new URL(reauthJson.authorizationUrl).searchParams.get("state")!;
    const cb2 = await callStudio(`/api/connections/oauth/slack/callback?state=${encodeURIComponent(reauthState)}&code=studio_local_code_s1110b`, {
      method: "GET",
      cookie: aliceCookie,
    });
    expect(cb2.status).toBe(200);
    const after = await listed();
    expect(Date.parse(after!.authorizedAt!)).toBeGreaterThan(Date.parse(reauthJson.serverTime));
  });

  test("a reauthorized connection keeps its own workspace and environment: signing in again never shares it wider", async () => {
    const { aliceCookie, orgId } = await seedHumanOwnerAndAgentToken();
    const scope = () =>
      envDb
        .prepare("SELECT workspace_id, env_name FROM px_connections WHERE project_id = 'oauth-proj' AND ref = 'sec_slack_scoped'")
        .first<{ workspace_id: string; env_name: string }>();
    const finish = async (state: string, code: string) => {
      const cb = await callStudio(`/api/connections/oauth/slack/callback?state=${encodeURIComponent(state)}&code=studio_local_code_${code}`, {
        method: "GET",
        cookie: aliceCookie,
      });
      expect(cb.status).toBe(200);
    };

    const start = await callStudio("/api/projects/oauth-proj/connections/oauth/slack/start", {
      cookie: aliceCookie,
      orgId,
      body: { ref: "sec_slack_scoped", workspaceId: "ws_default", envScope: "production" },
    });
    expect(start.status).toBe(200);
    await finish(((await start.json()) as { state: string }).state, "scoped1");
    expect(await scope()).toEqual({ workspace_id: "ws_default", env_name: "production" });

    const reauth = await callStudio("/api/projects/oauth-proj/connections/sec_slack_scoped/reauthorize", { cookie: aliceCookie, orgId, body: {} });
    expect(reauth.status).toBe(200);
    await finish(((await reauth.json()) as { state: string }).state, "scoped2");
    expect(await scope()).toEqual({ workspace_id: "ws_default", env_name: "production" });
  });

  test("7. Story 11.10: the redirect_uri is Studio's own callback on the request's origin, for start and reauthorize; any other is refused", async () => {
    const { aliceCookie, orgId } = await seedHumanOwnerAndAgentToken();
    const own = "https://example.test/api/connections/oauth/slack/callback";

    const start = await callStudio("/api/projects/oauth-proj/connections/oauth/slack/start", {
      cookie: aliceCookie,
      orgId,
      body: { ref: "sec_slack_redirect" },
    });
    const startJson = (await start.json()) as { redirectUri: string; authorizeUrl: string; state: string };
    expect(startJson.redirectUri).toBe(own);
    expect(new URL(startJson.authorizeUrl).searchParams.get("redirect_uri")).toBe(own);
    expect(new URL(startJson.authorizeUrl).protocol).toBe("https:");

    // Naming Studio's own callback is fine; anything else is refused before any state is stored.
    const same = await callStudio("/api/projects/oauth-proj/connections/oauth/slack/start", { cookie: aliceCookie, orgId, body: { redirectUri: own } });
    expect(same.status).toBe(200);
    const statesBefore = await studioDb.prepare("SELECT COUNT(*) AS c FROM studio_oauth_states").first<{ c: number }>();
    for (const evil of [
      "https://evil.example/api/connections/oauth/slack/callback",
      "https://example.test/elsewhere",
      "http://example.test/api/connections/oauth/slack/callback",
    ]) {
      const refused = await callStudio("/api/projects/oauth-proj/connections/oauth/slack/start", { cookie: aliceCookie, orgId, body: { redirectUri: evil } });
      expect(refused.status, evil).toBe(400);
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("OAUTH_REDIRECT_URI_INVALID");
    }
    const viaQuery = await callStudio(`/api/projects/oauth-proj/connections/oauth/slack/start?redirectUri=${encodeURIComponent("https://evil.example/cb")}`, {
      cookie: aliceCookie,
      orgId,
      body: {},
    });
    expect(viaQuery.status).toBe(400);
    const statesAfter = await studioDb.prepare("SELECT COUNT(*) AS c FROM studio_oauth_states").first<{ c: number }>();
    expect(Number(statesAfter?.c)).toBe(Number(statesBefore?.c));

    // Reauthorize uses the same origin logic (never a hard-coded localhost).
    const cb = await callStudio(`/api/connections/oauth/slack/callback?state=${encodeURIComponent(startJson.state)}&code=studio_local_code_redirect`, {
      method: "GET",
      cookie: aliceCookie,
    });
    expect(cb.status).toBe(200);
    const reauth = await callStudio("/api/projects/oauth-proj/connections/sec_slack_redirect/reauthorize", { cookie: aliceCookie, orgId, body: {} });
    const reauthUrl = new URL(((await reauth.json()) as { authorizationUrl: string }).authorizationUrl);
    expect(reauthUrl.searchParams.get("redirect_uri")).toBe(own);
    expect(reauthUrl.toString()).not.toContain("localhost");
    const stored = await studioDb
      .prepare("SELECT redirect_uri FROM studio_oauth_states WHERE state = ?")
      .bind(reauthUrl.searchParams.get("state"))
      .first<{ redirect_uri: string }>();
    expect(stored?.redirect_uri).toBe(own);
  });

  test("8. Story 11.10: an app with no real OAuth config in the catalog gets no sign-in (never a made-up oauth.<app>.example.com)", async () => {
    const { aliceCookie, orgId } = await seedHumanOwnerAndAgentToken();
    const res = await callStudio("/api/projects/oauth-proj/connections/oauth/not-a-real-app/start", { cookie: aliceCookie, orgId, body: {} });
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(JSON.parse(body).error.code).toBe("OAUTH_APP_NOT_CONFIGURED");
    expect(body).not.toContain("example.com");
  });

  test("9. Story 11.10: the studio_local_code_ fixture is honoured only where PX_ENVIRONMENT is test or development", async () => {
    const { aliceCookie, orgId } = await seedHumanOwnerAndAgentToken();
    const begin = async () =>
      (
        (await (
          await callStudio("/api/projects/oauth-proj/connections/oauth/slack/start", { cookie: aliceCookie, orgId, body: { ref: "sec_slack_fixture" } })
        ).json()) as {
          state: string;
        }
      ).state;

    for (const environment of ["production", "staging", undefined]) {
      const state = await begin();
      const prodEnv = { ...BASE_TEST_ENV, PX_ENVIRONMENT: environment } as StudioApiEnv;
      const refused = await callStudio(`/api/connections/oauth/slack/callback?state=${encodeURIComponent(state)}&code=studio_local_code_prod`, {
        method: "GET",
        cookie: aliceCookie,
        env: prodEnv,
      });
      expect(refused.status, String(environment)).toBe(400);
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("OAUTH_LOCAL_CODE_REFUSED");
    }
    const none = await envDb.prepare("SELECT COUNT(*) AS c FROM px_connections WHERE ref = ?").bind("sec_slack_fixture").first<{ c: number }>();
    expect(Number(none?.c ?? 0)).toBe(0);

    const state = await begin();
    const devEnv = { ...BASE_TEST_ENV, PX_ENVIRONMENT: "development" } as StudioApiEnv;
    const accepted = await callStudio(`/api/connections/oauth/slack/callback?state=${encodeURIComponent(state)}&code=studio_local_code_dev`, {
      method: "GET",
      cookie: aliceCookie,
      env: devEnv,
    });
    expect(accepted.status).toBe(200);
  });

  test("10. Story 11.10: a key hint shows the last 4 characters only of a value at least 12 long", () => {
    expect(computeSecretKeyHint("sk_live_abcdef_7788")).toBe("••••7788");
    expect(computeSecretKeyHint("  abcdefgh1234  ")).toBe("••••1234");
    expect(computeSecretKeyHint("abcdefg1234")).toBe("••••");
    expect(computeSecretKeyHint("pass")).toBe("••••");
    expect(computeSecretKeyHint("")).toBe("••••");
  });
});
