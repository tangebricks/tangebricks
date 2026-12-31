// Story 14.48: a saved key is used only for the address it was saved for, in every way Studio runs a step, whichever way the
// project's API got another address; saving the key again makes it work; keys saved before addresses were kept go on working.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { ensureStudioD1Schema } from "../src/blueprint-do.ts";
import { getBlueprintStub } from "../src/blueprint-stub.ts";
import { createStudioApiApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { importedIntegration } from "../../../packages/blueprint/test/support/imported-integration.ts";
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
const app = createStudioApiApp({ executors: new Map(placeholderExecutors) });
const KEY = "pets-account-key-0001";
const STEP = "int:pets.listPets";

type World = { project: string; orgId: string; token: string };
type Answer = { status: number; text: string; body: Record<string, any> };

const realFetch = globalThis.fetch;
/** What was sent to the API: the address and the key. */
let sent: string[] = [];

async function call(path: string, w: Partial<World>, body?: unknown): Promise<Answer> {
  const headers = new Headers(body === undefined ? {} : { "content-type": "application/json" });
  if (w.token) headers.set("authorization", `Bearer ${w.token}`);
  if (w.orgId) headers.set("x-org-id", w.orgId);
  const init = { method: body === undefined ? "GET" : "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
  const res = await app.fetch(new Request(`https://example.test${path}`, init), TEST_ENV);
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, any> };
}

const api = (baseUrl: string, allowedHosts = [new URL(baseUrl).hostname]) => {
  const record = importedIntegration("pets");
  const auth = { type: "apiKey" as const, in: "header" as const, headerName: "X-Api-Key" };
  return { ...record, manifest: { ...record.manifest, auth, baseUrl, allowedHosts } };
};
const HOME = "https://api.pets.example/v1";
const AWAY = "https://pets.elsewhere.example/v1";
const set = (integration: unknown) => ({ type: "set_integration", app: "pets", integration });
const step = { id: "n_send", type: STEP, label: "Send", data: {} as Record<string, unknown> };
const addStep = [
  { type: "add_node", workflowId: "wf", node: step },
  { type: "connect_edges", workflowId: "wf", edges: [{ id: "e1", source: "n_start", target: "n_send" }] },
];
const moveOps = (to: string, hosts?: string[]) => [{ type: "remove_node", workflowId: "wf", nodeId: "n_send" }, set(null), set(api(to, hosts)), ...addStep];
const withIds = (list: Array<Record<string, unknown>>) => list.map((op) => ({ opId: crypto.randomUUID(), ...op }));

async function ops(w: World, list: Array<Record<string, unknown>>) {
  const res = await call(`/api/projects/${w.project}/ops`, w, { ops: withIds(list) });
  expect(res.status, res.text).toBe(200);
}
async function saveKey(w: World, value = KEY, ref = "sec_pets", appName = "pets") {
  const res = await call(`/api/projects/${w.project}/secrets`, w, { ref, label: ref, appOrBrick: appName, value });
  expect(res.status, res.text).toBe(200);
}

/** A project with the pets API, a step that calls it and a key saved for it. */
async function world(data: Record<string, unknown> = {}): Promise<World> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const signUp = await call("/api/auth/signup", {}, { email: `ka-${suffix}@example.com`, password: "OwnerPassword123!", displayName: "Owner" });
  const token = signUp.body.token as string;
  const orgId = (await call("/api/orgs", { token }, { name: "Key Org", slug: `ka-${suffix}` })).body.id as string;
  const w = { project: `ka-${suffix}`, orgId, token };
  expect((await call(`/api/orgs/${orgId}/projects`, { token }, { project: w.project })).status).toBe(201);
  await ops(w, [
    { type: "enable_brick", brickId: "multi-workspace", config: {} },
    { type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
    set(api(HOME)),
    {
      type: "add_workflow",
      workflow: {
        id: "wf",
        name: "Pets",
        trigger: "core.webhook",
        nodes: [
          { id: "n_start", type: "core.webhook", label: "Start", data: { path: "/pets", method: "post" } },
          { ...step, data },
        ],
        edges: [{ id: "e1", source: "n_start", target: "n_send" }],
      },
    },
  ]);
  expect((await call(`/api/projects/${w.project}/sandbox/deploy`, w, {})).status).toBe(200);
  await seedPreviewWorkspace(db, w.project, "ws_run");
  await saveKey(w);
  return w;
}

/** The step's error (null when it sent) in Test Step, a full run and a rerun of it. */
async function threeWays(w: World): Promise<Array<string | null>> {
  const body = { workspaceId: "ws_run", connectionSteps: ["n_send"] };
  const runId = `run_${crypto.randomUUID()}`;
  const test = await call(`/api/projects/${w.project}/workflows/wf/nodes/n_send/test-step`, w, { workspaceId: "ws_run", input: {} });
  const run = await call(`/api/projects/${w.project}/workflows/wf/runs`, w, { ...body, runId });
  const again = await call(`/api/projects/${w.project}/runs/${runId}/rerun`, w, { ...body, fromNodeId: "n_send" });
  const of = (a: Answer, error: unknown) => (a.status === 200 ? ((error as string | undefined) ?? null) : a.text);
  return [of(test, test.body.error?.message), of(run, run.body.failed?.n_send), of(again, again.body.failed?.n_send)];
}
const needsOf = async (w: World) =>
  ((await call(`/api/projects/${w.project}`, w)).body.readiness.needs as Array<{ code: string; message: string }>).filter(
    (n) => n.code === "CONNECTION_ADDRESS_CHANGED",
  );
const saveAgainOf = async (w: World, ref = "sec_pets") => {
  const [secrets, connections] = [await call(`/api/projects/${w.project}/secrets`, w), await call(`/api/projects/${w.project}/connections`, w)];
  return [secrets.body.secrets, connections.body.connections].map((list) => list.find((s: { ref: string }) => s.ref === ref)?.saveAgain);
};

async function isRefusedUntilSavedAgain(w: World) {
  sent = [];
  for (const error of await threeWays(w)) {
    expect(error).toMatch(/CONNECTION_ADDRESS_CHANGED.*saved for https:\/\/api\.pets\.example\/v1.*pets\.elsewhere\.example.*save the key again/);
    expect(error).not.toContain(KEY.slice(-4));
  }
  expect(sent).toEqual([]);
  expect(await needsOf(w)).toHaveLength(1);
  expect(await saveAgainOf(w)).toEqual([expect.stringContaining("elsewhere.example"), expect.stringContaining("elsewhere.example")]);
  await saveKey(w, "pets-second-key-0002");
  expect(await threeWays(w)).toEqual([null, null, null]);
  expect(sent).toHaveLength(3);
  expect(new Set(sent)).toEqual(new Set([`${AWAY}/pets pets-second-key-0002`]));
  expect(await needsOf(w)).toEqual([]);
  expect(await saveAgainOf(w)).toEqual([null, null]);
}

beforeEach(async () => {
  sent = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("dns-query")) return Response.json({ Answer: [{ type: 1, data: "93.184.216.34" }] });
    if (!url.includes("pets")) return realFetch(input, init);
    sent.push(`${url} ${new Headers(init?.headers).get("x-api-key") ?? "none"}`);
    return Response.json([]);
  }) as typeof fetch;
  await ensureStudioD1Schema(db);
  await applyMigration(db, approvalsSql);
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("a saved key is used only for the address it was saved for", () => {
  it("the same address: the key is used, also after the API was imported again", async () => {
    const w = await world();
    expect(await threeWays(w)).toEqual([null, null, null]);
    await ops(w, moveOps(HOME));
    expect(await threeWays(w)).toEqual([null, null, null]);
    expect(new Set(sent)).toEqual(new Set([`${HOME}/pets ${KEY}`]));
    expect(sent).toHaveLength(6);
  });

  it("changed in the project, for a step that names no connection", async () => {
    const w = await world();
    await ops(w, moveOps(AWAY));
    await isRefusedUntilSavedAgain(w);
  });

  it("changed in the project, for a step that names the connection", async () => {
    const w = await world({ connectionRef: "sec_pets" });
    step.data = { connectionRef: "sec_pets" };
    try {
      await ops(w, moveOps(AWAY));
    } finally {
      step.data = {};
    }
    await isRefusedUntilSavedAgain(w);
  });

  it("changed by a project file", async () => {
    const w = await world();
    const bundle = JSON.parse((await call(`/api/projects/${w.project}/export`, w)).text.replaceAll("api.pets.example", "pets.elsewhere.example"));
    const res = await call(`/api/projects/${w.project}/import`, w, { bundle, mode: "replace" });
    expect(res.status, res.text).toBe(200);
    await isRefusedUntilSavedAgain(w);
  });

  it("changed by a proposal", async () => {
    const w = await world();
    const proposed = await call(`/api/projects/${w.project}/proposals`, w, {
      summary: "Move",
      author: { type: "agent", id: "a", client: "a" },
      ops: withIds(moveOps(AWAY)),
    });
    const accepted = await call(`/api/projects/${w.project}/proposals/${proposed.body.proposalId ?? proposed.body.proposal?.proposalId}/accept`, w, {});
    expect(accepted.status, proposed.text + accepted.text).toBe(200);
    await isRefusedUntilSavedAgain(w);
  });

  it("changed by going back to an older version", async () => {
    const w = await world();
    await ops(w, moveOps(AWAY));
    const there = (await call(`/api/projects/${w.project}`, w)).body.revision as number;
    await ops(w, moveOps(HOME));
    expect((await threeWays(w))[0]).toBeNull();
    const res = await call(`/api/projects/${w.project}/revert`, w, { targetRevision: there });
    expect(res.status, res.text).toBe(200);
    await isRefusedUntilSavedAgain(w);
  });

  it("readiness judges the key a run uses: one called like the app before one saved later", async () => {
    const w = await world();
    await saveKey(w, "pets-named-key-0003", "pets");
    await ops(w, moveOps(AWAY));
    await saveKey(w, "pets-later-key-0004", "sec_later");
    for (const error of await threeWays(w)) expect(error).toMatch(/CONNECTION_ADDRESS_CHANGED.*"pets"/);
    expect((await needsOf(w)).map((n) => n.message)).toEqual([expect.stringContaining('"pets"')]);
    await saveKey(w, "pets-named-key-0005", "pets");
    expect(await threeWays(w)).toEqual([null, null, null]);
    expect(await needsOf(w)).toEqual([]);
  });

  it("an agent's token can't save the key again", async () => {
    const w = await world();
    await ops(w, moveOps(AWAY));
    const made = await call(`/api/orgs/${w.orgId}/mcp-tokens`, w, {
      clientName: "claude-code",
      projectId: w.project,
      scopes: ["read", "edit", "deploy", "connect"],
    });
    const token = (made.body.token ?? made.body.rawToken ?? made.body.secret) as string;
    expect(typeof token, made.text).toBe("string");
    for (const path of ["secrets", "connections", "connections/sec_pets/reauthorize"]) {
      const res = await call(
        `/api/projects/${w.project}/${path}`,
        { ...w, token },
        { ref: "sec_pets", label: "x", app: "pets", appOrBrick: "pets", value: "agent-value-0001" },
      );
      expect(res.status, `${path} ${res.text}`).toBe(403);
    }
    expect((await threeWays(w))[0]).toContain("CONNECTION_ADDRESS_CHANGED");
  });

  it("one more host, or another path of the same host, is another address; a path below it is not", async () => {
    const w = await world();
    for (const [url, hosts] of [
      [HOME, ["api.pets.example", "pets.elsewhere.example"]],
      ["https://api.pets.example/v1-other", undefined],
      ["https://api.pets.example", undefined],
    ] as const) {
      await ops(w, moveOps(url, hosts ? [...hosts] : undefined));
      for (const error of await threeWays(w)) expect(error).toContain("CONNECTION_ADDRESS_CHANGED");
    }
    expect(sent).toEqual([]);
    await ops(w, moveOps(`${HOME}/eu`));
    expect(await threeWays(w)).toEqual([null, null, null]);
  });

  it("a key saved before the project had an API of that name has to be saved again", async () => {
    const w = await world();
    await ops(w, [{ type: "remove_node", workflowId: "wf", nodeId: "n_send" }, set(null)]);
    await saveKey(w);
    await ops(w, [set(api(HOME)), ...addStep]);
    for (const error of await threeWays(w)) expect(error).toMatch(/CONNECTION_ADDRESS_CHANGED.*saved without an address/);
    expect(sent).toEqual([]);
  });
});

describe("keys saved before addresses were kept", () => {
  /** The project's database and Durable Object as the version before left them, with the object started again. */
  async function asBefore(w: World) {
    await db.prepare("UPDATE px_connections SET saved_for = NULL WHERE project_id = ?").bind(w.project).run();
    await runInDurableObject(getBlueprintStub(TEST_ENV, w.project), (instance, state) => {
      state.storage.sql.exec("ALTER TABLE project_meta DROP COLUMN api_addresses_at_upgrade");
      (instance as unknown as { tablesInitialized: boolean }).tablesInitialized = false;
    });
  }

  it("go on working for the API the project has, without being saved again", async () => {
    const w = await world();
    await asBefore(w);
    expect(await threeWays(w)).toEqual([null, null, null]);
    expect(await saveAgainOf(w)).toEqual([null, null]);
    await ops(w, moveOps(AWAY));
    await isRefusedUntilSavedAgain(w);
  });

  it("are for the address of that moment, also when the API changes before their first use", async () => {
    const w = await world();
    await asBefore(w);
    await ops(w, moveOps(AWAY));
    // The object starts again after the change: what was noted stays.
    await runInDurableObject(getBlueprintStub(TEST_ENV, w.project), (instance) => {
      (instance as unknown as { tablesInitialized: boolean }).tablesInitialized = false;
      (instance as unknown as { ensureTables(): void }).ensureTables();
    });
    await isRefusedUntilSavedAgain(w);
  });

  it("a table made by the version before gets the column", async () => {
    await db.prepare("ALTER TABLE px_connections DROP COLUMN saved_for").run();
    await ensureStudioD1Schema(db);
    const columns = await db.prepare("PRAGMA table_info(px_connections)").all<{ name: string }>();
    expect(columns.results?.map((c) => c.name)).toContain("saved_for");
  });

  it("one for an app of the catalog is for that app, and not for an API of the project", async () => {
    const w = await world();
    await saveKey(w, "catalog-key-0001", "sec_discord", "discord");
    await asBefore(w);
    expect(await saveAgainOf(w, "sec_discord")).toEqual([null, null]);
    const row = await db.prepare("SELECT saved_for FROM px_connections WHERE project_id = ? AND ref = 'sec_discord'").bind(w.project).first();
    expect(row).toEqual({ saved_for: "catalog" });
  });
});
