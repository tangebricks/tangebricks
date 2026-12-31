// Story 14.27: saving a new value for a secret or a connection replaces the credential and keeps the rest (its workspace,
// environment, scopes, auth type and header settings) unless the request names it; and every deploy and Studio run gets
// only the secrets saved for its environment, saying which one it did not get.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like, Executor } from "@tangebricks/sdk";
import { leftOutNote, resolveCaseAConnection, unsealConnectionCredentials, upsertSealedConnection } from "@tangebricks/runtime";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { app as studioApp, createStudioApiApp } from "../src/index.ts";
import { giveOAuthClient } from "./oauth-client.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { ensureStudioD1Schema } from "../src/blueprint-do.ts";
import { secretsForUpload } from "../src/deploy/upload-secrets.ts";
import { matchSecretsFor, planWithSecretScopes, secretServes, secretsLeftOutOfRun } from "../src/secret-scope.ts";
import { readHeldSecret, singleValueOf, writeSecret } from "../src/secret-writes.ts";
import { decryptSecretValue } from "../src/secrets-vault.ts";
import { placeholderExecutors } from "./placeholder-executors.ts";
import { seedPreviewWorkspace } from "./preview-workspace-seed.ts";

const rawEnv = env as unknown as StudioApiEnv;
const db = rawEnv.STUDIO_DB as D1Like;
const CONN_KEY = "studio-test-rotation-conn-key-2026";
const VAULT_KEY = "studio-test-aes-gcm-256-vault-master-key-99887766";
const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: VAULT_KEY,
  PX_CONN_KEY: CONN_KEY,
  PX_TOKEN_KEK: "studio-cp5-test-master-kek-v1-256bit-key-material-0001",
  PX_TOKEN_KEK_VERSION: "1",
};

type World = { project: string; orgId: string; token: string };
type Answer = { status: number; text: string; body: Record<string, any> };

async function call(path: string, options: { method?: string; token?: string; orgId?: string; body?: unknown; env?: StudioApiEnv } = {}): Promise<Answer> {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.orgId) headers.set("x-org-id", options.orgId);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const res = await studioApp.fetch(
    new Request(`https://example.test${path}`, {
      method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    }),
    options.env ?? TEST_ENV,
  );
  const text = await res.text();
  let body: Record<string, any> = {};
  try {
    body = JSON.parse(text) as Record<string, any>;
  } catch {
    // not JSON
  }
  return { status: res.status, text, body };
}

let counter = 0;
async function world(options: { deployable?: boolean } = {}): Promise<World> {
  counter += 1;
  const suffix = `${counter}-${crypto.randomUUID().slice(0, 6)}`;
  const signUp = await call("/api/auth/signup", { body: { email: `rot-${suffix}@example.com`, password: "OwnerPassword123!", displayName: "Owner" } });
  expect(signUp.status, signUp.text).toBe(201);
  const token = signUp.body.token as string;
  const orgId = (await call("/api/orgs", { token, body: { name: "Rotation Org", slug: `rot-${suffix}` } })).body.id as string;
  await giveOAuthClient(TEST_ENV, orgId);
  const project = `rot-${suffix}`;
  expect((await call(`/api/orgs/${orgId}/projects`, { token, body: { project } })).status).toBe(201);
  if (options.deployable) {
    const saved = await call(`/api/orgs/${orgId}/cloudflare-tokens/verify-and-save`, {
      token,
      body: { token: "cf_scoped_valid_token_story53_least_privilege", projectId: project },
    });
    expect(saved.status, saved.text).toBe(201);
  }
  const w = { project, orgId, token };
  await ops(w, [
    { type: "enable_brick", brickId: "multi-workspace", config: {} },
    { type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
  ]);
  return w;
}

async function ops(w: World, list: Array<Record<string, unknown>>) {
  const res = await call(`/api/projects/${w.project}/ops`, { ...w, body: { ops: list.map((op, i) => ({ opId: `op-${i}-${crypto.randomUUID()}`, ...op })) } });
  expect(res.status, res.text).toBe(200);
}

const at = (w: World, path: string, body: unknown = {}) => call(`/api/projects/${w.project}/${path}`, { ...w, body });
const save = (w: World, ref: string, value: string, extra: Record<string, unknown> = {}) => at(w, "secrets", { ref, label: "Saved key", value, ...extra });

const held = (w: World, ref: string) =>
  db.prepare("SELECT * FROM px_connections WHERE project_id = ? AND ref = ?").bind(w.project, ref).first<Record<string, any>>();
const credentials = async (w: World, ref: string) => {
  const row = await held(w, ref);
  return unsealConnectionCredentials(row!.ciphertext_b64, row!.iv_b64, CONN_KEY);
};
const vault = (w: World, ref: string) =>
  db.prepare("SELECT * FROM studio_secret_vault WHERE project_id = ? AND ref = ?").bind(w.project, ref).first<Record<string, any>>();
const vaultValue = async (w: World, ref: string) => {
  const row = await vault(w, ref);
  return decryptSecretValue(row!.ciphertext_b64, row!.iv_b64, VAULT_KEY);
};
const audits = async (w: World, action: string) =>
  (
    await db
      .prepare("SELECT status, org_id, details_json FROM studio_audit_logs WHERE project_id = ? AND action = ? ORDER BY created_at, rowid")
      .bind(w.project, action)
      .all<{ status: string; org_id: string; details_json: string }>()
  ).results!.map((r) => ({ status: r.status, orgId: r.org_id, details: JSON.parse(r.details_json) as Record<string, any> }));

/** A connection limited to one workspace, as POST connections stores it. */
async function bound(w: World, ref: string, extra: Partial<Parameters<typeof upsertSealedConnection>[1]> = {}) {
  await ensureStudioD1Schema(db);
  await upsertSealedConnection(
    db,
    {
      ref,
      projectId: w.project,
      envName: "production",
      workspaceId: "ws_one",
      app: "slack",
      authType: "bearer",
      label: "Slack of one workspace",
      scopes: ["chat:write"],
      credentials: { accessToken: "old_value_000000", token: "old_value_000000", headerName: "X-Api-Key" },
      ...extra,
    },
    CONN_KEY,
  );
}
const resolve = (w: World, ref: string, workspaceId: string) => resolveCaseAConnection(ref, { db, connKey: CONN_KEY, projectId: w.project, workspaceId });

beforeEach(async () => {
  await ensureStudioD1Schema(db);
  await applyMigration(db, approvalsSql);
});

describe("a new value keeps what the connection is", () => {
  it("POST secrets keeps the workspace, environment, scopes, auth type and header settings", async () => {
    const w = await world();
    await bound(w, "sec_slack_one");
    const res = await save(w, "sec_slack_one", "new_value_111111");
    expect(res.status, res.text).toBe(200);
    expect(await held(w, "sec_slack_one")).toMatchObject({
      workspace_id: "ws_one",
      env_name: "production",
      auth_type: "bearer",
      app: "slack",
      scopes_json: '["chat:write"]',
    });
    expect(await credentials(w, "sec_slack_one")).toMatchObject({ accessToken: "new_value_111111", token: "new_value_111111", headerName: "X-Api-Key" });
    expect(res.body.secret).toMatchObject({ envScope: "production", appOrBrick: "slack" });
    expect(await resolve(w, "sec_slack_one", "ws_one")).toMatchObject({ accessToken: "new_value_111111" });
    await expect(resolve(w, "sec_slack_one", "ws_two")).rejects.toThrow(/was not found/);
  });

  it("POST secrets without envScope keeps the stored one; a named one changes it and the audit row says so", async () => {
    const w = await world();
    expect((await save(w, "sec_pay_key", "first_value_1111", { envScope: "production", kind: "webhook_secret", appOrBrick: "payments" })).status).toBe(200);
    expect((await save(w, "sec_pay_key", "second_value_2222")).status).toBe(200);
    expect(await vault(w, "sec_pay_key")).toMatchObject({ env_scope: "production", kind: "webhook_secret", app_or_brick: "payments" });
    expect(await held(w, "sec_pay_key")).toMatchObject({ env_name: "production" });
    expect(await credentials(w, "sec_pay_key")).toMatchObject({ webhookSecret: "second_value_2222", signingSecret: "second_value_2222" });
    expect((await save(w, "sec_pay_key", "third_value_3333", { envScope: "all" })).status).toBe(200);
    expect(await vault(w, "sec_pay_key")).toMatchObject({ env_scope: "all" });
    const rows = await audits(w, "secret.upsert");
    expect(rows[1]!.details.changed).toBeUndefined();
    expect(rows[2]!.details).toMatchObject({ envScope: "all", workspaceId: "default", changed: { envScope: { from: "production", to: "all" } } });
  });
});

describe("one value for a connection it can't stand for", () => {
  const stays = async (w: World, ref: string, res: Answer, code: string, field: string) => {
    expect(res.status, res.text).toBe(409);
    expect(res.body.error.code).toBe(code);
    expect((await credentials(w, ref))[field]).toBe("old_value_000000");
    expect(await vault(w, ref)).toBeNull();
  };

  it("a signed-in connection is refused with a clear answer, on both routes, and keeps working", async () => {
    const w = await world();
    const credentialsNow = { accessToken: "old_value_000000", refreshToken: "refresh_value_000000" };
    await bound(w, "sec_oauth", { authType: "oauth2", credentials: credentialsNow });
    await stays(w, "sec_oauth", await save(w, "sec_oauth", "plain_key_1111"), "CONNECTION_USES_SIGN_IN", "accessToken");
    await stays(
      w,
      "sec_oauth",
      await at(w, "connections", { ref: "sec_oauth", app: "slack", value: "plain_key_1111" }),
      "CONNECTION_USES_SIGN_IN",
      "accessToken",
    );
    expect((await audits(w, "secret.upsert"))[0]).toMatchObject({ status: "validation_failed", details: { code: "CONNECTION_USES_SIGN_IN" } });
  });

  it("a user name and password, or a key pair, is refused and keeps working", async () => {
    const w = await world();
    await bound(w, "sec_basic", { authType: "basic", credentials: { username: "someone", password: "old_value_000000" } });
    await stays(w, "sec_basic", await save(w, "sec_basic", "plain_key_2222"), "CONNECTION_HAS_SEVERAL_VALUES", "password");
    await bound(w, "sec_pair", { authType: "apiKey", credentials: { apiKey: "old_value_000000", secret: "other_value_000000" } });
    await stays(w, "sec_pair", await save(w, "sec_pair", "plain_key_3333"), "CONNECTION_HAS_SEVERAL_VALUES", "apiKey");
    const empty = await at(w, "connections", { ref: "sec_pair", app: "slack" });
    expect([empty.status, empty.body.error.code]).toEqual([422, "CREDENTIAL_REQUIRED"]);
    expect((await credentials(w, "sec_pair")).secret).toBe("other_value_000000");
  });
});

describe("the connection routes", () => {
  it("POST connections keeps what the request leaves out; a named workspace changes it and the audit row says so", async () => {
    const w = await world();
    await bound(w, "sec_slack_two");
    const res = await at(w, "connections", { ref: "sec_slack_two", app: "slack", value: "new_value_222222" });
    expect(res.status, res.text).toBe(200);
    expect(await held(w, "sec_slack_two")).toMatchObject({
      workspace_id: "ws_one",
      env_name: "production",
      auth_type: "bearer",
      label: "Slack of one workspace",
      scopes_json: '["chat:write"]',
    });
    expect(await credentials(w, "sec_slack_two")).toMatchObject({ accessToken: "new_value_222222", headerName: "X-Api-Key" });
    const shared = await at(w, "connections", { ref: "sec_slack_two", app: "slack", value: "new_value_333333", workspaceId: "default" });
    expect(shared.status, shared.text).toBe(200);
    const rows = await audits(w, "connection.upsert");
    expect(rows[0]!.details.changed).toBeUndefined();
    expect(rows[1]!.details.changed).toEqual({ workspaceId: { from: "ws_one", to: "default" } });
  });

  it("the value deploys get follows a new value saved through either connection route", async () => {
    const w = await world();
    expect((await save(w, "sec_mail_key", "first_value_1111", { envScope: "production" })).status).toBe(200);
    expect((await at(w, "connections", { ref: "sec_mail_key", app: "custom", value: "second_value_2222" })).status).toBe(200);
    expect(await vaultValue(w, "sec_mail_key")).toBe("second_value_2222");
    expect(await vault(w, "sec_mail_key")).toMatchObject({ env_scope: "production", key_hint: "••••2222" });
    const again = await at(w, "connections/sec_mail_key/reauthorize", { value: "third_value_3333" });
    expect(again.status, again.text).toBe(200);
    expect(await vaultValue(w, "sec_mail_key")).toBe("third_value_3333");
    const pair = await at(w, "connections", { ref: "sec_mail_key", app: "custom", credentials: { username: "u", password: "p" } });
    expect([pair.status, pair.body.error.code]).toEqual([409, "SECRET_NEEDS_ONE_VALUE"]);
    expect(await vaultValue(w, "sec_mail_key")).toBe("third_value_3333");
  });

  it("starting a sign-in again keeps the connection's workspace, environment and label", async () => {
    const w = await world();
    await bound(w, "sec_slack_oauth", { authType: "oauth2", credentials: { accessToken: "old_value_000000", refreshToken: "refresh_value_000000" } });
    const started = await at(w, "connections/oauth/slack/start", { ref: "sec_slack_oauth" });
    expect(started.status, started.text).toBe(200);
    const row = await db.prepare("SELECT workspace_id, env_scope, label FROM studio_oauth_states WHERE state = ?").bind(started.body.state).first();
    expect(row).toEqual({ workspace_id: "ws_one", env_scope: "production", label: "Slack of one workspace" });
  });
});

describe("nothing is reported as done that was not", () => {
  /** A Studio whose blueprint store refuses every write. */
  const refusingWrites = (): StudioApiEnv => {
    const real = TEST_ENV.BLUEPRINT_DO!;
    return {
      ...TEST_ENV,
      BLUEPRINT_DO: {
        idFromName: (name: string) => real.idFromName(name),
        get: (id: never) => {
          const stub = real.get(id);
          return {
            fetch: (input: string, init?: RequestInit) =>
              String(input).includes("/ops")
                ? Promise.resolve(Response.json({ error: { code: "NO", message: "The store is busy." } }, { status: 500 }))
                : stub.fetch(input, init),
          };
        },
      },
    } as unknown as StudioApiEnv;
  };

  it("a saved secret that could not be bound is answered as an error that says it is saved", async () => {
    const w = await world();
    const bindTarget = { targetKind: "brick", targetId: "core-auth", secretName: "GITHUB_CLIENT_ID" };
    for (const [path, body] of [
      ["secrets", { ref: "sec_bind_a", label: "A", value: "value_aaaaaaaa" }],
      ["connections", { ref: "sec_bind_b", app: "custom", value: "value_bbbbbbbb" }],
    ] as const) {
      const res = await call(`/api/projects/${w.project}/${path}`, { ...w, body: { ...body, bindTarget }, env: refusingWrites() });
      expect(res.status, res.text).toBe(502);
      expect(res.body.error).toMatchObject({ code: "SECRET_SAVED_NOT_BOUND" });
      expect(res.body.error.message).toContain("The store is busy.");
      expect(await held(w, body.ref)).not.toBeNull();
    }
    expect((await audits(w, "secret.bind")).map((r) => r.status)).toEqual(["failed", "failed"]);
  });

  it("a secret that could not be unbound is not deleted; a delete that works leaves no row", async () => {
    const w = await world();
    expect((await save(w, "sec_gone", "value_cccccccc")).status).toBe(200);
    await ops(w, [{ type: "bind_secret_ref", targetKind: "brick", targetId: "core-auth", secretName: "GITHUB_CLIENT_ID", ref: "sec_gone" }]);
    const path = `/api/projects/${w.project}/secrets/sec_gone?unbind=true`;
    const failed = await call(path, { ...w, method: "DELETE", env: refusingWrites() });
    expect([failed.status, failed.body.error?.code]).toEqual([502, "SECRET_NOT_UNBOUND"]);
    expect(await vaultValue(w, "sec_gone")).toBe("value_cccccccc");
    expect((await call(path, { ...w, method: "DELETE" })).status).toBe(200);
    expect([await vault(w, "sec_gone"), await held(w, "sec_gone")]).toEqual([null, null]);
  });

  it("a refused delete is in the audit log, in the project's own organization, short for someone outside it", async () => {
    const w = await world();
    const other = await world();
    const res = await call(`/api/projects/${w.project}/secrets/sec_any`, { token: other.token, orgId: other.orgId, method: "DELETE" });
    expect([403, 404]).toContain(res.status);
    const rows = await audits(w, "secret.delete");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "forbidden", orgId: w.orgId });
    expect(rows[0]!.details).toEqual({ code: "FORBIDDEN_ORG", outsider: true });
  });

  it("two saves of one ref at the same moment never mix: the rows agree, and the one not saved says so", async () => {
    const w = await world();
    await bound(w, "sec_race");
    const [a, b] = await Promise.all([
      save(w, "sec_race", "value_from_secrets"),
      at(w, "connections", { ref: "sec_race", app: "slack", value: "value_from_connect", workspaceId: "default" }),
    ]);
    for (const res of [a, b]) if (res.status !== 200) expect([res.status, res.body.error.code]).toEqual([409, "SECRET_CHANGED_MEANWHILE"]);
    expect([a.status, b.status]).toContain(200);
    const value = (await credentials(w, "sec_race")).accessToken;
    if (await vault(w, "sec_race")) expect(await vaultValue(w, "sec_race")).toBe(value);
    if (b.status === 200) expect((await held(w, "sec_race"))!.workspace_id).toBe("default");
  });
});

describe("a deploy gets only the secrets saved for its environment", () => {
  const NAME = "GITHUB_CLIENT_SECRET";
  const REQUIRED = "BETTER_AUTH_SECRET";

  it("a production secret stays out of the preview plan and deploy, and the plan says so", async () => {
    const w = await world({ deployable: true });
    expect((await save(w, "sec_auth_prod", "production_value_1111", { kind: "brick_secret", label: REQUIRED, envScope: "production" })).status).toBe(200);
    await ops(w, [{ type: "bind_secret_ref", targetKind: "brick", targetId: "core-auth", secretName: REQUIRED, ref: "sec_auth_prod" }]);
    const plan = await at(w, "environments/preview/plan");
    expect(plan.status, plan.text).toBe(200);
    const entry = plan.body.secrets.find((s: { name: string }) => s.name === REQUIRED);
    expect(entry).toMatchObject({ status: "missing", savedFor: "production" });
    const deploy = await at(w, "environments/preview/deploy");
    expect(deploy.status).toBe(422);
    expect(deploy.body.error).toMatchObject({ code: "MISSING_REQUIRED_SECRETS" });
    expect(deploy.body.error.message).toMatch(/BETTER_AUTH_SECRET.*sec_auth_prod.*production/);
  });

  it("an optional production secret is left out of preview by name, and present for production", async () => {
    const w = await world({ deployable: true });
    expect((await save(w, "sec_gh_prod", "production_value_2222", { kind: "brick_secret", label: NAME, envScope: "production" })).status).toBe(200);
    const status = async (envName: string) =>
      (await at(w, `environments/${envName}/plan`)).body.secrets.find((s: { name: string }) => s.name === NAME) as Record<string, unknown>;
    expect(await status("preview")).toMatchObject({ status: "optional_missing", savedFor: "production" });
    expect(await status("production")).toMatchObject({ status: "present" });
  });

  it("a sandbox deploy leaves a production secret out and names it", async () => {
    const w = await world();
    expect((await save(w, "sec_only_prod", "production_value_3333", { envScope: "production" })).status).toBe(200);
    expect((await save(w, "sec_every_env", "shared_value_4444")).status).toBe(200);
    const res = await at(w, "sandbox/deploy");
    expect(res.status, res.text).toBe(200);
    const handed = JSON.stringify(res.body.deployment);
    expect(handed).toContain("sec_every_env");
    expect(handed).not.toContain("sec_only_prod");
    expect(res.body.secretsLeftOut).toEqual([{ ref: "sec_only_prod", savedFor: "production" }]);
  });

  it("a new value for a production secret keeps it out of preview", async () => {
    const w = await world({ deployable: true });
    const extra = { kind: "brick_secret", label: NAME };
    expect((await save(w, "sec_gh_twice", "production_value_5555", { ...extra, envScope: "production" })).status).toBe(200);
    expect((await save(w, "sec_gh_twice", "production_value_6666", extra)).status).toBe(200);
    const plan = await at(w, "environments/preview/plan");
    expect(plan.body.secrets.find((s: { name: string }) => s.name === NAME)).toMatchObject({ status: "optional_missing", savedFor: "production" });
  });

  it("a run inside Studio gets no production connection; a production run and a host with one environment do", async () => {
    const w = await world();
    await bound(w, "sec_prod_conn", { workspaceId: "default" });
    const base = { db, connKey: CONN_KEY, projectId: w.project, workspaceId: "ws_one" };
    await expect(resolveCaseAConnection("sec_prod_conn", { ...base, envName: "preview", separateProduction: true })).rejects.toThrow(/production only/);
    await expect(resolveCaseAConnection({ app: "slack" }, { ...base, envName: "preview", separateProduction: true })).rejects.toThrow(/was not found/);
    expect(await resolveCaseAConnection("sec_prod_conn", { ...base, envName: "production", separateProduction: true })).toBeTruthy();
    expect(await resolveCaseAConnection("sec_prod_conn", { ...base, envName: "preview" })).toBeTruthy();
  });

  it("an environment Studio does not know is refused when a secret is saved", async () => {
    const w = await world();
    const res = await save(w, "sec_scope", "value_dddddddd", { envScope: "staging" });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toContain("all, preview, production, sandbox");
  });
});

describe("a change made meanwhile is never undone", () => {
  const expired = { accessToken: "old_value_000000", refreshToken: "refresh_value_000000", tokenUrl: "https://provider.test/token" };
  const refresh = (w: World, ref: string, meanwhile: () => Promise<unknown>) =>
    resolveCaseAConnection(ref, {
      db,
      connKey: CONN_KEY,
      projectId: w.project,
      workspaceId: "ws_two",
      oauthFetcher: async () => {
        await meanwhile();
        return Response.json({ access_token: "refreshed_value_1111", expires_in: 3600 });
      },
    });

  it("a token refresh leaves a connection saved or deleted during it as it is", async () => {
    const w = await world();
    const shared = { workspaceId: "default", envName: "preview", authType: "oauth2", credentials: expired, expiresAt: 1 };
    await bound(w, "sec_refresh", shared);
    await expect(refresh(w, "sec_refresh", () => bound(w, "sec_refresh"))).rejects.toThrow(/was not found/);
    expect(await held(w, "sec_refresh")).toMatchObject({ workspace_id: "ws_one", env_name: "production", auth_type: "bearer" });
    expect((await credentials(w, "sec_refresh")).accessToken).toBe("old_value_000000");
    await bound(w, "sec_refresh_gone", shared);
    const gone = () => db.prepare("DELETE FROM px_connections WHERE project_id = ? AND ref = 'sec_refresh_gone'").bind(w.project).run();
    await expect(refresh(w, "sec_refresh_gone", gone)).rejects.toThrow(/was not found/);
    expect(await held(w, "sec_refresh_gone")).toBeNull();
    await bound(w, "sec_refresh_ok", shared);
    expect(await refresh(w, "sec_refresh_ok", async () => {})).toMatchObject({ accessToken: "refreshed_value_1111" });
  });

  it("a save made from an older read writes nothing", async () => {
    const w = await world();
    await bound(w, "sec_guard");
    const seen = await readHeldSecret(db, w.project, "sec_guard");
    await bound(w, "sec_guard", { workspaceId: "ws_two" });
    const write = {
      ref: "sec_guard",
      app: "slack",
      authType: "bearer",
      label: "x",
      envScope: "all",
      workspaceId: "ws_one",
      scopes: [],
      credentials: { accessToken: "late_value_2222" },
      vault: { kind: "api_key" as const, value: "late_value_2222", label: "x", app: "slack" },
    };
    const nowIso = new Date().toISOString();
    expect(await writeSecret({ env: TEST_ENV, project: w.project, orgId: w.orgId, userId: "u", held: seen, write, nowIso })).toEqual({ ok: false });
    expect(await held(w, "sec_guard")).toMatchObject({ workspace_id: "ws_two" });
    expect(await vault(w, "sec_guard")).toBeNull();
  });

  const LOCAL = { ...TEST_ENV, PX_ENVIRONMENT: "test" };
  const finish = (w: World, state: string) =>
    call(`/api/connections/oauth/slack/callback?state=${encodeURIComponent(state)}&code=studio_local_code_1`, { token: w.token, env: LOCAL });

  it("a sign-in saves the connection it started from, and is refused when that changed", async () => {
    const w = await world();
    await bound(w, "sec_signin", { authType: "oauth2", credentials: expired, scopes: ["custom:one"] });
    const first = await at(w, "connections/oauth/slack/start", { ref: "sec_signin" });
    expect(first.body.scopes).toEqual(["custom:one"]);
    const done = await finish(w, first.body.state);
    expect(done.status, done.text).toBe(200);
    expect(await held(w, "sec_signin")).toMatchObject({ workspace_id: "ws_one", env_name: "production", auth_type: "oauth2" });
    const second = await at(w, "connections/sec_signin/reauthorize");
    expect(second.status, second.text).toBe(200);
    await bound(w, "sec_signin", { workspaceId: "ws_two" });
    const late = await finish(w, second.body.state);
    expect([late.status, late.body.error?.code]).toEqual([409, "SECRET_CHANGED_MEANWHILE"]);
    expect(await held(w, "sec_signin")).toMatchObject({ workspace_id: "ws_two", auth_type: "bearer" });
  });

  it("a ref deploys use can't become a sign-in, and an unknown environment is refused at the start", async () => {
    const w = await world();
    expect((await save(w, "sec_deployed", "value_eeeeeeee")).status).toBe(200);
    const res = await at(w, "connections/oauth/slack/start", { ref: "sec_deployed" });
    expect([res.status, res.body.error.code]).toEqual([409, "SECRET_NEEDS_ONE_VALUE"]);
    const odd = await at(w, "connections/oauth/slack/start", { ref: "sec_new_one", envScope: "staging" });
    expect(odd.status).toBe(422);
    const spelled = await at(w, "connections/oauth/slack/start", { ref: "sec_new_one", envScope: "Production" });
    expect((await finish(w, spelled.body.state)).status).toBe(200);
    expect(await held(w, "sec_new_one")).toMatchObject({ env_name: "production" });
  });
});

describe("a secret saved again while a deploy runs", () => {
  it("for Preview only goes to Production with a promotion, not with a direct deploy", async () => {
    const w = await world();
    const upload = (promoted: boolean) => secretsForUpload(TEST_ENV, w.project, "production", { API_KEY: "sealed:sec_again" }, promoted);
    expect((await save(w, "sec_again", "value_11111111")).status).toBe(200);
    expect(await upload(false)).toEqual({ API_KEY: "value_11111111" });
    await db.prepare("UPDATE studio_secret_vault SET env_scope = 'preview' WHERE project_id = ?").bind(w.project).run();
    await expect(upload(false)).rejects.toThrow(/saved for preview only while this deploy ran/);
    expect(await upload(true)).toEqual({ API_KEY: "value_11111111" });
  });
});

describe("spellings and old rows", () => {
  it("a production scope saved with another spelling is production's", async () => {
    const w = await world();
    expect((await save(w, "sec_spelled", "value_ffffffff", { envScope: "production" })).status).toBe(200);
    await db.prepare("UPDATE studio_secret_vault SET env_scope = ' Production' WHERE project_id = ?").bind(w.project).run();
    await db.prepare("UPDATE px_connections SET env_name = 'preview' WHERE project_id = ?").bind(w.project).run();
    expect(secretServes(" Production", "preview")).toBe(false);
    expect((await save(w, "sec_spelled", "value_gggggggg")).status).toBe(200);
    expect(await vault(w, "sec_spelled")).toMatchObject({ env_scope: "production" });
    expect(await held(w, "sec_spelled")).toMatchObject({ env_name: "production" });
  });

  it("another spelling of the auth type, and reauthorizing with one value, are refused alike", async () => {
    const w = await world();
    await bound(w, "sec_dash", { authType: "api-key", credentials: { apiKey: "old_value_000000", secret: "other_value_000000" } });
    const res = await at(w, "connections", { ref: "sec_dash", app: "slack", authType: "apiKey", value: "plain_key_4444" });
    expect([res.status, res.body.error?.code]).toEqual([409, "CONNECTION_HAS_SEVERAL_VALUES"]);
    await bound(w, "sec_signed", { authType: "oauth2", credentials: { accessToken: "old_value_000000", refreshToken: "refresh_value_000000" } });
    const again = await at(w, "connections/sec_signed/reauthorize", { value: "plain_key_5555" });
    expect([again.status, again.body.error?.code]).toEqual([409, "CONNECTION_USES_SIGN_IN"]);
    expect((await credentials(w, "sec_signed")).refreshToken).toBe("refresh_value_000000");
    await bound(w, "sec_unreadable", { authType: "basic", credentials: { username: "u", password: "p" } });
    await db.prepare("UPDATE px_connections SET ciphertext_b64 = 'AAAA' WHERE project_id = ? AND ref = 'sec_unreadable'").bind(w.project).run();
    expect((await save(w, "sec_unreadable", "plain_key_6666")).body.error?.code).toBe("CONNECTION_HAS_SEVERAL_VALUES");
  });

  it("credentials are one value only when nothing else is in them", () => {
    expect(singleValueOf({ apiKey: "a", token: "a", headerName: "X-Key" })).toBe("a");
    expect(singleValueOf({ apiKey: "a", clientSecret: "b" })).toBeNull();
    expect(singleValueOf({ accessToken: "a", refreshToken: "b" })).toBeNull();
  });
});

describe("runs inside Studio, promotion and rollback", () => {
  /** A Studio whose debit step only looks up a connection saved for production. */
  const lookups: string[] = [];
  const probing = createStudioApiApp({
    executors: new Map<string, Executor>([
      ...placeholderExecutors,
      [
        "credit-wallet.debit",
        async (ctx) => {
          try {
            await Promise.resolve(ctx.connection!("sec_prod_run"));
            lookups.push("given");
          } catch (error) {
            lookups.push(String(error));
          }
          return { ok: true };
        },
      ],
    ]),
  });

  it("Test Step, a run and a rerun are not given a production connection, and Test Step says why", async () => {
    const w = await world();
    await ops(w, [
      { type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 1, minOrderAmount: 1 } },
      {
        type: "add_workflow",
        workflow: {
          id: "wf_probe",
          name: "Probe",
          trigger: "core.webhook",
          nodes: [
            { id: "n_start", type: "core.webhook", label: "Start", data: { path: "/probe", method: "post" } },
            { id: "n_debit", type: "credit-wallet.debit", label: "Debit", data: { amount: 1 } },
          ],
          edges: [{ id: "e1", source: "n_start", target: "n_debit" }],
        },
      },
    ]);
    expect((await at(w, "sandbox/deploy")).status).toBe(200);
    await seedPreviewWorkspace(db, w.project, "ws_run");
    await bound(w, "sec_prod_run", { workspaceId: "default" });
    const post = async (path: string, body: unknown, why: RegExp) => {
      lookups.length = 0;
      const res = await probing.fetch(
        new Request(`https://example.test/api/projects/${w.project}/${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${w.token}`, "x-org-id": w.orgId, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        TEST_ENV,
      );
      const text = await res.text();
      expect(lookups, text).toEqual([expect.stringMatching(why)]);
      return JSON.parse(text) as Record<string, any>;
    };
    await post("workflows/wf_probe/nodes/n_debit/test-step", { input: {}, workspaceId: "ws_run" }, /production only/);
    const run = await post("workflows/wf_probe/runs", { workspaceId: "ws_run", runId: `run_${w.project}`, connectionSteps: ["n_debit"] }, /production only/);
    expect(run).toBeTruthy();
    await post(`runs/run_${w.project}/rerun`, { workspaceId: "ws_run", fromNodeId: "n_debit", connectionSteps: ["n_debit"] }, /production only/);
  });

  it("a run is told which secret it was not given, by name and environment", () => {
    const env = secretsLeftOutOfRun([{ ref: "sec_x", env_scope: "production" }], [{ ref: "sec_x", secretName: "API_KEY" }], "preview");
    expect(leftOutNote(env, "API_KEY")).toBe(": it is saved for production only");
    expect(leftOutNote({}, "API_KEY")).toBe("");
    expect(secretsLeftOutOfRun([{ ref: "sec_x", env_scope: "all" }], [], "preview")).toEqual({});
  });
});

describe("which stored secret a deploy gets", () => {
  const row = (ref: string, env_scope: string) => ({ ref, label: "API_KEY", env_scope });

  it("scope by place", () => {
    const table = (options?: { promoted: boolean }) =>
      ["all", "preview", "production", "sandbox", "staging"].map((s) =>
        (["preview", "production", "sandbox"] as const).filter((place) => secretServes(s, place, options)).join(" "),
      );
    expect(table()).toEqual(["preview production sandbox", "preview sandbox", "production", "sandbox", ""]);
    expect(table({ promoted: true })[1]).toBe("preview production sandbox");
  });

  it("without a binding the value saved for this environment wins; a binding is never replaced by a namesake", () => {
    const rows = [row("sec_a", "preview"), row("sec_b", "production"), row("sec_c", "all")];
    const of = (place: "preview" | "production", ref?: string) =>
      matchSecretsFor([{ name: "API_KEY", ...(ref ? { ref } : {}) }], rows, place, { promoted: true });
    expect(of("production").matched.get("API_KEY")?.ref).toBe("sec_b");
    expect(of("preview").matched.get("API_KEY")?.ref).toBe("sec_a");
    expect(of("preview", "sec_b")).toEqual({ matched: new Map(), elsewhere: [{ name: "API_KEY", ref: "sec_b", savedFor: "production" }] });
  });

  it("a secret the Worker still holds from an earlier deploy blocks the plan by name instead of vanishing", () => {
    const plan = { secrets: [{ name: "API_KEY", requiredByBrick: "x", status: "present" }], missingSecrets: [], blockers: [] };
    const scoped = planWithSecretScopes(plan as never, "preview", [{ name: "API_KEY", ref: "sec_b", savedFor: "production" }]);
    expect(scoped.missingSecrets).toEqual(["API_KEY"]);
    expect(scoped.blockers[0]).toMatchObject({ code: "MISSING_REQUIRED_SECRETS", message: expect.stringContaining("sec_b for production only") });
  });
});
