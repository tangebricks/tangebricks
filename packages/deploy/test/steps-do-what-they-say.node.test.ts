import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { assemble } from "@tangebricks/assembler";
import { buildExecutorsFromCatalog, buildRegistryFromCatalog, runGraph } from "@tangebricks/runtime";
import type { Graph, RunResult } from "@tangebricks/runtime";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import { catalog } from "../../assembler/catalog.generated.ts";
import { OUT_DIR, writeProject } from "../../../test/support/emitted.ts";
import { bundleWorker } from "../src/bundle.ts";
import { createDeployBricks } from "../src/worker/catalog-bricks.ts";
import { APP_WORKSPACE, GRAPH_MIGRATIONS, GRAPH_TABLE, WORKFLOW_BINDING, WORKFLOW_CLASS, runStoredGraph } from "../src/worker/graph-run.ts";
import type { StepLike } from "../src/worker/graph-run.ts";
import { WORKFLOW_RUNS_PATH, signControlPlaneRequest } from "../src/worker/proof-routes.ts";

// Story 14.50: a workflow step does what it says. An assembled app is bundled as a deploy uploads it and run in workerd
// with a real local D1 and the real Workflow engine. A step that says it wrote something must have changed the database;
// one with nothing real behind it must fail.
const KEY = "steps-test-key-0123456789abcdef";
const SIGNING_SECRET = "steps-test-signing-secret-0123456789";
const WS_A = "ws-a";
const WS_B = "ws-b";
const OWNER_A = "user-a";
const OWNER_B = "user-b";
const CUSTOMER_A = "11111111-1111-4111-8111-111111111111";
const CUSTOMER_B = "22222222-2222-4222-8222-222222222222";

const ENTITIES = [
  { name: "customers", fields: [{ name: "name", type: "text", required: true }] },
  {
    name: "orders",
    fields: [
      { name: "title", type: "text", required: true, maxLength: 20 },
      { name: "total", type: "money", currencies: ["INR", "USD"], required: true },
      { name: "due_on", type: "date", required: true },
      { name: "customer_id", type: "relation", relation: "customers", required: true },
      { name: "status", type: "enum", values: ["open", "done"] },
      { name: "paid", type: "boolean" },
      { name: "quantity", type: "number", min: 1, max: 10 },
    ],
  },
] as const;
const BLUEPRINT = {
  project: "steps-do-what-they-say",
  bricks: [
    "multi-workspace",
    { id: "core-auth", config: { authProfile: "paid" } },
    "dynamic-entities",
    "credit-wallet",
    "omnichannel-outbound",
    "in-app-notifications",
    "queue-jobs",
  ],
  entities: ENTITIES,
};
const ORDER = {
  title: "First order",
  total: { amount: 1999, currency: "INR" },
  due_on: "2027-02-28",
  customer_id: CUSTOMER_A,
  status: "open",
  paid: true,
  quantity: 2,
};
const NOTE = { userId: OWNER_A, title: "Order in", body: "An order came in", type: "success", actionUrl: "/orders", metadata: { order: 1 } };

const oneStep = (type: string, data: Record<string, unknown> = {}): Graph => ({
  nodes: [
    { id: "t", type: "trigger.manual", data: {} },
    // Passes the payload on as it is, to a step whose input is an object too.
    { id: "pass", type: "core.noop", data: {} },
    { id: "step", type, data },
  ],
  edges: [
    { id: "e0", source: "t", sourceHandle: "out", target: "pass", targetHandle: "in" },
    { id: "e", source: "pass", sourceHandle: "out", target: "step", targetHandle: "in" },
  ],
});

let mf: Miniflare;
let db: D1Like;
let declaredEntities: unknown;

const rows = async <T = Record<string, unknown>>(sql: string, ...values: unknown[]) =>
  (
    await db
      .prepare(sql)
      .bind(...values)
      .all<T>()
  ).results;

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = (await mf.dispatchFetch(`http://deployed.invalid${path}`, {
    method,
    headers: { "x-poc-key": KEY, "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  } as never)) as unknown as Response;
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // not JSON
  }
  return { status: res.status, json, text };
}

async function saveGraph(id: string, graph: Graph) {
  await db
    .prepare(
      `INSERT INTO ${GRAPH_TABLE} (workspace_id, id, graph, updated_at) VALUES (?1, ?2, ?3, 'test') ON CONFLICT(workspace_id, id) DO UPDATE SET graph = excluded.graph`,
    )
    .bind(APP_WORKSPACE, id, JSON.stringify(graph))
    .run();
}

/** One run in the deployed Workflow, started the signed way, waited for. */
async function deployedRun(graph: Graph, payload: unknown, workspaceId = WS_A): Promise<RunResult> {
  await saveGraph("g", graph);
  const text = JSON.stringify({ requestId: crypto.randomUUID(), graphId: "g", workspaceId, payload });
  const started = await call("POST", WORKFLOW_RUNS_PATH, text, await signControlPlaneRequest(SIGNING_SECRET, "POST", WORKFLOW_RUNS_PATH, text));
  expect(started.status, started.text).toBe(202);
  const path = `/poc/runs/${String(started.json.id)}`;
  const deadline = Date.now() + 40_000;
  for (;;) {
    const now = (await call("GET", path, undefined, await signControlPlaneRequest(SIGNING_SECRET, "GET", path))).json;
    if (["complete", "errored", "terminated"].includes(String(now.status))) {
      expect(now.status, JSON.stringify(now)).toBe("complete");
      return now.output as RunResult;
    }
    if (Date.now() > deadline) throw new Error(`the run did not finish: ${JSON.stringify(now)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Every row of every table of the app, without the run bookkeeping. */
async function contents(): Promise<Record<string, string>> {
  const tables = await rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'");
  const out: Record<string, string> = {};
  for (const { name } of tables) {
    if (/^(sqlite_|_cf_|px_|poc_|_projectx)/.test(name)) continue;
    out[name] = JSON.stringify(await rows(`SELECT * FROM "${name}" ORDER BY rowid`));
  }
  return out;
}

beforeAll(async () => {
  const assembled = assemble(BLUEPRINT, catalog);
  if (!assembled.ok) throw new Error(assembled.errors.join("; "));
  declaredEntities = JSON.parse(assembled.files["src/entities.json"]!);
  const projectDir = join(OUT_DIR, "deploy-test", "steps-do-what-they-say");
  await writeProject(projectDir, assembled.files);
  const bundle = await bundleWorker({ projectDir, demoHtml: "<!doctype html>", resolveRepoBricks: true });
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: bundle.code,
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: ["DB"],
      bindings: {
        POC_ACCESS_KEY: KEY,
        PX_TELEMETRY_SECRET: SIGNING_SECRET,
        BETTER_AUTH_SECRET: "test-only-better-auth-secret-0123456789abcdef",
      },
      workflows: { [WORKFLOW_BINDING]: { name: "steps-do-what-they-say", className: WORKFLOW_CLASS } },
    } as never),
  );
  await mf.ready;
  db = (await mf.getD1Database("DB")) as unknown as D1Like;
  for (const path of Object.keys(assembled.files)
    .filter((p) => p.startsWith("migrations/"))
    .sort())
    await applyMigration(db, assembled.files[path]!);
  for (const m of GRAPH_MIGRATIONS) await applyMigration(db, m.sql);
  for (const [ws, user] of [
    [WS_A, OWNER_A],
    [WS_B, OWNER_B],
  ] as const) {
    await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, ?, ?)").bind(ws, ws, user).run();
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')").bind(ws, user).run();
    await db.prepare("INSERT INTO credit_wallets (workspace_id, balance_milli) VALUES (?, 100000)").bind(ws).run();
  }
  for (const [id, ws] of [
    [CUSTOMER_A, WS_A],
    [CUSTOMER_B, WS_B],
  ] as const)
    await db.prepare("INSERT INTO ent_customers (id, workspace_id, name) VALUES (?, ?, 'Customer')").bind(id, ws).run();
  await db
    .prepare(
      "INSERT INTO msg_channels (id, workspace_id, channel_type, provider, sender_address, verified, workflow_send_allowed) VALUES ('ch', ?, 'email', 'outbox', 'app@example.test', 1, 1)",
    )
    .bind(WS_A)
    .run();
}, 180_000);
afterAll(async () => {
  await mf?.dispose();
});

const asRoute = { "x-test-user": OWNER_A, "x-workspace-id": WS_A };
const withoutIdentity = (row: Record<string, unknown>) => {
  const { id: _id, created_at: _created, updated_at: _updated, ...rest } = row;
  return rest;
};

describe("dynamic-entities.create_record in a deployed app", () => {
  test("writes the row POST /api/<entity> writes, in the run's workspace, and answers it", async () => {
    const route = await call("POST", "/api/orders", ORDER, asRoute);
    expect(route.status, route.text).toBe(201);
    const run = await deployedRun(oneStep("dynamic-entities.create_record", { entity: "orders" }), {
      ...ORDER,
      workspace_id: WS_B,
      id: CUSTOMER_B,
      made_up: 1,
    });
    expect(run.failed).toEqual({});
    const out = run.outputs.step!.out as { entity: string; created: boolean; record: Record<string, unknown> };
    expect(out).toMatchObject({ entity: "orders", created: true });

    const byRoute = route.json.item as Record<string, unknown>;
    const stored = await rows("SELECT * FROM ent_orders ORDER BY rowid");
    expect(stored).toHaveLength(2);
    expect(stored.map((r) => r.workspace_id)).toEqual([WS_A, WS_A]);
    expect(withoutIdentity(stored[1]!)).toEqual(withoutIdentity(stored[0]!));
    expect(stored[1]!.id).toBe(out.record.id);
    expect(withoutIdentity(out.record)).toEqual(withoutIdentity(byRoute));
    // The routes read and change it like any other record.
    const read = await call("GET", `/api/orders/${String(out.record.id)}`, undefined, asRoute);
    expect(read.json.item).toEqual(out.record);
  });

  test.each([
    ["a missing required field", { ...ORDER, title: undefined }, "title"],
    ["text that is too long", { ...ORDER, title: "x".repeat(21) }, "title"],
    ["a day that does not exist", { ...ORDER, due_on: "2027-02-30" }, "due_on"],
    ["an amount with a fraction", { ...ORDER, total: { amount: 19.99, currency: "INR" } }, "total.amount"],
    ["another currency", { ...ORDER, total: { amount: 1, currency: "EUR" } }, "total.currency"],
    ["an unknown enum value", { ...ORDER, status: "lost" }, "status"],
    ["a number out of range", { ...ORDER, quantity: 11 }, "quantity"],
    ["a relation to a record of another workspace", { ...ORDER, customer_id: CUSTOMER_B }, "customer_id"],
    ["a list instead of a record", [ORDER], "body"],
  ])("refuses %s as the route does, names the field and writes nothing", async (_name, input, field) => {
    const before = await contents();
    const route = await call("POST", "/api/orders", input, asRoute);
    expect(route.status).toBe(400);
    const run = await deployedRun(oneStep("dynamic-entities.create_record", { entity: "orders" }), input);
    expect(run.ok).toBe(false);
    expect(run.failed.step).toContain(`VALIDATION_ERROR: ${(route.json.error as { message: string }).message}`);
    expect(run.failed.step).toContain(`${field}: `);
    expect(await contents()).toEqual(before);
  });

  test.each([[{ entity: "nothing_like_it" }], [{}]])("fails for an entity the app does not declare (%j)", async (data) => {
    const before = await contents();
    const run = await deployedRun(oneStep("dynamic-entities.create_record", data), ORDER);
    expect(run.failed.step).toMatch(/UNKNOWN_ENTITY: .*customers, orders/);
    expect(await contents()).toEqual(before);
  });
});

describe("a workspace that is gone or suspended", () => {
  test("neither step writes for a suspended one, as the routes do not", async () => {
    const ws = "ws-suspended";
    await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id, suspended) VALUES (?, ?, ?, 1)").bind(ws, ws, OWNER_A).run();
    await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES (?, ?, 'owner')").bind(ws, OWNER_A).run();
    const before = await contents();
    for (const [path, type, data, input] of [
      ["/api/customers", "dynamic-entities.create_record", { entity: "customers" }, { name: "Late" }],
      ["/api/notifications", "in-app-notifications.send", {}, NOTE],
    ] as const) {
      expect((await call("POST", path, input, { ...asRoute, "x-workspace-id": ws })).status, path).toBe(403);
      expect((await deployedRun(oneStep(type, data), input, ws)).failed.step).toMatch(/WORKSPACE_SUSPENDED/);
    }
    expect(await contents()).toEqual(before);
  });

  test("create_record writes nothing for one that was deleted", async () => {
    const before = await contents();
    const run = await deployedRun(oneStep("dynamic-entities.create_record", { entity: "customers" }), { name: "Late" }, "ws-gone");
    expect(run.failed.step).toMatch(/NO_WORKSPACE/);
    expect(await contents()).toEqual(before);
  });
});

describe("in-app-notifications.send in a deployed app", () => {
  test("stores what POST /api/notifications stores, for a member of the run's workspace, who then sees it", async () => {
    const route = await call("POST", "/api/notifications", NOTE, asRoute);
    expect(route.status, route.text).toBe(201);
    const run = await deployedRun(oneStep("in-app-notifications.send"), NOTE);
    expect(run.failed).toEqual({});
    const out = run.outputs.step!.out as { delivered: boolean; notification: { id: string } };
    expect(out.delivered).toBe(true);
    const list = (await call("GET", "/api/notifications", undefined, asRoute)).json.notifications as Array<Record<string, unknown>>;
    expect(list).toHaveLength(2);
    const [byRoute, byStep] = [route.json.notification as Record<string, unknown>, list.find((n) => n.id === out.notification.id)!];
    expect(withoutIdentity(byStep)).toEqual(withoutIdentity(byRoute));
  });

  test.each([
    ["somebody of another workspace", { ...NOTE, userId: OWNER_B }, /NOT_A_MEMBER/],
    ["nobody", { ...NOTE, userId: undefined }, /VALIDATION_ERROR: userId/],
    ["a notification without a title", { ...NOTE, title: undefined }, /VALIDATION_ERROR: title/],
    ["a title of spaces", { ...NOTE, title: "  " }, /VALIDATION_ERROR: title/],
    ["metadata that does not fit", { ...NOTE, metadata: { text: "x".repeat(2100) } }, /VALIDATION_ERROR: metadata/],
    ["text", "hello", /VALIDATION_ERROR/],
  ])("refuses %s and stores nothing", async (_name, input, reason) => {
    const before = await contents();
    const run = await deployedRun(oneStep("in-app-notifications.send"), input);
    expect(run.ok).toBe(false);
    expect(run.failed.step).toMatch(reason);
    expect(await contents()).toEqual(before);
  });
});

describe("once per step, also after a retry", () => {
  /** An engine that lost the answer of every node step after the step had written, and so runs it a second time. */
  const losesAnswers = (failures: string[] = []): StepLike => ({
    do: (async (name: string, a: unknown, b?: () => Promise<unknown>) => {
      const callback = (typeof a === "function" ? a : b) as () => Promise<unknown>;
      const first = await callback().catch((error: unknown) => failures.push(String(error)));
      return name.startsWith("node:") ? callback() : first;
    }) as StepLike["do"],
  });
  const run = async (graph: Graph, payload: unknown, runId: string, workspaceId = WS_A) => {
    await saveGraph("retry", graph);
    return runStoredGraph({
      step: losesAnswers(),
      db,
      params: { graphId: "retry", workspaceId, payload, runId },
      env: { DB: db },
      ...createDeployBricks({ entities: declaredEntities }),
      nonRetryable: (message) => new Error(message),
    });
  };

  test.each([
    ["dynamic-entities.create_record", { entity: "customers" }, { name: "Once" }, "ent_customers"],
    ["in-app-notifications.send", {}, NOTE, "notif_notifications"],
  ])("%s writes one row for a step that ran twice, and another for the next run", async (type, data, payload, table) => {
    const count = async () => (await rows<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0]!.n;
    const before = await count();
    const runId = crypto.randomUUID();
    const first = await run(oneStep(type, data), payload, runId);
    expect(first.failed).toEqual({});
    expect(await count()).toBe(before + 1);
    expect((await run(oneStep(type, data), payload, runId)).outputs.step).toEqual(first.outputs.step);
    expect(await count()).toBe(before + 1);
    expect((await run(oneStep(type, data), payload, crypto.randomUUID())).failed).toEqual({});
    expect(await count()).toBe(before + 2);
  });

  test("two attempts of a step at the same time write one row, also with a very long step id", async () => {
    const { executors } = createDeployBricks({ entities: declaredEntities });
    for (const [type, data, input, table] of [
      ["dynamic-entities.create_record", { entity: "customers" }, { name: "At once" }, "ent_customers"],
      ["in-app-notifications.send", {}, NOTE, "notif_notifications"],
    ] as const) {
      const nodeId = "n".repeat(300);
      const ctx = { nodeId, runId: "r", idempotencyKey: `${crypto.randomUUID()}:${nodeId}`, workspaceId: WS_A, data, inputs: { in: input }, payload: null };
      const attempt = () => executors.get(type)!({ ...ctx, secret: () => "", binding: () => db } as never);
      const before = (await rows(`SELECT id FROM ${table}`)).length;
      const [one, two] = await Promise.all([attempt(), attempt()]);
      expect(two, type).toEqual(one);
      expect((await rows(`SELECT id FROM ${table}`)).length, type).toBe(before + 1);
    }
  });

  test("a step with nothing behind it is not repeated", async () => {
    let refused = 0;
    await saveGraph("retry", oneStep("credit-wallet.credit"));
    await runStoredGraph({
      step: { do: (async (_name: string, a: unknown, b?: unknown) => ((typeof a === "function" ? a : b) as () => Promise<unknown>)()) as StepLike["do"] },
      db,
      params: { graphId: "retry", workspaceId: WS_A, payload: {}, runId: crypto.randomUUID() },
      env: { DB: db },
      ...createDeployBricks(),
      nonRetryable: (message) => (refused++, new Error(message)),
    });
    expect(refused).toBe(1);
  });

  test("the same run id in another workspace is another record, and never shows the first one", async () => {
    const runId = crypto.randomUUID();
    const graph = oneStep("dynamic-entities.create_record", { entity: "customers" });
    const a = (await run(graph, { name: "Of A" }, runId)).outputs.step!.out as { record: { id: string; name: string } };
    const b = (await run(graph, { name: "Of B" }, runId, WS_B)).outputs.step!.out as { record: { id: string; name: string } };
    expect(b.record.name).toBe("Of B");
    expect(b.record.id).not.toBe(a.record.id);
  });

  test("two steps of one run write two records", async () => {
    const graph = oneStep("dynamic-entities.create_record", { entity: "customers" });
    graph.nodes.push({ id: "step2", type: "dynamic-entities.create_record", data: { entity: "customers" } });
    graph.edges.push({ id: "e2", source: "pass", sourceHandle: "out", target: "step2", targetHandle: "in" });
    const done = await run(graph, { name: "Twice" }, crypto.randomUUID());
    expect(done.failed).toEqual({});
    expect(await rows("SELECT id FROM ent_customers WHERE name = 'Twice'")).toHaveLength(2);
  });
});

// Every writing step the catalog ships, with settings and an input it accepts. "real": it changes the database.
// "refuses": there is nothing real behind it (here), so it fails NOT_CONFIGURED. A new writing step fails the first
// test below until it is added here, and then the others until it does what it says.
type Expected = "real" | "refuses";
const WRITING_STEPS: Record<string, { data: Record<string, unknown>; input: unknown; deployed: Expected; ownApp: Expected }> = {
  "credit-wallet.debit": { data: { amount: 1 }, input: { userId: OWNER_A }, deployed: "real", ownApp: "real" },
  "credit-wallet.credit": { data: { amount: 1 }, input: { userId: OWNER_A }, deployed: "refuses", ownApp: "refuses" },
  // The package's own executor knows no declared entities; `createEntityRecordExecutor({ entities })` is what an own app wires.
  "dynamic-entities.create_record": { data: { entity: "customers" }, input: { name: "Guard" }, deployed: "real", ownApp: "refuses" },
  "in-app-notifications.send": { data: {}, input: NOTE, deployed: "real", ownApp: "real" },
  // The deployed Workflow does not wire this brick's executor; with it, the message is stored in the outbox.
  "omnichannel-outbound.send_message": {
    data: { channel: "email" },
    input: { recipient: "someone@example.test", subject: "Hi", body: "Hello" },
    deployed: "refuses",
    ownApp: "real",
  },
  "core.batch": { data: {}, input: [{ a: 1 }], deployed: "real", ownApp: "real" },
  // Its effect is the request it sends, so there is nothing in the database to look at; without liveFetch it refuses.
  "core.http_request": { data: { url: "https://example.test/hook" }, input: {}, deployed: "refuses", ownApp: "refuses" },
};

describe("no shipped step pretends", () => {
  const shipped = [
    ...Object.values(catalog.bricks).filter((b) => b.manifest.ui?.maturity !== "experimental"),
    ...Object.values(catalog.nodePacks ?? {}),
  ].flatMap((entry) => (entry.manifest.nodes ?? []).filter((n) => n.sideEffects === "write").map((n) => n.type));

  test("every writing step of the catalog is in the table above", () => {
    expect(shipped.length).toBeGreaterThan(0);
    expect(Object.keys(WRITING_STEPS).sort()).toEqual([...shipped].sort());
  });

  /** An own app that wires each package's executors itself. */
  async function ownAppRun(graph: Graph, payload: unknown): Promise<RunResult> {
    const modules: Record<string, Record<string, unknown>> = {};
    for (const [id, brick] of Object.entries(catalog.bricks))
      if ((brick.manifest.nodes ?? []).length > 0)
        modules[brick.manifest.worker.package] = (await import(`../../../bricks/${id}/src/index.ts`)) as Record<string, unknown>;
    return runGraph(graph, buildRegistryFromCatalog(catalog), buildExecutorsFromCatalog(catalog, modules), { workspaceId: WS_A, payload, env: { DB: db } });
  }

  for (const [host, run] of [
    ["deployed", deployedRun],
    ["ownApp", ownAppRun],
  ] as const) {
    test.each(Object.entries(WRITING_STEPS))(`${host}: %s changes the database or fails`, async (type, step) => {
      const before = await contents();
      const result = await run(oneStep(type, step.data), step.input);
      const after = await contents();
      if (step[host] === "real") {
        expect(result.failed).toEqual({});
        expect(after).not.toEqual(before);
      } else {
        expect(result.failed.step).toMatch(/^(\w+Error: )?NOT_CONFIGURED: /);
        expect(after).toEqual(before);
      }
    });

    test(`${host}: no step reports success for an empty input without a change`, async () => {
      for (const [type, step] of Object.entries(WRITING_STEPS)) {
        const before = await contents();
        const result = await run(oneStep(type, step.data), {});
        if (result.ok) expect(await contents(), type).not.toEqual(before);
      }
    });
  }
});
