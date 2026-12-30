// Story 14.29: a full run or rerun in Studio uses the project's stored connections as Test Step does, for the steps the
// person was shown first: never another project's or workspace's, never one saved for production, and never a value in a
// stored output, a log or the answer. Also: what a rollback leaves, the uses of a connection, and saving a build.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import { redactTelemetryString } from "@tangebricks/telemetry";
import type { D1Like, Executor } from "@tangebricks/sdk";
import { upsertSealedConnection } from "@tangebricks/runtime";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { app as studioApp, createStudioApiApp } from "../src/index.ts";
import { TEST_CLIENT, giveOAuthClient } from "./oauth-client.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { ensureStudioD1Schema } from "../src/blueprint-do.ts";
import { secretsLeftNote, secretsOfRollback } from "../src/secret-scope.ts";
import { secretUsesOf } from "../src/secret-uses.ts";
import { addCredentialValues } from "../src/run-connections.ts";
import { MAX_BUILD_ROW_BYTES, saveBuild } from "../src/studio-builds.ts";
import { placeholderExecutors } from "./placeholder-executors.ts";
import { seedPreviewWorkspace } from "./preview-workspace-seed.ts";

const rawEnv = env as unknown as StudioApiEnv;
const db = rawEnv.STUDIO_DB as D1Like;
const CONN_KEY = "studio-test-run-conn-key-2026";
const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_CONN_KEY: CONN_KEY,
  PX_TOKEN_KEK: "studio-cp5-test-master-kek-v1-256bit-key-material-0001",
  PX_TOKEN_KEK_VERSION: "1",
  __OAUTH_FETCHER: (async () => Response.json({ access_token: "refreshed_value_9999", expires_in: 3600 })) as never,
};

type World = { project: string; orgId: string; token: string };
type Answer = { status: number; text: string; body: Record<string, any> };

async function call(
  path: string,
  options: {
    method?: string;
    token?: string;
    orgId?: string;
    body?: unknown;
    app?: { fetch: typeof studioApp.fetch };
    headers?: Record<string, string>;
    env?: StudioApiEnv;
  } = {},
): Promise<Answer> {
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.orgId) headers.set("x-org-id", options.orgId);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const res = await (options.app ?? studioApp).fetch(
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
  const signUp = await call("/api/auth/signup", { body: { email: `rc-${suffix}@example.com`, password: "OwnerPassword123!", displayName: "Owner" } });
  expect(signUp.status, signUp.text).toBe(201);
  const token = signUp.body.token as string;
  const orgId = (await call("/api/orgs", { token, body: { name: "Run Org", slug: `rc-${suffix}` } })).body.id as string;
  await giveOAuthClient(TEST_ENV, orgId);
  const project = `rc-${suffix}`;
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

/** A Studio whose debit step looks up a connection and answers with its token, as a careless provider would. */
const lookups: string[] = [];
let lookFor: unknown = "sec_run";
const probing = createStudioApiApp({
  executors: new Map<string, Executor>([
    ...placeholderExecutors,
    [
      "credit-wallet.debit",
      async (ctx) => {
        try {
          const found = (await ctx.connection!(lookFor as string)) as { accessToken: string };
          lookups.push("given");
          await ctx.log?.info(`sent with ${found.accessToken}`);
          return { out: { echoed: found.accessToken } };
        } catch (error) {
          lookups.push(String(error));
          throw error;
        }
      },
    ],
  ]),
});

const node = (id: string, type: string, data: Record<string, unknown>) => ({ id, type, label: id, data });
async function runnable(): Promise<World> {
  const w = await world();
  await ops(w, [
    { type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 1, minOrderAmount: 1 } },
    {
      type: "add_workflow",
      workflow: {
        id: "wf_probe",
        name: "Probe",
        trigger: "core.webhook",
        nodes: [node("n_start", "core.webhook", { path: "/probe", method: "post" }), node("n_debit", "credit-wallet.debit", { amount: 1 })],
        edges: [{ id: "e1", source: "n_start", target: "n_debit" }],
      },
    },
  ]);
  expect((await call(`/api/projects/${w.project}/sandbox/deploy`, { ...w, body: {} })).status).toBe(200);
  await seedPreviewWorkspace(db, w.project, "ws_run");
  return w;
}

async function keep(project: string, extra: Partial<Parameters<typeof upsertSealedConnection>[1]> = {}) {
  await upsertSealedConnection(
    db,
    {
      ref: "sec_run",
      projectId: project,
      envName: "preview",
      workspaceId: "default",
      app: "slack",
      authType: "bearer",
      label: "Slack",
      credentials: { accessToken: "stored_value_1234", token: "stored_value_1234" },
      ...extra,
    },
    CONN_KEY,
  );
}

const STEPS = { connectionSteps: ["n_debit", "n_not_in_graph"] };
const post = (w: World, path: string, body: Record<string, unknown>, token = w.token) => {
  lookups.length = 0;
  return call(`/api/projects/${w.project}/${path}`, { token, orgId: w.orgId, body: { workspaceId: "ws_run", ...body }, app: probing });
};
const testStep = (w: World, token?: string) => post(w, "workflows/wf_probe/nodes/n_debit/test-step", { input: {} }, token);
const run = (w: World, body: Record<string, unknown> = {}, token?: string) => post(w, "workflows/wf_probe/runs", body, token);
const refusedFor = (why: RegExp) => expect(lookups).toEqual([expect.stringMatching(why)]);

beforeEach(async () => {
  lookFor = "sec_run";
  await ensureStudioD1Schema(db);
  await applyMigration(db, approvalsSql);
});

describe("a run in Studio and the project's stored connections", () => {
  it("a run, a test run and a rerun use the connection Test Step uses, for the steps named", async () => {
    const w = await runnable();
    await keep(w.project);
    expect((await testStep(w)).status).toBe(200);
    expect(lookups).toEqual(["given"]);
    const runId = `run_${w.project}`;
    const first = await run(w, { runId, ...STEPS });
    expect(first.body.runStatus, first.text).toBe("succeeded");
    expect(lookups).toEqual(["given"]);
    expect((await run(w, { mode: "test", ...STEPS })).body.runStatus).toBe("succeeded");
    expect(lookups).toEqual(["given"]);
    const again = await post(w, `runs/${runId}/rerun`, { fromNodeId: "n_debit", ...STEPS });
    expect(again.body.runStatus, again.text).toBe("succeeded");
    expect(lookups).toEqual(["given"]);
  });

  it("each of them renews an expired sign-in with the organization's own client, and shows no secret of it", async () => {
    const w = await runnable();
    const asked: Array<string | null> = [];
    const env = {
      ...TEST_ENV,
      __OAUTH_FETCHER: (async (input: unknown, init?: RequestInit) => {
        const form = new URLSearchParams(String(init?.body));
        asked.push(form.get("client_secret"));
        expect(String(input)).toBe("https://slack.com/api/oauth.v2.access");
        return Response.json({ access_token: "renewed_value_1234", refresh_token: "refresh_value_1234", expires_in: 3600 });
      }) as unknown as typeof fetch,
    } as StudioApiEnv;
    const runId = `run_${w.project}`;
    const ways: Array<[string, Record<string, unknown>]> = [
      ["workflows/wf_probe/nodes/n_debit/test-step", { input: {} }],
      ["workflows/wf_probe/runs", { runId, ...STEPS }],
      [`runs/${runId}/rerun`, { fromNodeId: "n_debit", ...STEPS }],
    ];
    for (const [path, body] of ways) {
      await keep(w.project, {
        authType: "oauth2",
        expiresAt: 1000,
        credentials: { accessToken: "old_value_1234", refreshToken: "refresh_value_1234", oauthClientId: TEST_CLIENT.clientId },
      });
      lookups.length = 0;
      const res = await call(`/api/projects/${w.project}/${path}`, {
        token: w.token,
        orgId: w.orgId,
        body: { workspaceId: "ws_run", ...body },
        app: probing,
        env,
      });
      expect(res.status, res.text).toBe(200);
      expect(lookups, path).toEqual(["given"]);
      expect(res.text).not.toContain(TEST_CLIENT.clientSecret);
    }
    expect(asked).toEqual(ways.map(() => TEST_CLIENT.clientSecret));
  });

  it("a step the request does not name is refused one and says why; a list that is not step ids runs nothing", async () => {
    const w = await runnable();
    await keep(w.project);
    const runId = `run_${w.project}`;
    const res = await run(w, { runId });
    expect(res.body.failed.n_debit).toMatch(/CONNECTION_NOT_CONFIRMED.*n_debit/);
    refusedFor(/CONNECTION_NOT_CONFIRMED/);
    await run(w, { connectionSteps: ["n_start"] });
    refusedFor(/CONNECTION_NOT_CONFIRMED/);
    await run(w, { mode: "test" });
    refusedFor(/CONNECTION_NOT_CONFIRMED/);
    await post(w, `runs/${runId}/rerun`, { fromNodeId: "n_debit" });
    refusedFor(/CONNECTION_NOT_CONFIRMED/);
    for (const connectionSteps of ["n_debit", [1], [""], { n_debit: true }]) {
      expect((await run(w, { connectionSteps })).status).toBe(400);
      expect((await post(w, `runs/${runId}/rerun`, { fromNodeId: "n_debit", connectionSteps })).status).toBe(400);
      expect(lookups).toEqual([]);
    }
  });

  it("nothing runs when the workflow is not the one whose steps were listed", async () => {
    const w = await runnable();
    await keep(w.project);
    const runId = `run_${w.project}`;
    const listed = {
      nodes: [
        { id: "n_debit", type: "credit-wallet.debit", data: { amount: 1 }, label: "Another label" },
        { id: "n_start", type: "core.webhook", data: { method: "post", path: "/probe" } },
      ],
      edges: [{ id: "e1", source: "n_start", target: "n_debit" }],
    };
    const both = async (listedWorkflow: unknown) => [
      await run(w, { ...STEPS, listedWorkflow }),
      await post(w, `runs/${runId}/rerun`, { fromNodeId: "n_debit", ...STEPS, listedWorkflow }),
    ];
    expect((await run(w, { runId, ...STEPS })).body.runStatus).toBe("succeeded");
    for (const answer of await both(listed)) expect(answer.body.runStatus, answer.text).toBe("succeeded");
    const { nodes, edges } = listed;
    const others = [
      { nodes: [{ ...nodes[0]!, data: { amount: 2 } }, nodes[1]], edges },
      { nodes: [{ ...nodes[0]!, type: "core.http_request" }, nodes[1]], edges },
      { nodes: [nodes[0]], edges },
      { nodes, edges: [] },
      { nodes: "all" },
      7,
    ];
    for (const other of others) {
      for (const answer of await both(other)) {
        expect(answer.status, answer.text).toBe(409);
        expect(answer.body.error.code).toBe("WORKFLOW_CHANGED_SINCE_LISTED");
      }
      expect(lookups).toEqual([]);
    }
  });

  it("redacts a user name and password pair and a key of several lines, and leaves the words that describe a connection", () => {
    const values = new Set<string>();
    addCredentialValues({ app: "slack", authType: "basic", workspaceId: "default", username: "jo", password: "pass-0001", key: { pem: "BEGIN\nabc" } }, values);
    expect([...values]).toEqual(expect.arrayContaining(["pass-0001", btoa("jo:pass-0001"), "BEGIN\nabc", "BEGIN\\nabc"]));
    for (const word of ["slack", "basic", "default"]) expect(values).not.toContain(word);
  });

  it("redacts short secrets in nested fields, copies in capitals and pairs under any field names, and leaves ordinary words", () => {
    const values = new Set<string>();
    addCredentialValues(
      {
        app: "acme",
        accountSid: "AC0001",
        authToken: "Tok-9f8e7d",
        login: {
          user: "jo",
          pass: "p4s",
          accountPin: "4821",
          region: "eu-1",
          branch: "main",
          year: "2026",
          currencyCode: "USD",
          sortKey: "date",
          passwd: "abc1",
        },
        team: "Marketing",
      },
      values,
    );
    for (const value of ["AC0001", "p4s", "4821", "abc1", "TOK-9F8E7D", "tok-9f8e7d", btoa("AC0001:Tok-9f8e7d"), btoa("Tok-9f8e7d:"), btoa("jo:p4s")]) {
      expect(values, value).toContain(value);
    }
    const text = redactTelemetryString(`echo TOK-9F8E7D pin 4821 basic ${btoa("AC0001:Tok-9f8e7d")} on main in eu-1, 2026, acme, USD, date, marketing`, {
      secretValues: values,
    });
    expect(text).toBe("echo [REDACTED] pin [REDACTED] basic [REDACTED] on main in eu-1, 2026, acme, USD, date, marketing");
  });

  it("another project's or another workspace's connection is not found, by name or by app", async () => {
    const w = await runnable();
    await keep((await world()).project, { ref: "sec_run" });
    await keep(w.project, { ref: "sec_other_ws", workspaceId: "ws_other" });
    for (const what of ["sec_run", "sec_other_ws", { app: "slack" }, { scope: "workspace", app: "slack", workspaceId: "ws_other" }]) {
      lookFor = what;
      const res = await run(w, STEPS);
      expect(res.body.runStatus, res.text).toBe("failed");
      refusedFor(/not found|NOT_FOUND/);
    }
  });

  it("a production connection is refused, whatever the request calls its environment", async () => {
    const w = await runnable();
    await keep(w.project, { envName: "production" });
    for (const extra of [{}, { secrets: { PX_ENV: "production" } }, { env: "Production" }, { mode: "test" }]) {
      await run(w, { ...STEPS, ...extra });
      refusedFor(/production only/);
    }
    // A run on production has no data Studio can reach, so nothing runs at all.
    expect((await run(w, { ...STEPS, env: "production" })).status).toBe(503);
    expect(lookups).toEqual([]);
  });

  it('a row saved as "Production" before spellings were checked is production\'s from its first use', async () => {
    const w = await runnable();
    await keep(w.project);
    const scope = (value: string) =>
      db
        .prepare(
          `INSERT INTO studio_connections_metadata (id, org_id, project_id, ref, app, auth_type, label, env_scope, scopes_json, status, key_hint, created_by, updated_at)
           VALUES (?1, ?2, ?3, 'sec_run', 'slack', 'bearer', 'Slack', ?4, '[]', 'connected', '1234', 'u', datetime('now'))
           ON CONFLICT(project_id, ref) DO UPDATE SET env_scope = excluded.env_scope`,
        )
        .bind(`conn_${w.project}`, w.orgId, w.project, value)
        .run();
    await scope("preview");
    await run(w, STEPS);
    expect(lookups).toEqual(["given"]);
    await scope("\tProduction \n");
    await run(w, STEPS);
    refusedFor(/production only/);
    await testStep(w);
    refusedFor(/production only/);
    const row = await db.prepare("SELECT env_name FROM px_connections WHERE project_id = ? AND ref = 'sec_run'").bind(w.project).first<{ env_name: string }>();
    expect(row!.env_name).toBe("production");
  });

  it("the stored value and a refreshed one stay out of the answer, the steps and the logs", async () => {
    const w = await runnable();
    await keep(w.project, {
      authType: "oauth2",
      expiresAt: Date.now() - 1_000,
      credentials: { accessToken: "stored_value_1234", refreshToken: "refresh_value_5678", tokenUrl: "https://oauth.example.test/token" },
    });
    const runId = `run_${w.project}`;
    const answers = [await run(w, { runId, ...STEPS }), await post(w, `runs/${runId}/rerun`, { fromNodeId: "n_debit", ...STEPS })];
    expect(answers.map((a) => a.body.runStatus)).toEqual(["succeeded", "succeeded"]);
    const kept = [];
    for (const table of ["px_step_events", "px_logs", "px_runs", "studio_audit_logs"]) {
      kept.push(JSON.stringify((await db.prepare(`SELECT * FROM ${table} WHERE project_id = ?`).bind(w.project).all()).results));
    }
    expect(kept[1]).toContain("sent with");
    const everything = [...answers.map((a) => a.text), ...kept].join("\n");
    for (const value of ["stored_value_1234", "refresh_value_5678", "refreshed_value_9999"]) expect(everything).not.toContain(value);
  });

  it("a connection that turns out to be expired after the name went to another organization leaves no log line", async () => {
    const w = await runnable();
    const expired = {
      authType: "oauth2" as const,
      expiresAt: Date.now() - 1_000,
      credentials: { accessToken: "stored_value_1234", refreshToken: "refresh_value_5678", tokenUrl: "https://oauth.example.test/token" },
    };
    const logs = async () => Number((await db.prepare("SELECT COUNT(*) AS n FROM px_logs WHERE project_id = ?").bind(w.project).first<{ n: number }>())!.n);
    const fetcher = TEST_ENV.__OAUTH_FETCHER;
    let handOver = false;
    TEST_ENV.__OAUTH_FETCHER = (async () => {
      if (handOver) {
        await db.prepare("DELETE FROM px_logs WHERE project_id = ?").bind(w.project).run();
        await db.prepare("UPDATE projects SET org_id = 'org_next', unique_id = 'next' WHERE project_id = ?").bind(w.project).run();
      }
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }) as never;
    try {
      await keep(w.project, expired);
      await testStep(w);
      expect(await logs()).toBeGreaterThan(0);
      handOver = true;
      await keep(w.project, expired);
      const late = await testStep(w);
      expect(late.status, late.text).toBe(404);
      expect(await logs()).toBe(0);
    } finally {
      TEST_ENV.__OAUTH_FETCHER = fetcher;
    }
  });

  it("a viewer and an agent token without edit start nothing; the audit log names the steps and the address", async () => {
    const w = await runnable();
    await keep(w.project);
    const runId = `run_${w.project}`;
    const res = await call(`/api/projects/${w.project}/workflows/wf_probe/runs`, {
      ...w,
      body: { workspaceId: "ws_run", runId, ...STEPS },
      app: probing,
      headers: { "cf-connecting-ip": "203.0.113.7" },
    });
    expect(res.body.runStatus, res.text).toBe("succeeded");
    await post(w, `runs/${runId}/rerun`, { fromNodeId: "n_debit", ...STEPS });
    const rows = (
      await db
        .prepare("SELECT details_json, ip_hash FROM studio_audit_logs WHERE project_id = ? AND action = 'workflow.run' ORDER BY created_at, rowid")
        .bind(w.project)
        .all<{ details_json: string; ip_hash: string }>()
    ).results!;
    expect(rows.map((r) => JSON.parse(r.details_json).connectionSteps)).toEqual([["n_debit"], ["n_debit"]]);
    expect(rows[0]!.ip_hash).not.toBe(rows[1]!.ip_hash);
    const agent = async (scopes: string[]) =>
      (await call(`/api/orgs/${w.orgId}/mcp-tokens`, { token: w.token, body: { projectId: w.project, scopes, clientName: "Agent" } })).body.token as string;
    const reader = await agent(["read"]);
    expect(reader).toBeTruthy();
    for (const answer of [await run(w, STEPS, reader), await testStep(w, reader)]) expect(answer.status, answer.text).toBe(403);
    expect(lookups).toEqual([]);
    // One that may edit can do in a run what it can do in Test Step, for the steps it names.
    const editor = await agent(["read", "edit"]);
    await testStep(w, editor);
    expect(lookups).toEqual(["given"]);
    await run(w, {}, editor);
    refusedFor(/CONNECTION_NOT_CONFIRMED/);
    await run(w, STEPS, editor);
    expect(lookups).toEqual(["given"]);
    await db.prepare("UPDATE studio_org_members SET role = 'viewer' WHERE org_id = ?").bind(w.orgId).run();
    for (const answer of [await run(w, STEPS), await post(w, `runs/${runId}/rerun`, { fromNodeId: "n_debit", ...STEPS }), await testStep(w)]) {
      expect(answer.status).toBe(403);
      expect(lookups).toEqual([]);
    }
  });
});

describe("leftovers of secret rotation", () => {
  it("the audit row of a saved secret holds the person's address, not the server's", async () => {
    const w = await world();
    const from = (ip: string, ref: string) =>
      call(`/api/projects/${w.project}/secrets`, { ...w, body: { ref, label: "Key", value: "value_123456" }, headers: { "cf-connecting-ip": ip } });
    expect((await from("203.0.113.7", "sec_one")).status).toBe(200);
    expect((await from("203.0.113.8", "sec_two")).status).toBe(200);
    const removed = await call(`/api/projects/${w.project}/secrets/sec_one`, { ...w, method: "DELETE", headers: { "cf-connecting-ip": "203.0.113.7" } });
    expect(removed.status).toBe(200);
    const rows = (
      await db
        .prepare("SELECT ip_hash FROM studio_audit_logs WHERE project_id = ? AND action LIKE 'secret.%' ORDER BY created_at, rowid")
        .bind(w.project)
        .all<{ ip_hash: string }>()
    ).results!.map((r) => r.ip_hash);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toBe(rows[2]);
    expect(rows[0]).not.toBe(rows[1]);
  });

  it("so do the rows of a binding, a removed binding, and an app sign-in", async () => {
    const w = await world();
    const headers = { "cf-connecting-ip": "203.0.113.7" };
    const hashOf = async (action: string) =>
      (
        await db.prepare("SELECT ip_hash FROM studio_audit_logs WHERE project_id = ? AND action = ?").bind(w.project, action).all<{ ip_hash: string }>()
      ).results!.map((r) => r.ip_hash);
    const save = (path: string, body: Record<string, unknown>) => call(`/api/projects/${w.project}/${path}`, { ...w, headers, body });
    const own = { ref: "sec_own", label: "Key", value: "value_123456" };
    expect((await save("secrets", own)).status).toBe(200);
    const [address] = await hashOf("secret.upsert");
    // A binding is recorded here when it is refused; one that is made is a revision of the blueprint.
    const bindTarget = { targetKind: "brick", targetId: "no-such-brick", secretName: "KEY" };
    expect((await save("secrets", { ...own, bindTarget })).body.error.code).toBe("SECRET_SAVED_NOT_BOUND");
    expect((await save("connections", { ...own, ref: "sec_app", app: "slack", authType: "apiKey", bindTarget })).body.error.code).toBe(
      "SECRET_SAVED_NOT_BOUND",
    );
    expect(await hashOf("secret.bind")).toEqual([address, address]);
    const start = await save("connections/oauth/slack/start", { ref: "sec_signin" });
    const back = await call(`/api/connections/oauth/slack/callback?state=${encodeURIComponent(start.body.state as string)}&code=studio_local_code_a1`, {
      ...w,
      headers,
    });
    expect(back.status, back.text).toBe(200);
    expect(await hashOf("connection.oauth_connected")).toEqual([address]);
  });

  it("a rollback names each secret it leaves, before and in its sentence", async () => {
    const w = await world();
    const save = (ref: string, envScope: string) =>
      call(`/api/projects/${w.project}/secrets`, { ...w, body: { ref, label: "Key", value: "value_123456", envScope } });
    await save("sec_kept", "preview");
    await save("sec_moved", "production");
    const { given, left } = await secretsOfRollback(db, w.project, "preview", { KEPT: "sec_kept", MOVED: "sec_moved", GONE: "sec_gone" });
    expect(given).toEqual({ KEPT: "sealed:sec_kept" });
    expect(left).toEqual([
      { name: "MOVED", ref: "sec_moved", savedFor: "production" },
      { name: "GONE", ref: "sec_gone", savedFor: null },
    ]);
    expect(secretsLeftNote(left)).toMatch(/MOVED \(sec_moved is saved for production only\), GONE \(sec_gone is no longer saved\)/);
    expect(secretsLeftNote([])).toBe("");
  });

  it("the rollback's dry run, answer and audit row name the secret it leaves", async () => {
    const w = await world({ deployable: true });
    const deploy = () => call(`/api/projects/${w.project}/environments/preview/deploy`, { ...w, body: {} });
    const first = await deploy();
    expect(first.status, first.text).toBe(200);
    await ops(w, [
      {
        type: "add_workflow",
        workflow: { id: "wf_new", name: "New", trigger: "core.webhook", nodes: [node("n_start", "core.webhook", { path: "/new", method: "post" })], edges: [] },
      },
    ]);
    const second = await deploy();
    expect(second.status, second.text).toBe(200);
    await db
      .prepare(
        "UPDATE project_environments SET deployed_state_json = json_set(deployed_state_json, '$.secretRefs', json('{\"MAIL_KEY\":\"sec_mail\"}')) WHERE project_id = ? AND env_name = 'preview'",
      )
      .bind(w.project)
      .run();
    const back = (extra: Record<string, unknown>) =>
      call(`/api/projects/${w.project}/environments/preview/rollback`, { ...w, body: { targetDeploymentId: first.body.deployId, ...extra } });
    const left = [{ name: "MAIL_KEY", ref: "sec_mail", savedFor: null }];
    const dry = await back({ dryRun: true });
    expect(dry.body.secretsLeft, dry.text).toEqual(left);
    const done = await back({});
    expect(done.body.secretsLeft, done.text).toEqual(left);
    expect(done.body.statusMessage).toContain("MAIL_KEY (sec_mail is no longer saved)");
    const row = await db
      .prepare("SELECT details_json FROM studio_audit_logs WHERE project_id = ? AND action = 'environment.rollback' AND status = 'succeeded'")
      .bind(w.project)
      .first<{ details_json: string }>();
    expect(JSON.parse(row!.details_json).secretsLeft).toEqual(left);
  });

  it("two workflows with a step of the same id are two uses; a bound step is one", () => {
    const wf = (id: string) => ({ id, name: id, trigger: "core.webhook", nodes: [node("n_send", "int:slack", { connectionRef: "sec_run" })], edges: [] });
    const state = {
      secretRefs: [{ targetKind: "connection", targetId: "n_send", secretName: "apiKey", ref: "sec_run" }],
      workflows: [wf("wf_a"), wf("wf_b")],
    } as never;
    expect(secretUsesOf(state).get("sec_run")).toEqual([
      { targetKind: "node", targetId: "n_send", secretName: "apiKey", workflowId: "wf_a" },
      { targetKind: "node", targetId: "n_send", secretName: "connection", workflowId: "wf_b" },
    ]);
  });

  it("a build is saved only while its project is there, and one too large for a row is refused by name", async () => {
    const w = await world();
    const build = { project: w.project, orgId: w.orgId, revision: 90, semanticHash: "s", buildHash: `b_${w.project}`, files: { "a.ts": "x" } };
    const deployable = { codeHash: "c", graphHash: "g", catalogVersion: "1", bundleCode: "x", assembleCount: 1 };
    const count = async () =>
      (await db
        .prepare("SELECT (SELECT COUNT(*) FROM studio_builds WHERE project_id = ?1) + (SELECT COUNT(*) FROM builds WHERE project_id = ?1) AS n")
        .bind(w.project)
        .first<{ n: number }>())!.n;
    expect(await saveBuild(db, { ...build, deployable })).toEqual({ fileCount: 1, byteCount: 1 });
    expect(await count()).toBe(2);
    await expect(saveBuild(db, { ...build, revision: 91, files: { "a.ts": "x".repeat(MAX_BUILD_ROW_BYTES) } })).rejects.toMatchObject({
      code: "BUILD_TOO_LARGE",
    });
    await expect(saveBuild(db, { ...build, orgId: "org_other", revision: 92, buildHash: "b_x", deployable })).rejects.toMatchObject({
      code: "PROJECT_NOT_FOUND",
    });
    expect(await count()).toBe(2);
  });
});
