// Story 14.33: in Studio, an app step uses the connection it names, in its settings or as the key bound to it, or fails
// before anything is sent; the project's readiness names the steps whose connection is not saved.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { catalog } from "@tangebricks/assembler/catalog";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like, Executor } from "@tangebricks/sdk";
import { buildExecutorsFromCatalog } from "@tangebricks/runtime";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { createStudioApiApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { ensureStudioD1Schema } from "../src/blueprint-do.ts";
import { placeholderExecutors } from "./placeholder-executors.ts";
import { seedPreviewWorkspace } from "./preview-workspace-seed.ts";

const rawEnv = env as unknown as StudioApiEnv;
const db = rawEnv.STUDIO_DB as D1Like;
const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_CONN_KEY: "studio-test-step-conn-key-2026",
};

const STEP = "int:discord.createMessage";
/** The accounts messages were sent through: what the provider was given as authorization. */
let sent: string[] = [];
const discord = buildExecutorsFromCatalog(catalog, {
  integration: {
    fetcher: async (_input, init) => {
      sent.push(new Headers(init?.headers).get("authorization") ?? "none");
      return Response.json({ id: "m_1" });
    },
    resolveHost: async () => ["93.184.216.34"],
  },
}).get(STEP)!;
const app = createStudioApiApp({ executors: new Map<string, Executor>([...placeholderExecutors, [STEP, discord]]) });

type Answer = { status: number; text: string; body: Record<string, any> };
type World = { project: string; orgId: string; token: string };

async function call(path: string, w: Partial<World>, body?: unknown): Promise<Answer> {
  const headers = new Headers(body === undefined ? {} : { "content-type": "application/json" });
  if (w.token) headers.set("authorization", `Bearer ${w.token}`);
  if (w.orgId) headers.set("x-org-id", w.orgId);
  const res = await app.fetch(
    new Request(`https://example.test${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    TEST_ENV,
  );
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, any> };
}

const message = { channelId: "1234567890", content: "hello" };
async function world(data: Record<string, unknown> = {}): Promise<World> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const signUp = await call("/api/auth/signup", {}, { email: `sc-${suffix}@example.com`, password: "OwnerPassword123!", displayName: "Owner" });
  const token = signUp.body.token as string;
  const orgId = (await call("/api/orgs", { token }, { name: "Step Org", slug: `sc-${suffix}` })).body.id as string;
  const w = { project: `sc-${suffix}`, orgId, token };
  expect((await call(`/api/orgs/${orgId}/projects`, { token }, { project: w.project })).status).toBe(201);
  await ops(w, [
    { type: "enable_brick", brickId: "multi-workspace", config: {} },
    { type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
    {
      type: "add_workflow",
      workflow: {
        id: "wf_msg",
        name: "Message",
        trigger: "core.webhook",
        nodes: [
          { id: "n_start", type: "core.webhook", label: "Start", data: { path: "/msg", method: "post" } },
          { id: "n_send", type: STEP, label: "Send", data: { ...message, ...data } },
        ],
        edges: [{ id: "e1", source: "n_start", target: "n_send" }],
      },
    },
  ]);
  return w;
}

async function ops(w: World, list: Array<Record<string, unknown>>) {
  const res = await call(`/api/projects/${w.project}/ops`, w, { ops: list.map((op) => ({ opId: crypto.randomUUID(), ...op })) });
  expect(res.status, res.text).toBe(200);
}
const deploySandbox = async (w: World) => {
  expect((await call(`/api/projects/${w.project}/sandbox/deploy`, w, {})).status).toBe(200);
  await seedPreviewWorkspace(db, w.project, "ws_run");
};
const saveAccount = async (w: World, ref: string, value: string, appName = "discord") => {
  const res = await call(`/api/projects/${w.project}/secrets`, w, { ref, label: ref, appOrBrick: appName, value });
  expect(res.status, res.text).toBe(200);
};
const bind = (w: World, ref: string) =>
  ops(w, [{ type: "bind_secret_ref", targetKind: "connection", targetId: "n_send", secretName: "AUTHORIZATION_BEARER", ref }]);

/** The step's error (null when it sent) in Test Step, a full run and a rerun of it. */
async function threeWays(w: World): Promise<Array<string | null>> {
  const body = { workspaceId: "ws_run", connectionSteps: ["n_send"] };
  const runId = `run_${crypto.randomUUID()}`;
  const test = await call(`/api/projects/${w.project}/workflows/wf_msg/nodes/n_send/test-step`, w, { workspaceId: "ws_run", input: {} });
  const run = await call(`/api/projects/${w.project}/workflows/wf_msg/runs`, w, { ...body, runId });
  const again = await call(`/api/projects/${w.project}/runs/${runId}/rerun`, w, { ...body, fromNodeId: "n_send" });
  return [test.body.error?.message ?? null, run.body.failed?.n_send ?? null, again.body.failed?.n_send ?? null];
}
const needsOf = async (w: World) =>
  ((await call(`/api/projects/${w.project}`, w)).body.readiness.needs as Array<{ code: string; message: string }>).filter(
    (n) => n.code === "UNBOUND_CONNECTION",
  );

beforeEach(async () => {
  sent = [];
  await ensureStudioD1Schema(db);
  await applyMigration(db, approvalsSql);
});

describe("the connection an app step uses in Studio", () => {
  it("one its settings name that is not saved: the step fails with its name, and readiness said so", async () => {
    const w = await world({ connectionRef: { scope: "project", ref: "sec_gone" } });
    await deploySandbox(w);
    await saveAccount(w, "sec_other", "other-account-0001");
    expect((await needsOf(w)).map((n) => n.message)).toEqual([expect.stringMatching(/"wf_msg".*"n_send".*"sec_gone"/)]);
    for (const error of await threeWays(w)) expect(error).toMatch(/INTEGRATION_CONNECTION_MISSING.*n_send.*sec_gone/);
    expect(sent).toEqual([]);
    await saveAccount(w, "sec_gone", "named-account-0001");
    expect(await needsOf(w)).toEqual([]);
    expect(await threeWays(w)).toEqual([null, null, null]);
    expect(new Set(sent)).toEqual(new Set([expect.stringContaining("named-account-0001")]));
  });

  it("the key bound in the step's settings is used, not the account saved last, and a deleted one is missing", async () => {
    const w = await world();
    await deploySandbox(w);
    // As the step's settings save a key typed there: under the step's type, not the app's name.
    await saveAccount(w, "sec_bound", "bound-account-0001", STEP);
    await saveAccount(w, "sec_other", "other-account-0001");
    expect(await threeWays(w)).toEqual([null, null, null]);
    expect(sent.every((s) => s.includes("other-account-0001"))).toBe(true);
    sent = [];
    await bind(w, "sec_bound");
    expect(await threeWays(w)).toEqual([null, null, null]);
    expect(sent).toHaveLength(3);
    expect(sent.every((s) => s.includes("bound-account-0001"))).toBe(true);
    // An older binding under another name does not count before the key picked in the settings.
    await ops(w, [{ type: "bind_secret_ref", targetKind: "connection", targetId: "n_send", secretName: "API_KEY", ref: "sec_other" }]);
    expect(await threeWays(w)).toEqual([null, null, null]);
    expect(sent.slice(3).every((s) => s.includes("bound-account-0001"))).toBe(true);
    sent = [];
    for (const table of ["px_connections", "studio_secret_vault", "studio_connections_metadata"]) {
      await db.prepare(`DELETE FROM ${table} WHERE project_id = ? AND ref = 'sec_bound'`).bind(w.project).run();
    }
    expect((await needsOf(w)).map((n) => n.message)).toEqual([expect.stringContaining("sec_bound")]);
    for (const error of await threeWays(w)) expect(error).toMatch(/INTEGRATION_CONNECTION_MISSING.*sec_bound/);
    expect(sent).toEqual([]);
  });

  it("the data that reaches a step names no connection for it: a step that names none uses the app's", async () => {
    const w = await world();
    await deploySandbox(w);
    await saveAccount(w, "sec_first", "first-account-0001");
    await saveAccount(w, "sec_last", "last-account-0001");
    const named = [{ connectionRef: "sec_first" }, { connection: "project:sec_first" }, { connectionRef: { scope: "project", ref: "sec_first" } }];
    for (const data of [...named, ...named.map((inner) => ({ in: inner }))]) {
      const body = { workspaceId: "ws_run", connectionSteps: ["n_send"] };
      const runId = `run_${crypto.randomUUID()}`;
      await call(`/api/projects/${w.project}/workflows/wf_msg/nodes/n_send/test-step`, w, { workspaceId: "ws_run", input: data });
      await call(`/api/projects/${w.project}/workflows/wf_msg/runs`, w, { ...body, runId, payload: data });
      await call(`/api/projects/${w.project}/runs/${runId}/rerun`, w, { ...body, fromNodeId: "n_send" });
    }
    expect(sent).toHaveLength(18);
    expect(new Set(sent)).toEqual(new Set([expect.stringContaining("last-account-0001")]));
  });

  it("a key stays with its step when another workflow gets a step of the same id, and readiness asks for that one's", async () => {
    const w = await world();
    await deploySandbox(w);
    await saveAccount(w, "sec_bound", "bound-account-0001");
    await saveAccount(w, "sec_other", "other-account-0001");
    await bind(w, "sec_bound");
    const nodes = [
      { id: "n_two", type: "core.webhook", label: "Start", data: { path: "/two", method: "post" } },
      { id: "n_send", type: STEP, label: "Send", data: message },
    ];
    const edges = [{ id: "e2", source: "n_two", target: "n_send" }];
    await ops(w, [{ type: "add_workflow", workflow: { id: "wf_two", name: "Two", trigger: "core.webhook", nodes, edges } }]);
    expect((await needsOf(w)).map((n) => n.message)).toEqual([expect.stringMatching(/"wf_two" node "n_send" has the same id/)]);
    expect(await threeWays(w)).toEqual([null, null, null]);
    expect(sent.splice(0)).toEqual([1, 2, 3].map(() => expect.stringContaining("bound-account-0001")));
    // The step added later does not send with the key chosen for the first one.
    await call(`/api/projects/${w.project}/workflows/wf_two/nodes/n_send/test-step`, w, { workspaceId: "ws_run", input: {} });
    expect(sent.splice(0)).toEqual([expect.stringContaining("other-account-0001")]);
    // Named in the settings, as choosing the key again there does, it is used and needs nothing more.
    await ops(w, [{ type: "update_node", workflowId: "wf_msg", nodeId: "n_send", data: { ...message, connectionRef: "sec_bound" } }]);
    expect((await needsOf(w)).map((n) => n.message)).toEqual([expect.stringMatching(/"wf_two"/)]);
    expect(await threeWays(w)).toEqual([null, null, null]);
    expect(sent.every((s) => s.includes("bound-account-0001"))).toBe(true);
  });

  it("readiness gives the reason for a connection that is saved and can't be used", async () => {
    const w = await world({ connectionRef: "sec_named" });
    await deploySandbox(w);
    await saveAccount(w, "sec_named", "slack-account-0001", "slack");
    expect((await needsOf(w)).map((n) => n.message)).toEqual([expect.stringMatching(/"sec_named".*saved for "slack", not for discord/)]);
    for (const error of await threeWays(w)) expect(error).toMatch(/INTEGRATION_CONNECTION_MISMATCH/);
    await db.prepare("UPDATE px_connections SET app = 'discord', env_name = 'production' WHERE project_id = ?").bind(w.project).run();
    expect((await needsOf(w)).map((n) => n.message)).toEqual([expect.stringMatching(/"sec_named".*production only/)]);
    expect(sent).toEqual([]);
  });

  it("an import keeps the key its step has here, and brings none for another step", async () => {
    const w = await world();
    await saveAccount(w, "sec_bound", "bound-account-0001");
    await saveAccount(w, "sec_other", "other-account-0001");
    await bind(w, "sec_bound");
    const refs = async () => ((await call(`/api/projects/${w.project}`, w)).body.state.secretRefs as Array<{ ref: string }>).map((s) => s.ref);
    const bundle = (await call(`/api/projects/${w.project}/export`, w)).body;
    const load = async (file: unknown) => {
      const res = await call(`/api/projects/${w.project}/import`, w, { mode: "replace", bundle: file });
      expect(res.status, res.text).toBe(200);
    };
    await load(bundle);
    expect(await refs()).toEqual(["sec_bound"]);
    const { exportedRevision: _, ...edited } = JSON.parse(JSON.stringify(bundle)) as Record<string, any>;
    edited.secretRefs = [{ ...edited.secretRefs[0], ref: "sec_other" }];
    await load(edited);
    expect(await refs()).toEqual([]);
  });

  it("Studio's own record of secrets is left out of an answer however the address is written", async () => {
    const w = await world({ secretHashes: { API_KEY: "h" } });
    for (const start of ["/api", "/%61pi"]) {
      const res = await call(`${start}/projects/${w.project}`, w);
      expect([res.status, res.text.includes("wf_msg"), res.text.includes("secretHashes")]).toEqual([200, true, false]);
    }
  });
});
