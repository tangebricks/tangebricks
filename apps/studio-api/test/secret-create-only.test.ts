// Story 10.4: POST /secrets with createOnly seals a new handle and never overwrites one in use (409
// SECRET_HANDLE_IN_USE, nothing written). A create-only seal leaves the app's pending connection requests open; the
// commit that binds it resolves them.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { ensurePxConnectionsTable } from "@tangebricks/runtime";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import { app as studioApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";

const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;
// px_connections lives in STUDIO_DB: Studio reads no other database (story 11.25).
const envDb = studioDb;

const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_CONN_KEY: "studio-test-create-only-conn-key-2026",
};

async function call(
  path: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: Record<string, any> }> {
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let rawBody: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    rawBody = JSON.stringify(options.body);
  }
  const res = await studioApp.fetch(
    new Request(`https://example.test${path}`, { method: options.method ?? (rawBody !== undefined ? "POST" : "GET"), headers, body: rawBody }),
    TEST_ENV,
  );
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

let counter = 0;
async function world(): Promise<{ project: string; orgId: string; token: string }> {
  counter += 1;
  const suffix = `${counter}-${crypto.randomUUID().slice(0, 6)}`;
  const signUp = await call("/api/auth/signup", { body: { email: `owner-${suffix}@example.com`, password: "OwnerPassword123!", displayName: "Owner" } });
  expect(signUp.status).toBe(201);
  const token = signUp.body.token as string;
  const org = await call("/api/orgs", { token, body: { name: "Create-only Org", slug: `create-only-${suffix}` } });
  const orgId = org.body.id as string;
  const project = `seal-${suffix}`;
  expect((await call(`/api/orgs/${orgId}/projects`, { token, body: { project } })).status).toBe(201);
  const seeded = await call(`/api/projects/${project}/ops`, {
    token,
    headers: { "x-org-id": orgId },
    body: { ops: [{ opId: "s-auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } }] },
  });
  expect(seeded.status, JSON.stringify(seeded.body)).toBe(200);
  return { project, orgId, token };
}

const seal = (w: { project: string; orgId: string; token: string }, ref: string, value: string, extra: Record<string, unknown> = {}) =>
  call(`/api/projects/${w.project}/secrets`, {
    token: w.token,
    headers: { "x-org-id": w.orgId },
    body: { ref, kind: "brick_secret", label: "Client id", appOrBrick: "core-auth", value, ...extra },
  });

async function vaultHint(project: string, ref: string): Promise<string | null> {
  const row = await studioDb
    .prepare("SELECT key_hint FROM studio_secret_vault WHERE project_id = ? AND ref = ?")
    .bind(project, ref)
    .first<{ key_hint: string }>();
  return row?.key_hint ?? null;
}

async function requestStatus(project: string): Promise<string | null> {
  const row = await studioDb
    .prepare("SELECT status FROM studio_connection_requests WHERE project_id = ? AND app = 'core-auth'")
    .bind(project)
    .first<{ status: string }>();
  return row?.status ?? null;
}

beforeEach(async () => {
  await applyMigration(studioDb, studioAuthOrgsSql);
  await applyMigration(studioDb, studioSecretVaultSql);
  await ensurePxConnectionsTable(envDb);
});

describe("POST /secrets createOnly (story 10.4)", () => {
  it("seals a new handle, and refuses an existing one with 409 SECRET_HANDLE_IN_USE without touching it", async () => {
    const w = await world();
    const first = await seal(w, "sec_core_auth_client_key", "first_value_1111", { createOnly: true });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(await vaultHint(w.project, "sec_core_auth_client_key")).toBe("••••1111");

    const again = await seal(w, "sec_core_auth_client_key", "second_value_2222", { createOnly: true });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("SECRET_HANDLE_IN_USE");
    expect(await vaultHint(w.project, "sec_core_auth_client_key")).toBe("••••1111");
    const conn = await envDb
      .prepare("SELECT COUNT(*) AS n FROM px_connections WHERE ref = ? AND project_id = ?")
      .bind("sec_core_auth_client_key", w.project)
      .first<{ n: number }>();
    expect(Number(conn?.n ?? 0)).toBe(1);

    // Without createOnly the route still upserts, as Connections' rotate does.
    const rotated = await seal(w, "sec_core_auth_client_key", "third_value_3333");
    expect(rotated.status).toBe(200);
    expect(await vaultHint(w.project, "sec_core_auth_client_key")).toBe("••••3333");
  });

  it("refuses a handle a Connections key holds", async () => {
    const w = await world();
    const connected = await call(`/api/projects/${w.project}/connections`, {
      token: w.token,
      headers: { "x-org-id": w.orgId },
      body: { ref: "sec_resend_key", app: "resend", authType: "apiKey", label: "Resend", value: "re_test_value_4444" },
    });
    expect(connected.status, JSON.stringify(connected.body)).toBe(200);
    const res = await seal(w, "sec_resend_key", "other_value_5555", { createOnly: true });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("SECRET_HANDLE_IN_USE");
  });

  it("leaves the app's pending connection request open until the commit that binds the handle", async () => {
    const w = await world();
    const asked = await call(`/api/projects/${w.project}/connections/requests`, {
      token: w.token,
      headers: { "x-org-id": w.orgId },
      body: { app: "core-auth", reason: "Sign in with GitHub", scopes: [], suggestedRef: "sec_core_auth_client_key" },
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(await requestStatus(w.project)).toBe("pending_user_consent");

    expect((await seal(w, "sec_core_auth_client_key", "sealed_value_6666", { createOnly: true })).status).toBe(200);
    expect(await requestStatus(w.project)).toBe("pending_user_consent");

    const bound = await call(`/api/projects/${w.project}/ops`, {
      token: w.token,
      headers: { "x-org-id": w.orgId },
      body: {
        ops: [
          { opId: "b-1", type: "bind_secret_ref", targetKind: "brick", targetId: "core-auth", secretName: "GITHUB_CLIENT_ID", ref: "sec_core_auth_client_key" },
        ],
      },
    });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);
    expect(await requestStatus(w.project)).toBe("connected");
  });
});
