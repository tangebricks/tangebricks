// Story 8.11: Try your app's sample request. GET /api/projects/:project/sandbox/app/data/:entity forwards a read of one
// of the app's declared data tables to the project's running sandbox app and answers its JSON, secret columns blanked.
//
//   after a sandbox deploy      -> 200 { ok, table, rows, truncated }: one workspace's rows (the first by id, or ?workspaceId=)
//   a secret column             -> left out of every row (the Data Browser's rule: patterns + declared secret fields, any case)
//   more than 20 rows           -> the first 20, truncated: true
//   a table the app doesn't own -> 404 TABLE_NOT_FOUND, nothing forwarded
//   declared after the deploy   -> 409 SANDBOX_OUT_OF_DATE
//   an unreadable app answer    -> 502 SANDBOX_APP_UNREADABLE
//   before any sandbox deploy   -> 404 SANDBOX_NOT_FOUND
//   no session                  -> 401; another org's member -> refused
//   GET .../sandbox/app/data    -> the tables the route can read
// and the sandbox deploy itself: a second one while one runs is 409 SANDBOX_DEPLOY_RUNNING, and it runs under waitUntil.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import cp5DeployTokensSql from "../migrations/0003_cp5_deploy_tokens.sql?raw";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { app, ensureStudioD1Schema, getStudioSandboxPlatform, resetStudioDeployTestState } from "../src/index.ts";
import { sandboxSampleRows } from "../src/sandbox-sample.ts";
import type { StudioApiEnv } from "../src/index.ts";

const rawEnv = env as unknown as StudioApiEnv;
type StudioExecutionContext = NonNullable<Parameters<typeof app.fetch>[2]>;
const studioDb = rawEnv.STUDIO_DB as D1Like;

const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_TOKEN_KEK: "studio-cp5-test-master-kek-v1-256bit-key-material-0001",
  PX_TOKEN_KEK_VERSION: "1",
};

async function call(
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string>; ctx?: StudioExecutionContext } = {},
): Promise<{ status: number; text: string; body: Record<string, any> }> {
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let rawBody: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    rawBody = JSON.stringify(options.body);
  }
  const res = await app.fetch(
    new Request(`https://example.test${path}`, { method: rawBody !== undefined ? "POST" : "GET", headers, body: rawBody }),
    TEST_ENV,
    options.ctx,
  );
  const text = await res.text();
  let body: Record<string, any> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, any>) : {};
  } catch {
    body = {};
  }
  return { status: res.status, text, body };
}

let counter = 0;

async function owner(label: string): Promise<{ token: string; orgId: string }> {
  counter += 1;
  const tag = `${counter}-${crypto.randomUUID().slice(0, 6)}`;
  const signup = await call("/api/auth/signup", {
    body: { email: `sample-${label}-${tag}@example.com`, password: "OwnerPassword123!", displayName: "Sample" },
  });
  expect(signup.status).toBe(201);
  const token = signup.body.token as string;
  const org = await call("/api/orgs", { token, body: { name: "Sample Org", slug: `sample-${tag}` } });
  return { token, orgId: org.body.id as string };
}

async function world(label: string) {
  const { token, orgId } = await owner(label);
  const project = `sbx-sample-${label}-${counter}`;
  expect((await call(`/api/orgs/${orgId}/projects`, { token, body: { project } })).status).toBe(201);
  const headers = { "x-org-id": orgId };
  const seeded = await call(`/api/projects/${project}/ops`, {
    token,
    headers,
    body: {
      ops: [
        { opId: "s-ent", type: "enable_brick", brickId: "dynamic-entities", config: {} },
        {
          opId: "s-keys",
          type: "add_entity",
          entity: {
            name: "keys",
            fields: [
              { name: "title", type: "text", required: true },
              { name: "api_key", type: "text" },
              { name: "stripe_secret", type: "text" },
              { name: "github_token", type: "text" },
              { name: "db_password", type: "text" },
              { name: "encrypted_note", type: "text" },
              { name: "private_key", type: "text" },
              { name: "client_secret", type: "text" },
            ],
          },
        },
      ],
    },
  });
  expect(seeded.status, seeded.text).toBe(200);
  return { project, orgId, token, headers };
}

beforeEach(async () => {
  resetStudioDeployTestState();
  await applyMigration(studioDb, studioAuthOrgsSql);
  await applyMigration(studioDb, studioSecretVaultSql);
  await applyMigration(studioDb, cp5DeployTokensSql);
  await applyMigration(studioDb, approvalsSql);
  await ensureStudioD1Schema(studioDb);
});

afterEach(() => {
  resetStudioDeployTestState();
});

describe("Story 8.11: Try your app's sample request reads the sandbox app", () => {
  it("answers one workspace's rows from the sandbox app, without any secret column, at most 20 of them", async () => {
    const w = await world("ok");
    const before = await call(`/api/projects/${w.project}/sandbox/app/data/keys`, { token: w.token, headers: w.headers });
    expect(before.status).toBe(404);
    expect(before.body.error.code).toBe("SANDBOX_NOT_FOUND");

    const deployed = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: w.headers, body: {} });
    expect(deployed.status, deployed.text).toBe(200);

    const empty = await call(`/api/projects/${w.project}/sandbox/app/data/keys`, { token: w.token, headers: w.headers });
    expect(empty.status, empty.text).toBe(200);
    expect(empty.body).toEqual({ ok: true, table: "ent_keys", rows: [], truncated: false });

    const secrets = {
      api_key: "sk_test_value",
      stripe_secret: "stripe-secret-value",
      github_token: "gh-token-value",
      db_password: "db-password-value",
      encrypted_note: "encrypted-value",
      private_key: "private-key-value",
      client_secret: "client-secret-value",
    };
    // ws-b's row is written first: the default workspace is the first by id, not the first written.
    const rows = [
      { id: "b1", workspace_id: "ws-b", title: "B only", ...secrets },
      ...Array.from({ length: 25 }, (_, i) => ({ id: `a${String(i).padStart(2, "0")}`, workspace_id: "ws-a", title: `A ${i}`, ...secrets })),
    ];
    const seed = await call(`/api/projects/${w.project}/environments/preview/data/seed`, {
      token: w.token,
      headers: w.headers,
      body: { rows: rows.map((values) => ({ table: "ent_keys", values })) },
    });
    expect(seed.status, seed.text).toBe(200);

    // The first workspace by id, capped at 20 rows, every secret column left out.
    const read = await call(`/api/projects/${w.project}/sandbox/app/data/keys`, { token: w.token, headers: w.headers });
    expect(read.status, read.text).toBe(200);
    expect(Object.keys(read.body).sort()).toEqual(["ok", "rows", "table", "truncated"]);
    expect(read.body.truncated).toBe(true);
    expect(read.body.rows).toHaveLength(20);
    for (const row of read.body.rows as Array<Record<string, unknown>>) {
      expect(row.workspace_id).toBe("ws-a");
      for (const column of Object.keys(secrets)) expect(row).not.toHaveProperty(column);
    }
    for (const value of Object.values(secrets)) expect(read.text).not.toContain(value);

    // Another workspace, named: only its rows.
    const other = await call(`/api/projects/${w.project}/sandbox/app/data/keys?workspaceId=ws-b`, { token: w.token, headers: w.headers });
    expect(other.status, other.text).toBe(200);
    expect(other.body).toMatchObject({ ok: true, table: "ent_keys", truncated: false });
    expect(other.body.rows).toEqual([expect.objectContaining({ id: "b1", workspace_id: "ws-b", title: "B only" })]);
    expect(other.text).not.toContain("client-secret-value");

    const badWorkspace = await call(`/api/projects/${w.project}/sandbox/app/data/keys?workspaceId=${encodeURIComponent("a b")}`, {
      token: w.token,
      headers: w.headers,
    });
    expect(badWorkspace.status).toBe(422);
  });

  it("drops secret columns by the Data Browser's rule in any case, and marks a read with more than 20 rows as truncated", () => {
    const row = {
      id: "r1",
      Title: "kept",
      API_Key: "x",
      Stripe_SECRET: "x",
      GitHub_Token: "x",
      Admin_Password: "x",
      Encrypted_Blob: "x",
      Private_Key: "x",
      CLIENT_SECRET: "x",
      Signing_Key: "x",
      notes: "kept",
    };
    const shaped = sandboxSampleRows([row], ["  signing_KEY "]);
    expect(shaped).toEqual({ rows: [{ id: "r1", Title: "kept", notes: "kept" }], truncated: false });
    expect(
      sandboxSampleRows(
        Array.from({ length: 20 }, () => ({ id: "x" })),
        [],
      ).truncated,
    ).toBe(false);
    const many = sandboxSampleRows(
      Array.from({ length: 21 }, (_, i) => ({ id: String(i) })),
      [],
    );
    expect(many.rows).toHaveLength(20);
    expect(many.truncated).toBe(true);
  });

  it("lists the tables it can read, says a table declared after the deploy needs a new deploy, and names an unreadable answer", async () => {
    const w = await world("stale");
    const listed = await call(`/api/projects/${w.project}/sandbox/app/data`, { token: w.token, headers: w.headers });
    expect(listed.status, listed.text).toBe(200);
    expect(listed.body).toEqual({ ok: true, tables: [{ entity: "keys", table: "ent_keys" }] });
    expect((await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: w.headers, body: {} })).status).toBe(200);

    const added = await call(`/api/projects/${w.project}/ops`, {
      token: w.token,
      headers: w.headers,
      body: { ops: [{ opId: "s-notes", type: "add_entity", entity: { name: "notes", fields: [{ name: "body", type: "text" }] } }] },
    });
    expect(added.status, added.text).toBe(200);
    const stale = await call(`/api/projects/${w.project}/sandbox/app/data/notes`, { token: w.token, headers: w.headers });
    expect(stale.status, stale.text).toBe(409);
    expect(stale.body.error.code).toBe("SANDBOX_OUT_OF_DATE");

    await call(`/api/projects/${w.project}/environments/preview/data/seed`, {
      token: w.token,
      headers: w.headers,
      body: { rows: [{ table: "ent_keys", values: { id: "k1", workspace_id: "ws", title: "One" } }] },
    });
    const platform = getStudioSandboxPlatform();
    const notJson = vi.spyOn(platform, "dispatchRequest").mockResolvedValueOnce(new Response("", { status: 200 }));
    const empty = await call(`/api/projects/${w.project}/sandbox/app/data/keys`, { token: w.token, headers: w.headers });
    expect(empty.status).toBe(502);
    expect(empty.body.error.code).toBe("SANDBOX_APP_UNREADABLE");
    notJson.mockRejectedValueOnce(new Error("boom"));
    const thrown = await call(`/api/projects/${w.project}/sandbox/app/data/keys`, { token: w.token, headers: w.headers });
    expect(thrown.status).toBe(502);
    expect(thrown.body.error.code).toBe("SANDBOX_APP_UNREADABLE");
    notJson.mockRestore();
  });

  it("refuses a table the app doesn't declare, a caller without a session and another org's member", async () => {
    const w = await world("refuse");
    expect((await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: w.headers, body: {} })).status).toBe(200);

    const undeclared = await call(`/api/projects/${w.project}/sandbox/app/data/users`, { token: w.token, headers: w.headers });
    expect(undeclared.status).toBe(404);
    expect(undeclared.body.error.code).toBe("TABLE_NOT_FOUND");

    const anonymous = await call(`/api/projects/${w.project}/sandbox/app/data/keys`);
    expect(anonymous.status).toBe(401);

    const stranger = await owner("stranger");
    const other = await call(`/api/projects/${w.project}/sandbox/app/data/keys`, { token: stranger.token, headers: { "x-org-id": stranger.orgId } });
    expect(other.status).toBeGreaterThanOrEqual(403);
    expect(other.text).not.toContain("ent_keys");
  });
});

describe("Story 8.11: the sandbox deploy Try your app starts", () => {
  it("refuses a second deploy while one started less than 2 minutes ago is running; an older running one does not block", async () => {
    const w = await world("running");
    const insert = (deployId: string, startedAt: string) =>
      studioDb
        .prepare("INSERT INTO sandbox_deploys (deploy_id, project_id, sandbox_id, env_name, status, started_at) VALUES (?, ?, ?, 'preview', 'running', ?)")
        .bind(deployId, w.project, "sbx-x", startedAt)
        .run();
    await insert("sbxdep_00000000-0000-7000-8000-000000000001", new Date(Date.now() - 10_000).toISOString());
    const refused = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: w.headers, body: {} });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.error.code).toBe("SANDBOX_DEPLOY_RUNNING");

    await studioDb
      .prepare("UPDATE sandbox_deploys SET started_at = ? WHERE project_id = ?")
      .bind(new Date(Date.now() - 180_000).toISOString(), w.project)
      .run();
    const allowed = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: w.headers, body: {} });
    expect(allowed.status, allowed.text).toBe(200);
  });

  it("hands the deploy to waitUntil (so a closed connection does not cut it short) and still answers with its outcome", async () => {
    const w = await world("wait");
    const kept: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void kept.push(p), passThroughOnException: () => {}, props: {} } as unknown as StudioExecutionContext;
    const deployed = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: w.headers, body: {}, ctx });
    expect(deployed.status, deployed.text).toBe(200);
    expect(kept).toHaveLength(1);
    await Promise.all(kept);
    const read = await call(`/api/projects/${w.project}/sandbox`, { token: w.token, headers: w.headers });
    expect(read.body.lastDeploy).toMatchObject({ deployId: deployed.body.deployId, status: "succeeded" });
  });
});
