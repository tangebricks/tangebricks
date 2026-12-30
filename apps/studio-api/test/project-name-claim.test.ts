import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { app as studioApp, ensureStudioD1Schema } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { storeGeneratedSecrets } from "../src/generated-secrets.ts";
import type { D1Like } from "@tangebricks/sdk";

// Story 14.30: a project name is taken where something is written. A refused request leaves no project, a first write still
// creates one, and a write never reaches a project that is another organization's by then.

const studioEnv = env as unknown as StudioApiEnv;
type Req = (path: string, init?: RequestInit, envOverride?: StudioApiEnv) => Promise<Response>;

async function signIn(): Promise<{ orgId: string; req: Req }> {
  const res = await studioApp.request(
    "/api/auth/signup",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `claim-${crypto.randomUUID().slice(0, 12)}@example.test`, password: "Password12345!", name: "Claim" }),
    },
    studioEnv,
  );
  expect(res.status, await res.clone().text()).toBe(201);
  const body = (await res.json()) as { token: string; user: { id: string } };
  const req: Req = async (path, init = {}, envOverride = studioEnv) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${body.token}`);
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    return studioApp.request(path, { ...init, headers }, envOverride);
  };
  return { orgId: `org_personal_${body.user.id}`, req };
}

const newName = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}`;
const send = (method: string, body: unknown): RequestInit => ({ method, body: typeof body === "string" ? body : JSON.stringify(body) });
const post = (body: unknown) => send("POST", body);
const addEntity = (name: string) => ({
  type: "add_entity",
  opId: `op-${name}-${crypto.randomUUID().slice(0, 6)}`,
  entity: { name, workspaceScoped: true, fields: [{ name: "title", type: "text" }] },
});
const badOp = { type: "enable_brick", opId: "op-bad", brick: "no-such-brick" };

async function holder(name: string): Promise<{ org_id: string; current_revision: number } | null> {
  await ensureStudioD1Schema(studioEnv.STUDIO_DB);
  return studioEnv.STUDIO_DB.prepare("SELECT org_id, current_revision FROM projects WHERE project_id = ?").bind(name).first();
}

async function entitiesOf(req: Req, name: string): Promise<{ revision: number; entities: string[] }> {
  const res = await req(`/api/projects/${name}`);
  expect(res.status, await res.clone().text()).toBe(200);
  const body = (await res.json()) as { revision: number; state: { entities?: Array<{ name: string }> } };
  return { revision: body.revision, entities: (body.state.entities ?? []).map((e) => e.name) };
}

const mcpCall = (tool: string, args: Record<string, unknown>) => post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } });

/** Requests about a project that does not exist, each refused: by its body, by the checks of the change, or as a 404. */
const REFUSED: ReadonlyArray<[label: string, path: (p: string) => string, init: (p: string) => RequestInit]> = [
  ["ops: not JSON", (p) => `/api/projects/${p}/ops`, () => post("{")],
  ["ops: no ops field", (p) => `/api/projects/${p}/ops`, () => post({})],
  ["ops: empty list", (p) => `/api/projects/${p}/ops`, () => post({ ops: [] })],
  ["ops: a change that does not fit", (p) => `/api/projects/${p}/ops`, () => post({ ops: [badOp] })],
  ["ops: one good, one bad", (p) => `/api/projects/${p}/ops`, () => post({ ops: [addEntity("half_items"), badOp] })],
  ["ops: a newer base revision", (p) => `/api/projects/${p}/ops`, () => post({ baseRevision: 4, ops: [addEntity("later_items")] })],
  ["proposals: not JSON", (p) => `/api/projects/${p}/proposals`, () => post("{")],
  ["proposals: a change that does not fit", (p) => `/api/projects/${p}/proposals`, () => post({ ops: [badOp] })],
  ["import: not JSON", (p) => `/api/projects/${p}/import`, () => post("{")],
  ["import: not a blueprint", (p) => `/api/projects/${p}/import`, () => post({ bundle: { nothing: true } })],
  ["API import: not JSON", (p) => `/api/projects/${p}/integrations/import/proposal`, () => post("{")],
  [
    "API import preview",
    (p) => `/api/projects/${p}/integrations/import/preview`,
    () => ({ method: "POST", headers: { "content-type": "text/plain" }, body: "openapi" }),
  ],
  ["secret: no value", (p) => `/api/projects/${p}/secrets`, () => post({ ref: "sec_first_key" })],
  ["secret: a bad handle", (p) => `/api/projects/${p}/secrets`, () => post({ ref: "NOT A REF", label: "x", value: "v-123456" })],
  ["connection: empty", (p) => `/api/projects/${p}/connections`, () => post({})],
  ["MCP: missing arguments", () => "/api/mcp", (p) => mcpCall("apply_ops", { project: p })],
  ["MCP: a change that does not fit", () => "/api/mcp", (p) => mcpCall("apply_ops", { project: p, baseRevision: 0, ops: [badOp] })],
  ["MCP: an unknown brick", () => "/api/mcp", (p) => mcpCall("enable_brick", { project: p, bricks: ["no-such-brick"] })],
  ["MCP: a connection request without a reason", () => "/api/mcp", (p) => mcpCall("request_connection", { project: p, provider: "slack", reason: "" })],
  ["MCP: deploy", () => "/api/mcp", (p) => mcpCall("deploy_apply", { project: p, env: "preview" })],
  ["proposal accept", (p) => `/api/projects/${p}/proposals/prop_none/accept`, () => post({})],
  ["proposal reject", (p) => `/api/projects/${p}/proposals/prop_none/reject`, () => post({})],
  ["revert", (p) => `/api/projects/${p}/revert`, () => post({ targetRevision: 0 })],
  ["build", (p) => `/api/projects/${p}/build`, () => post({})],
  ["run", (p) => `/api/projects/${p}/workflows/wf/runs`, () => post({})],
  ["test step", (p) => `/api/projects/${p}/workflows/wf/nodes/n1/test-step`, () => post({})],
  ["rerun", (p) => `/api/projects/${p}/runs/run_none/rerun`, () => post({})],
  ["prune", (p) => `/api/projects/${p}/runs/prune`, () => post({})],
  ["pin", (p) => `/api/projects/${p}/workflows/wf/nodes/n1/pin`, () => send("PUT", { output: { a: 1 } })],
  ["unpin", (p) => `/api/projects/${p}/workflows/wf/nodes/n1/pin`, () => ({ method: "DELETE" })],
  ["OAuth start", (p) => `/api/projects/${p}/connections/oauth/slack/start`, () => post({})],
  ["connection request", (p) => `/api/projects/${p}/connections/requests`, () => post({ app: "slack" })],
  ["connection test", (p) => `/api/projects/${p}/connections/sec_none/test`, () => post({})],
  ["connection reauthorize", (p) => `/api/projects/${p}/connections/sec_none/reauthorize`, () => post({})],
  ["connection delete", (p) => `/api/projects/${p}/connections/sec_none`, () => ({ method: "DELETE" })],
  ["secret delete", (p) => `/api/projects/${p}/secrets/sec_none`, () => ({ method: "DELETE" })],
  ["plan", (p) => `/api/projects/${p}/environments/preview/plan`, () => post({})],
  ["deploy", (p) => `/api/projects/${p}/environments/preview/deploy`, () => post({})],
  ["promote", (p) => `/api/projects/${p}/environments/production/promote`, () => post({})],
  ["rollback", (p) => `/api/projects/${p}/environments/preview/rollback`, () => post({ dryRun: true })],
  ["sandbox deploy", (p) => `/api/projects/${p}/sandbox/deploy`, () => post({})],
  ["sandbox promote", (p) => `/api/projects/${p}/sandbox/promote-to-byoc`, () => post({})],
  ["drift", (p) => `/api/projects/${p}/environments/preview/check-drift`, () => post({ simulateOutOfBand: true })],
  ["data seed", (p) => `/api/projects/${p}/environments/preview/data/seed`, () => post({ tables: {} })],
  ["telemetry reconcile", (p) => `/api/projects/${p}/telemetry/reconcile`, () => post({})],
];

describe("a refused request leaves no project", () => {
  test("every write about a project that does not exist, and the name stays free for another organization", async () => {
    const a = await signIn();
    const b = await signIn();
    for (const [label, path, init] of REFUSED) {
      const name = newName("refused");
      const res = await a.req(path(name), init(name));
      const text = await res.text();
      if (path(name) === "/api/mcp") expect(text, label).toMatch(/"isError":true|"error":/);
      else expect([400, 404, 409, 422], `${label}: ${res.status} ${text}`).toContain(res.status);
      expect(await holder(name), label).toBeNull();
    }
    // Nothing of it stays that would hold the name, the project's Blueprint object and the audit log included.
    for (const [label, path, init] of REFUSED) {
      const name = newName("free");
      await a.req(path(name), init(name));
      const first = await b.req(`/api/projects/${name}/ops`, post({ ops: [addEntity("own_items")] }));
      expect(first.status, `${label}: ${await first.clone().text()}`).toBe(200);
      expect(await holder(name), label).toEqual({ org_id: b.orgId, current_revision: 1 });
      expect(await entitiesOf(b.req, name), label).toEqual({ revision: 1, entities: ["own_items"] });
    }
  }, 180_000);
});

describe("a first write still creates the project", () => {
  test("an edit, a proposal, an import, a secret and a connection", async () => {
    const a = await signIn();
    const source = newName("source");
    expect((await a.req(`/api/projects/${source}/ops`, post({ ops: [addEntity("source_items")] }))).status).toBe(200);
    const bundle = await (await a.req(`/api/projects/${source}/export`)).json();
    const first: ReadonlyArray<[string, (p: string) => string, unknown, number]> = [
      ["edit", (p) => `/api/projects/${p}/ops`, { ops: [addEntity("first_items")] }, 1],
      ["edit as a proposal", (p) => `/api/projects/${p}/ops`, { mode: "propose", ops: [addEntity("first_items")] }, 0],
      ["proposal", (p) => `/api/projects/${p}/proposals`, { ops: [addEntity("first_items")] }, 0],
      ["import", (p) => `/api/projects/${p}/import`, { bundle }, 1],
      ["secret", (p) => `/api/projects/${p}/secrets`, { ref: "sec_first_key", label: "First", value: "value-123456" }, 0],
      ["connection", (p) => `/api/projects/${p}/connections`, { ref: "sec_first_conn", app: "slack", value: "value-123456" }, 0],
      ["connection request", (p) => `/api/projects/${p}/connections/requests`, { app: "slack", reason: "Post a message", scopes: [] }, 0],
    ];
    for (const [label, path, body, revision] of first) {
      const name = newName("first");
      const res = await a.req(path(name), post(body));
      expect(res.status, `${label}: ${await res.clone().text()}`).toBeLessThan(300);
      expect(await holder(name), label).toEqual({ org_id: a.orgId, current_revision: revision });
      // The next write finds the project.
      const next = await a.req(`/api/projects/${name}/ops`, post({ ops: [addEntity("next_items")] }));
      expect(next.status, `${label}: ${await next.clone().text()}`).toBe(200);
    }
  }, 60_000);

  test("an agent's first tool call for a signed-in person", async () => {
    const a = await signIn();
    for (const [tool, args] of [
      ["apply_ops", { baseRevision: 0, ops: [addEntity("agent_items")] }],
      ["enable_brick", { bricks: ["core-auth"] }],
      ["request_connection", { provider: "slack", reason: "Post a message" }],
    ] as const) {
      const name = newName("agent");
      const res = await a.req("/api/mcp", mcpCall(tool, { project: name, ...args }));
      const text = await res.text();
      expect(text, text).not.toMatch(/"isError":true/);
      expect(res.status, text).toBe(200);
      expect((await holder(name))?.org_id, tool).toBe(a.orgId);
    }
  });
});

/** The Blueprint objects, with `before` run once right before the first request to `path`. */
function blueprintsInterruptedAt(path: string, before: () => Promise<void>): StudioApiEnv {
  const real = studioEnv.BLUEPRINT_DO;
  let fired = false;
  const namespace = {
    idFromName: (name: string) => real.idFromName(name),
    get: (id: DurableObjectId) => ({
      fetch: async (input: string, init?: RequestInit) => {
        if (!fired && new URL(input).pathname === path) {
          fired = true;
          await before();
        }
        return real.get(id).fetch(input, init);
      },
    }),
  };
  return { ...studioEnv, BLUEPRINT_DO: namespace as unknown as StudioApiEnv["BLUEPRINT_DO"] };
}

/** STUDIO_DB, with `before` run once right before the first statement that starts with `sql`. */
function dbInterruptedAt(sql: string, before: () => Promise<void>): D1Like {
  let fired = false;
  return new Proxy(studioEnv.STUDIO_DB, {
    get(target, prop) {
      if (prop !== "prepare") {
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
      return (query: string) => {
        const statement = target.prepare(query);
        if (fired || !query.trim().startsWith(sql)) return statement;
        return {
          bind: (...values: unknown[]) => ({
            first: async () => {
              if (!fired) {
                fired = true;
                await before();
              }
              return statement.bind(...values).first();
            },
          }),
        };
      };
    },
  });
}

describe("two organizations and one name", () => {
  test("first writes at the same time: one gets the project, the other is refused and writes nothing", async () => {
    const [a, b] = [await signIn(), await signIn()];
    for (let round = 0; round < 5; round += 1) {
      const name = newName("race");
      const [ra, rb] = await Promise.all([
        a.req(`/api/projects/${name}/ops`, post({ ops: [addEntity("a_items")] })),
        b.req(`/api/projects/${name}/ops`, post({ ops: [addEntity("b_items")] })),
      ]);
      expect([ra.status, rb.status].sort()).toEqual([200, 403]);
      const [winner, entity] = ra.status === 200 ? [a, "a_items"] : [b, "b_items"];
      expect(await holder(name)).toEqual({ org_id: winner.orgId, current_revision: 1 });
      expect(await entitiesOf(winner.req, name)).toEqual({ revision: 1, entities: [entity] });
    }
  });

  for (const [label, body, path] of [
    ["from a template", { templateId: "ai-credits-saas" }, "/import"],
    ["blank", {}, "/init"],
  ] as const) {
    test(`a project made ${label}, removed and made by another organization during its set-up, is not written into`, async () => {
      const [a, b] = [await signIn(), await signIn()];
      const name = newName("setup");
      const racing = blueprintsInterruptedAt(path, async () => {
        const gone = await a.req(`/api/projects/${name}`, send("DELETE", { confirmProject: name }));
        expect(gone.status, await gone.clone().text()).toBe(200);
        expect((await b.req(`/api/orgs/${b.orgId}/projects`, post({ project: name }))).status).toBe(201);
      });
      const res = await a.req(`/api/orgs/${a.orgId}/projects`, post({ project: name, ...body }), racing);
      expect(res.status, await res.clone().text()).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("PROJECT_ALREADY_EXISTS");
      expect(await holder(name)).toEqual({ org_id: b.orgId, current_revision: 0 });
      expect(await entitiesOf(b.req, name)).toEqual({ revision: 0, entities: [] });
      expect(await studioEnv.STUDIO_DB.prepare("SELECT 1 AS x FROM studio_project_templates WHERE project_id = ?").bind(name).first()).toBeNull();
      // The new project's own organization writes to it as usual.
      expect((await b.req(`/api/projects/${name}/ops`, post({ ops: [addEntity("b_items")] }))).status).toBe(200);
    });
  }

  test("an edit of a project that is removed, or another organization's, by the time it is written", async () => {
    const [a, b] = [await signIn(), await signIn()];
    for (const madeAgain of [false, true]) {
      const name = newName("late");
      expect((await a.req(`/api/orgs/${a.orgId}/projects`, post({ project: name }))).status).toBe(201);
      const racing = blueprintsInterruptedAt("/ops", async () => {
        expect((await a.req(`/api/projects/${name}`, send("DELETE", { confirmProject: name }))).status).toBe(200);
        if (madeAgain) expect((await b.req(`/api/orgs/${b.orgId}/projects`, post({ project: name }))).status).toBe(201);
      });
      const res = await a.req(`/api/projects/${name}/ops`, post({ ops: [addEntity("late_items")] }), racing);
      expect(res.status, await res.clone().text()).toBe(madeAgain ? 403 : 404);
      expect(await holder(name)).toEqual(madeAgain ? { org_id: b.orgId, current_revision: 0 } : null);
      if (madeAgain) expect(await entitiesOf(b.req, name)).toEqual({ revision: 0, entities: [] });
    }
  });

  test("a pinned output, and its removal, do not reach another organization's project", async () => {
    const [a, b] = [await signIn(), await signIn()];
    for (const method of ["PUT", "DELETE"]) {
      const name = newName("pin");
      const pin = `/api/projects/${name}/workflows/wf/nodes/n1/pin`;
      expect((await a.req(`/api/orgs/${a.orgId}/projects`, post({ project: name }))).status).toBe(201);
      const racing = blueprintsInterruptedAt("/pins", async () => {
        expect((await a.req(`/api/projects/${name}`, send("DELETE", { confirmProject: name }))).status).toBe(200);
        expect((await b.req(`/api/orgs/${b.orgId}/projects`, post({ project: name }))).status).toBe(201);
        if (method === "DELETE") expect((await b.req(pin, send("PUT", { output: { own: 1 } }))).status).toBe(200);
      });
      const res = await a.req(pin, method === "PUT" ? send("PUT", { output: { other: 1 } }) : { method }, racing);
      expect(res.status, await res.clone().text()).toBe(403);
      const pins = await (await b.req(`/api/projects/${name}/workflows/wf/pins`)).text();
      if (method === "PUT") expect(pins).not.toContain("other");
      else expect(pins).toContain("own");
    }
  });

  for (const [kind, body] of [
    ["secrets", { ref: "sec_late_key", label: "Late", value: "value-123456" }],
    ["connections", { ref: "sec_late_key", app: "slack", value: "value-123456" }],
  ] as const) {
    test(`a value saved under ${kind} while the project changes hands is not saved`, async () => {
      const [a, b] = [await signIn(), await signIn()];
      const name = newName("value");
      expect((await a.req(`/api/orgs/${a.orgId}/projects`, post({ project: name }))).status).toBe(201);
      const racing = {
        ...studioEnv,
        STUDIO_DB: dbInterruptedAt("SELECT sandbox_id FROM studio_sandboxes", async () => {
          expect((await a.req(`/api/projects/${name}`, send("DELETE", { confirmProject: name }))).status).toBe(200);
          expect((await b.req(`/api/orgs/${b.orgId}/projects`, post({ project: name }))).status).toBe(201);
        }),
      };
      const res = await a.req(`/api/projects/${name}/${kind}`, post(body), racing);
      expect(res.status, await res.clone().text()).toBe(404);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("PROJECT_NOT_FOUND");
      expect(await (await b.req(`/api/projects/${name}/secrets`)).text()).not.toContain("sec_late_key");
      for (const table of ["px_connections", "studio_secret_vault", "studio_connections_metadata"])
        expect(await studioEnv.STUDIO_DB.prepare(`SELECT 1 AS x FROM ${table} WHERE project_id = ?`).bind(name).first(), table).toBeNull();
    });
  }

  test("a secret a deploy generates is stored only for the project's own organization", async () => {
    const [a, b] = [await signIn(), await signIn()];
    const name = newName("generated");
    expect((await b.req(`/api/orgs/${b.orgId}/projects`, post({ project: name }))).status).toBe(201);
    const store = (orgId: string) =>
      storeGeneratedSecrets({
        db: studioEnv.STUDIO_DB,
        vaultKey: studioEnv.PX_VAULT_KEY,
        orgId,
        project: name,
        actorId: "u1",
        secrets: [{ name: "APP_SECRET", requiredByBrick: "core-auth" }],
      });
    await expect(store(a.orgId)).rejects.toMatchObject({ status: 404 });
    expect(await studioEnv.STUDIO_DB.prepare("SELECT 1 AS x FROM studio_secret_vault WHERE project_id = ?").bind(name).first()).toBeNull();
    expect((await store(b.orgId)).map((s) => s.created)).toEqual([true]);
  });

  test("two first secrets of one organization: the later one finds the project the earlier one made", async () => {
    const a = await signIn();
    const name = newName("twice");
    const secret = (ref: string) => post({ ref, label: ref, value: "value-123456" });
    const racing = {
      ...studioEnv,
      STUDIO_DB: dbInterruptedAt("SELECT sandbox_id FROM studio_sandboxes", async () => {
        expect((await a.req(`/api/projects/${name}/secrets`, secret("sec_first_key"))).status).toBeLessThan(300);
      }),
    };
    const res = await a.req(`/api/projects/${name}/secrets`, secret("sec_second_key"), racing);
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    expect((await holder(name))?.org_id).toBe(a.orgId);
  });

  test("an agent's tool says why when the name can't be taken by the time it writes", async () => {
    const a = await signIn();
    for (const [tool, args] of [
      ["apply_ops", { baseRevision: 0, ops: [addEntity("agent_items")] }],
      ["enable_brick", { bricks: ["core-auth"] }],
    ] as const) {
      const name = newName("marked");
      const racing = blueprintsInterruptedAt("/ops", async () => {
        await studioEnv.STUDIO_DB.prepare("INSERT INTO studio_project_purges (project_id, org_id, requested_at) VALUES (?, 'org_gone', ?)")
          .bind(name, new Date().toISOString())
          .run();
      });
      const res = await a.req("/api/mcp", mcpCall(tool, { project: name, ...args }), racing);
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(text, tool).toContain("create the project first");
      expect(await holder(name), tool).toBeNull();
    }
  });

  test("a project emptied while its holder is looked up: the holder is looked up again", async () => {
    await ensureStudioD1Schema(studioEnv.STUDIO_DB);
    const name = newName("again");
    const now = new Date().toISOString();
    await studioEnv.STUDIO_DB.prepare(
      "INSERT INTO projects (project_id, org_id, current_revision, semantic_hash, updated_at) VALUES (?, 'org_first', 0, 'h', ?)",
    )
      .bind(name, now)
      .run();
    const stub = studioEnv.BLUEPRINT_DO.get(studioEnv.BLUEPRINT_DO.idFromName(name));
    let lookups = 0;
    const status = await runInDurableObject(stub, async (instance) => {
      const object = instance as unknown as { env: StudioApiEnv; fetch: (request: Request) => Promise<Response> };
      const realEnv = object.env;
      const db = realEnv.STUDIO_DB;
      const racing: D1Like = new Proxy(db, {
        get(target, prop) {
          if (prop !== "prepare") {
            const value = Reflect.get(target, prop) as unknown;
            return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          }
          return (query: string) => {
            const statement = target.prepare(query);
            if (query !== "SELECT org_id FROM projects WHERE project_id = ? LIMIT 1") return statement;
            return {
              bind: (...values: unknown[]) => ({
                first: async () => {
                  const row = await statement.bind(...values).first();
                  lookups += 1;
                  if (lookups === 1) {
                    // The answer is on its way while the project changes hands and is emptied for its new holder.
                    await db.prepare("UPDATE projects SET org_id = 'org_second' WHERE project_id = ?").bind(name).run();
                    await object.fetch(new Request("http://blueprint-do/purge", post({ project: name, claimedByOrgId: "org_second" })));
                  }
                  return row;
                },
              }),
            };
          };
        },
      });
      object.env = { ...realEnv, STUDIO_DB: racing };
      try {
        const write = { project: name, orgId: "org_first", author: { type: "human", id: "u1" }, ops: [addEntity("late_items")] };
        return (await object.fetch(new Request("http://blueprint-do/ops", post(write)))).status;
      } finally {
        object.env = realEnv;
      }
    });
    expect(status).toBe(403);
    expect(lookups).toBe(2);
    expect(await holder(name)).toEqual({ org_id: "org_second", current_revision: 0 });
  });

  test("an edit whose project is removed and made again by the same organization is not answered as saved", async () => {
    await ensureStudioD1Schema(studioEnv.STUDIO_DB);
    const db = studioEnv.STUDIO_DB;
    const name = newName("remade");
    const make = () =>
      db
        .prepare("INSERT INTO projects (project_id, org_id, current_revision, semantic_hash, updated_at) VALUES (?, 'org_first', 0, 'h', 'now')")
        .bind(name)
        .run();
    await make();
    const stub = studioEnv.BLUEPRINT_DO.get(studioEnv.BLUEPRINT_DO.idFromName(name));
    for (const moment of ["before", "after", "refused"] as const) {
      const status = await runInDurableObject(stub, async (instance) => {
        const object = instance as unknown as { env: StudioApiEnv; fetch: (request: Request) => Promise<Response> };
        const realEnv = object.env;
        const purge = (claimedByOrgId: string | null) => object.fetch(new Request("http://blueprint-do/purge", post({ project: name, claimedByOrgId })));
        const remake = async () => {
          // An emptying that is refused, because the project is there, takes nothing with it.
          if (moment === "refused") return void expect((await purge(null)).status).toBe(409);
          await db.prepare("DELETE FROM projects WHERE project_id = ?").bind(name).run();
          await make();
          expect((await purge("org_first")).status).toBe(200);
        };
        let remade = false;
        const once = async () => {
          if (!remade) await ((remade = true), remake());
        };
        const racing: D1Like = new Proxy(realEnv.STUDIO_DB, {
          get(target, prop) {
            const value = Reflect.get(target, prop) as unknown;
            if (prop !== "prepare") return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
            return (query: string) => {
              const statement = target.prepare(query);
              if (!query.startsWith("UPDATE projects SET current_revision")) return statement;
              return {
                bind: (...values: unknown[]) => ({
                  run: async () => {
                    if (moment === "before") await once();
                    const answer = await statement.bind(...values).run();
                    if (moment === "after") await once();
                    return answer;
                  },
                }),
              };
            };
          },
        });
        object.env = { ...realEnv, STUDIO_DB: racing };
        try {
          const write = { project: name, orgId: "org_first", author: { type: "human", id: "u1" }, ops: [addEntity("lost_items")] };
          return (await object.fetch(new Request("http://blueprint-do/ops", post(write)))).status;
        } finally {
          object.env = realEnv;
        }
      });
      expect(status, moment).toBe(moment === "refused" ? 200 : 404);
    }
  });
});
