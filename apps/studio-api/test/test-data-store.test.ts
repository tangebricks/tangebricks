// Story 11.25: a test run writes to the project's own test store, a `test` kind of the sandbox Durable Object named
// `<project>/test`, created on the first test run with no Worker deploy, no seed, no studio_sandboxes row and no approval.
// It is apart from the preview sandbox and from STUDIO_DB, has its own idle alarm (72 h, pushed out by every test run),
// a tighter cap, and is rebuilt when the blueprint's schema changes. Studio reads no `env.DB` (a shared database holding
// every project's rows). Everything here runs on the real SandboxDO class (SANDBOX_DO binding).
//
//   no sandbox, Test        -> 200, `dataStore: "test"`; the brick's row is in <project>/test, not in STUDIO_DB or DB,
//                              no preview sandbox exists; the store is created once, logged, and its alarm set
//   second Test             -> the store is reused and its alarm pushed out
//   alarm                   -> an early alarm is set again; a due one deletes everything (logged)
//   schema change           -> the store is wiped and rebuilt with the new tables
//   cap                     -> the test store's own row cap refuses a write
//   migration failure       -> DATA_SCHEMA_APPLY_FAILED (DO) and 422 with that code (Studio), nothing half-built
//   one blueprint           -> a test store and a deployed preview store have identical schemas
//   isolation               -> each project has its own store; a purge deletes it; `test` is reserved as a sandbox id
//   real preview run        -> 503 PREVIEW_NOT_DEPLOYED without a sandbox
//   redeploy + ALTER        -> one ledger per preview store (the platform's): run-then-redeploy and redeploy-then-run
//                              both work, each migration recorded once (review finding 1, and its CI follow-up)
//   one entry, one batch    -> a failing statement leaves nothing of its entry; a retry applies it (finding 2)
//   unreadable blueprint    -> the store is used as it is or refused with a code, never rebuilt empty (finding 4)
//   legacy `test` sandbox   -> a coded 409 for a test run; the sandbox still redeploys (finding 5)
//   env.DB                  -> no studio-api source reads it
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like, Executor } from "@tangebricks/sdk";
import { TEST_STORE_IDLE_MS, TEST_STORE_MAX_BYTES, TEST_STORE_MAX_ROWS } from "../../../packages/deploy/src/sandbox-dispatcher.ts";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import cp5DeployTokensSql from "../migrations/0003_cp5_deploy_tokens.sql?raw";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { createStudioApiApp, ensureStudioD1Schema, getStudioSandboxPlatform, resetStudioDeployTestState } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { SCHEMA_APPLIED_TABLE, applyProjectDataSchema } from "../src/project-data-schema.ts";
import { defaultSandboxIdFor, purgeProjectState } from "../src/project-purge.ts";
import { DurableSandboxPlatform, TEST_STORE_SANDBOX_ID, sandboxDurableObjectName } from "../src/sandbox-do.ts";
import type { SandboxDoNamespace } from "../src/sandbox-do.ts";
import { placeholderExecutors } from "./placeholder-executors.ts";

const studioSources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;
/** The suite's DB binding: a shared database. Studio must never write a project's rows there. */
const sharedDb = (env as unknown as { DB: D1Like }).DB;
const namespace = rawEnv.SANDBOX_DO as unknown as SandboxDoNamespace & DurableObjectNamespace;

/** Studio as deployed: preview sandboxes in SANDBOX_DO too (no PX_SANDBOX_PLATFORM). */
const DO_ENV: StudioApiEnv = {
  ...rawEnv,
  PX_SANDBOX_PLATFORM: undefined,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_TOKEN_KEK: "studio-cp5-test-master-kek-v1-256bit-key-material-0001",
  PX_TOKEN_KEK_VERSION: "1",
};

/** A brick action that really writes: one row per run into the app's `orders` table, through its declared DB binding. */
const writeOrder: Executor = async (ctx) => {
  const db = ctx.binding<D1Like>("DB");
  await db
    .prepare("INSERT INTO ent_orders (id, workspace_id, title) VALUES (?, ?, ?)")
    .bind(`${ctx.runId}:${ctx.nodeId}`, ctx.workspaceId, "written by a test run")
    .run();
  return { out: { written: true } };
};
const executors = new Map(placeholderExecutors);
executors.set("credit-wallet.debit", writeOrder);
const app = createStudioApiApp({ executors });

type Called = { status: number; text: string; body: Record<string, any> };

async function call(path: string, options: { token?: string; body?: unknown; headers?: Record<string, string>; env?: StudioApiEnv } = {}): Promise<Called> {
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let rawBody: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    rawBody = JSON.stringify(options.body);
  }
  const res = await app.fetch(
    new Request(`https://example.test${path}`, { method: rawBody !== undefined ? "POST" : "GET", headers, body: rawBody }),
    options.env ?? DO_ENV,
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

/** The DO's storage as the runtime has it (the test helper types it narrowly). */
const storageOf = (state: { storage: unknown }) => state.storage as DurableObjectStorage;

let seq = 0;

/** A signed-up owner, an org and a brand-new project with an `orders` entity and a workflow whose step writes a row. */
async function brandNewProject(label: string) {
  seq += 1;
  const tag = `${seq}-${crypto.randomUUID().slice(0, 6)}`;
  const signup = await call("/api/auth/signup", { body: { email: `tds-${tag}@example.com`, password: "OwnerPassword123!", displayName: "TDS" } });
  expect(signup.status, signup.text).toBe(201);
  const token = signup.body.token as string;
  const org = await call("/api/orgs", { token, body: { name: "TDS Org", slug: `tds-${tag}` } });
  const orgId = org.body.id as string;
  const project = `tds-${label}-${tag}`;
  const headers = { "x-org-id": orgId };
  expect((await call(`/api/orgs/${orgId}/projects`, { token, body: { project } })).status).toBe(201);
  const seeded = await call(`/api/projects/${project}/ops`, {
    token,
    headers,
    body: {
      ops: [
        { opId: "s-ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "s-auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
        { opId: "s-ent", type: "enable_brick", brickId: "dynamic-entities", config: {} },
        { opId: "s-wallet", type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 1, minOrderAmount: 1 } },
        { opId: "s-id", type: "set_identity", identity: "stub" },
        {
          opId: "s-orders",
          type: "add_entity",
          entity: { name: "orders", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true }] },
        },
        {
          opId: "s-wf",
          type: "add_workflow",
          workflow: {
            id: "wf_write",
            name: "Write an order",
            nodes: [
              { id: "trigger", type: "core.webhook", label: "Order webhook", data: { method: "post" } },
              { id: "write", type: "credit-wallet.debit", label: "Write order", data: { amount: 1 } },
            ],
            edges: [{ id: "e1", source: "trigger", target: "write", sourceHandle: "out", targetHandle: "in" }],
          },
        },
      ],
    },
  });
  expect(seeded.status, seeded.text).toBe(200);
  return { token, orgId, project, headers };
}

/** core-auth's secrets, bound so the project deploys. */
async function bindAuthSecrets(p: { token: string; project: string; headers: Record<string, string> }) {
  for (const secName of ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
    const secret = await call(`/api/projects/${p.project}/secrets`, {
      token: p.token,
      headers: p.headers,
      body: {
        ref: `sec_${p.project.replace(/-/g, "_")}_${secName.toLowerCase()}`,
        kind: "brick_secret",
        label: secName,
        appOrBrick: "core-auth",
        value: `test_only_${secName.toLowerCase()}_value_12345`,
        bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: secName },
      },
    });
    expect(secret.status, secret.text).toBe(200);
  }
}

const realRun = (p: { token: string; orgId: string; project: string }) =>
  call(`/api/projects/${p.project}/workflows/wf_write/runs`, { token: p.token, body: { orgId: p.orgId, mode: "run", triggerPayload: {} } });

/** A blueprint DO namespace whose stubs fail the state read describeProjectEnvironmentData makes, and nothing else. */
function failingSchemaReads(real: DurableObjectNamespace): DurableObjectNamespace {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === "get") {
        return (id: DurableObjectId) => {
          const stub = target.get(id);
          return new Proxy(stub, {
            get(s, key) {
              if (key === "fetch") {
                return (input: Request | string | URL, init?: RequestInit) => {
                  const url = String(input instanceof Request ? input.url : input);
                  if (url.includes("blueprint-do/state") && (new Error().stack ?? "").includes("describeProjectEnvironmentData")) {
                    return Promise.resolve(new Response("unavailable", { status: 500 }));
                  }
                  return s.fetch(input, init);
                };
              }
              const value = Reflect.get(s, key) as unknown;
              return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(s) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

const testRun = (p: { token: string; orgId: string; project: string }, extra: Record<string, unknown> = {}) =>
  call(`/api/projects/${p.project}/workflows/wf_write/runs`, { token: p.token, body: { orgId: p.orgId, mode: "test", triggerPayload: {}, ...extra } });

const testStoreStub = (project: string) => namespace.get(namespace.idFromName(sandboxDurableObjectName(project, TEST_STORE_SANDBOX_ID)));

async function testStoreRows(project: string): Promise<number> {
  const bindings = await new DurableSandboxPlatform(namespace, project).getDatabaseBindings(TEST_STORE_SANDBOX_ID);
  if (!bindings) return -1;
  const row = await bindings.rawD1.prepare("SELECT COUNT(*) AS n FROM ent_orders").first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function hasTable(db: D1Like, name: string): Promise<boolean> {
  return (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").bind(name).first()) !== null;
}

/** Every table's columns (name, type, not null, default, primary key), by table, for a schema comparison. */
async function schemaOf(db: D1Like): Promise<Record<string, unknown>> {
  const tables = (
    (
      await db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name",
        )
        .all<{ name: string }>()
    ).results ?? []
  ).map((r) => r.name);
  const out: Record<string, unknown> = {};
  for (const table of tables) {
    out[table] = ((await db.prepare(`PRAGMA table_info("${table}")`).all()).results ?? []).map((c) => JSON.stringify(c)).sort();
  }
  return out;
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
  vi.restoreAllMocks();
  resetStudioDeployTestState();
});

describe("Story 11.25: test runs write to the project's own test store", () => {
  it("a brand-new project's test run passes on its <project>/test store, not STUDIO_DB, DB or a preview; a second run reuses it and pushes its alarm out", async () => {
    const p = await brandNewProject("first");
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));

    const before = await call(`/api/projects/${p.project}/test-data?orgId=${p.orgId}`, { token: p.token });
    expect(before.status, before.text).toBe(200);
    expect(before.body.testData).toEqual({ exists: false });

    const first = await testRun(p);
    expect(first.status, first.text).toBe(200);
    expect(first.body.mode).toBe("test");
    expect(first.body.runStatus).toBe("succeeded");
    expect(first.body.dataStore).toBe("test");
    expect(await testStoreRows(p.project)).toBe(1);
    // Not in Studio's own database or the shared DB, and no preview sandbox was made for it.
    expect(await hasTable(studioDb, "ent_orders")).toBe(false);
    expect(await sharedDb.prepare("SELECT name FROM sqlite_master WHERE name = 'ent_orders'").first()).toBeNull();
    expect((await studioDb.prepare("SELECT COUNT(*) AS n FROM studio_sandboxes WHERE project_id = ?").bind(p.project).first<{ n: number }>())?.n).toBe(0);
    expect(await new DurableSandboxPlatform(namespace, p.project).getDatabaseBindings(defaultSandboxIdFor(p.project))).toBeNull();
    expect(getStudioSandboxPlatform().getDatabase(defaultSandboxIdFor(p.project))).toBeNull();
    // Created once, logged, with no Worker; the idle alarm is 72 h out.
    expect(logs.filter((l) => l.includes('"test_store.created"') && l.includes(p.project))).toHaveLength(1);
    const stub = testStoreStub(p.project);
    const inside = await runInDurableObject(stub, async (_instance, state) => ({
      kind: await storageOf(state).get("kind"),
      alarm: await storageOf(state).getAlarm(),
    }));
    expect(inside.kind).toBe("test");
    expect(inside.alarm).toBeGreaterThan(Date.now() + TEST_STORE_IDLE_MS - 60_000);
    expect(inside.alarm).toBeLessThanOrEqual(Date.now() + TEST_STORE_IDLE_MS);

    const status = await call(`/api/projects/${p.project}/test-data?orgId=${p.orgId}`, { token: p.token });
    expect(status.body.testData.exists).toBe(true);
    expect(Date.parse(status.body.testData.expiresAt) - Date.parse(status.body.testData.lastUsedAt)).toBe(TEST_STORE_IDLE_MS);

    // Pull the alarm in; the next test run pushes it back out and reuses the same store.
    await runInDurableObject(stub, (_instance, state) => storageOf(state).setAlarm(Date.now() + 1_000));
    const second = await testRun(p);
    expect(second.status, second.text).toBe(200);
    expect(await testStoreRows(p.project)).toBe(2);
    expect(logs.filter((l) => l.includes('"test_store.created"') && l.includes(p.project))).toHaveLength(1);
    expect(await runInDurableObject(stub, (_instance, state) => storageOf(state).getAlarm())).toBeGreaterThan(Date.now() + TEST_STORE_IDLE_MS - 60_000);
  });

  it("an early alarm is set again; a due alarm deletes everything the test store holds", async () => {
    const p = await brandNewProject("alarm");
    expect((await testRun(p)).status).toBe(200);
    const stub = testStoreStub(p.project);

    // Early (the last run was just now): nothing is deleted, the alarm goes back to 72 h after that run.
    await runInDurableObject(stub, (_instance, state) => storageOf(state).setAlarm(Date.now() + 1_000));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await testStoreRows(p.project)).toBe(1);
    expect(await runInDurableObject(stub, (_instance, state) => storageOf(state).getAlarm())).toBeGreaterThan(Date.now() + TEST_STORE_IDLE_MS - 60_000);

    // Due: the last run was 72 h ago.
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
    await runInDurableObject(stub, async (_instance, state) => {
      const meta = (await storageOf(state).get<Record<string, unknown>>("testStore"))!;
      await storageOf(state).put("testStore", { ...meta, lastUsedAt: Date.now() - TEST_STORE_IDLE_MS - 1 });
      await storageOf(state).setAlarm(Date.now() + 1_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(logs.filter((l) => l.includes('"test_store.expired"') && l.includes(p.project))).toHaveLength(1);
    const left = await runInDurableObject(stub, async (_instance, state) => ({
      keys: [...(await (state.storage as unknown as { list(): Promise<Map<string, unknown>> }).list()).keys()],
      alarm: await storageOf(state).getAlarm(),
      tables: storageOf(state)
        .sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'")
        .toArray(),
    }));
    expect(left).toEqual({ keys: [], alarm: null, tables: [] });
    expect((await call(`/api/projects/${p.project}/test-data?orgId=${p.orgId}`, { token: p.token })).body.testData).toEqual({ exists: false });

    // The next test run starts a fresh store.
    expect((await testRun(p)).status).toBe(200);
    expect(await testStoreRows(p.project)).toBe(1);
  });

  it("a schema change wipes and rebuilds the store with the new tables", async () => {
    const p = await brandNewProject("schema");
    expect((await testRun(p)).status).toBe(200);
    expect((await testRun(p)).status).toBe(200);
    expect(await testStoreRows(p.project)).toBe(2);

    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
    const changed = await call(`/api/projects/${p.project}/ops`, {
      token: p.token,
      headers: { "x-org-id": p.orgId },
      body: {
        ops: [{ opId: "s-tickets", type: "add_entity", entity: { name: "tickets", workspaceScoped: true, fields: [{ name: "subject", type: "text" }] } }],
      },
    });
    expect(changed.status, changed.text).toBe(200);

    expect((await testRun(p)).status).toBe(200);
    expect(logs.filter((l) => l.includes('"test_store.rebuilt"') && l.includes(p.project))).toHaveLength(1);
    // The wipe itself is logged, with how long ago the last test run started (review 11.25, finding 6).
    const wipe = logs.find((l) => l.includes('"test_store.rebuild_wipe"') && l.includes(p.project));
    expect(wipe).toBeDefined();
    expect(JSON.parse(wipe!)).toMatchObject({ runMayBeInFlight: expect.any(Boolean), lastUsedMsAgo: expect.any(Number) });
    expect(await testStoreRows(p.project)).toBe(1);
    const bindings = await new DurableSandboxPlatform(namespace, p.project).getDatabaseBindings(TEST_STORE_SANDBOX_ID);
    expect(await hasTable(bindings!.rawD1, "ent_tickets")).toBe(true);
  });

  it("has its own, tighter cap: a write at the row cap is refused", async () => {
    const project = `tds-cap-${crypto.randomUUID().slice(0, 8)}`;
    const store = await new DurableSandboxPlatform(namespace, project).ensureTestStore(["CREATE TABLE IF NOT EXISTS cap_rows (id TEXT PRIMARY KEY);"]);
    expect(store.created).toBe(true);
    const guarded = store.bindings.d1Binding;
    const stats = await guarded.getStorageStats();
    expect({ maxRows: stats.maxRows, maxBytes: stats.maxBytes }).toEqual({ maxRows: TEST_STORE_MAX_ROWS, maxBytes: TEST_STORE_MAX_BYTES });
    expect(TEST_STORE_MAX_ROWS).toBeLessThan(10_000);
    await guarded.prepare("INSERT INTO cap_rows (id) VALUES (?)").bind("first").run();
    guarded.setSimulatedStorageStats({ totalRows: TEST_STORE_MAX_ROWS });
    await expect(guarded.prepare("INSERT INTO cap_rows (id) VALUES (?)").bind("over").run()).rejects.toThrow(/Test data is full \(5,000 rows \/ 5 MB\)/);
    expect(await store.bindings.rawD1.prepare("SELECT COUNT(*) AS n FROM cap_rows").first()).toEqual({ n: 1 });
  });

  it("a migration failure answers DATA_SCHEMA_APPLY_FAILED and keeps nothing half-built", async () => {
    // In the test store: the schema is applied inside its DO when it is created.
    const project = `tds-mig-${crypto.randomUUID().slice(0, 8)}`;
    const platform = new DurableSandboxPlatform(namespace, project);
    const failing = platform.ensureTestStore(["CREATE TABLE IF NOT EXISTS mig_a (id TEXT);", "INSERT INTO mig_missing (id) VALUES ('x');"]);
    await expect(failing).rejects.toMatchObject({ code: "DATA_SCHEMA_APPLY_FAILED" });
    expect(await platform.testStoreStatus()).toEqual({ exists: false });
    expect(await platform.getDatabaseBindings(TEST_STORE_SANDBOX_ID)).toBeNull();

    // In a preview store, through Studio: a store where an index already holds the name of the `orders` table answers
    // 422 with the code.
    const p = await brandNewProject("migpreview");
    const sandboxId = `sbx-mig-${crypto.randomUUID().slice(0, 8)}`;
    const preview = new DurableSandboxPlatform(namespace, p.project);
    const db = await preview.ensureDatabase(sandboxId);
    await db.rawD1.prepare("CREATE TABLE squatter (id TEXT)").run();
    await db.rawD1.prepare("CREATE INDEX ent_orders ON squatter (id)").run();
    await studioDb
      .prepare(
        `INSERT INTO studio_sandboxes (sandbox_id, project_id, org_id, dispatch_namespace, build_hash, code_hash, graph_hash, deployed_rev, preview_url, status, created_at, expires_at)
         VALUES (?, ?, ?, 'px-sandboxes', 'b', 'c', 'g', 1, 'https://x.example', 'active', ?, ?)`,
      )
      .bind(sandboxId, p.project, p.orgId, new Date().toISOString(), new Date(Date.now() + 86_400_000).toISOString())
      .run();
    const run = await call(`/api/projects/${p.project}/workflows/wf_write/runs`, { token: p.token, body: { orgId: p.orgId, mode: "run", triggerPayload: {} } });
    expect(run.status, run.text).toBe(422);
    expect(run.body.error.code).toBe("DATA_SCHEMA_APPLY_FAILED");
  });

  it("a test store and a deployed preview store built from one blueprint have identical schemas", async () => {
    const p = await brandNewProject("same");
    await bindAuthSecrets(p);
    // `test` is reserved for the test store: no preview sandbox takes it.
    const reserved = await call(`/api/projects/${p.project}/sandbox/deploy`, {
      token: p.token,
      headers: p.headers,
      body: { orgId: p.orgId, sandboxId: "test" },
    });
    expect(reserved.status, reserved.text).toBe(400);
    expect(reserved.body.error.code).toBe("SANDBOX_ID_RESERVED");

    const deploy = await call(`/api/projects/${p.project}/sandbox/deploy`, { token: p.token, headers: p.headers, body: { orgId: p.orgId } });
    expect(deploy.status, deploy.text).toBe(200);
    const sandboxId = deploy.body.sandboxId as string;
    expect((await testRun(p)).status).toBe(200);
    // The test run wrote to the test store only, even with a preview deployed.
    const previewDb = (await new DurableSandboxPlatform(namespace, p.project).getDatabaseBindings(sandboxId))!.rawD1;
    expect(await previewDb.prepare("SELECT COUNT(*) AS n FROM ent_orders").first()).toEqual({ n: 0 });
    expect(await testStoreRows(p.project)).toBe(1);

    const testDb = (await new DurableSandboxPlatform(namespace, p.project).getDatabaseBindings(TEST_STORE_SANDBOX_ID))!.rawD1;
    // The test store's own record of applied entries is its bookkeeping, not the app's schema.
    const { [SCHEMA_APPLIED_TABLE]: testRecord, ...testSchema } = await schemaOf(testDb);
    expect(testRecord).toBeDefined();
    expect(testSchema).toEqual(await schemaOf(previewDb));
  });

  it("each project has its own test store, and a project purge deletes it", async () => {
    const a = await brandNewProject("iso-a");
    const b = await brandNewProject("iso-b");
    expect((await testRun(a)).status).toBe(200);
    expect((await testRun(a)).status).toBe(200);
    expect((await testRun(b)).status).toBe(200);
    expect(await testStoreRows(a.project)).toBe(2);
    expect(await testStoreRows(b.project)).toBe(1);
    // Another org's owner cannot read A's test store status, or test-run A.
    expect((await call(`/api/projects/${a.project}/test-data?orgId=${b.orgId}`, { token: b.token })).status).toBe(403);
    expect((await testRun({ ...a, token: b.token, orgId: b.orgId })).status).toBe(403);
    expect(await testStoreRows(a.project)).toBe(2);

    // A slug with no project row any more: its purge deletes its test store too.
    const gone = `tds-gone-${crypto.randomUUID().slice(0, 8)}`;
    await new DurableSandboxPlatform(namespace, gone).ensureTestStore([]);
    expect((await new DurableSandboxPlatform(namespace, gone).testStoreStatus()).exists).toBe(true);
    await purgeProjectState(DO_ENV, gone);
    expect(await new DurableSandboxPlatform(namespace, gone).testStoreStatus()).toEqual({ exists: false });
  });

  it("a real preview run with no sandbox answers 503 PREVIEW_NOT_DEPLOYED, and Test Step uses the test store", async () => {
    const p = await brandNewProject("preview");
    const run = await call(`/api/projects/${p.project}/workflows/wf_write/runs`, { token: p.token, body: { orgId: p.orgId, mode: "run", triggerPayload: {} } });
    expect(run.status, run.text).toBe(503);
    expect(run.body.error.code).toBe("PREVIEW_NOT_DEPLOYED");
    expect(run.body.error.message).toMatch(/deploy a preview/);
    for (const path of [`/api/projects/${p.project}/environments/preview/data/workspaces?orgId=${p.orgId}`]) {
      const read = await call(path, { token: p.token });
      expect(read.status, read.text).toBe(503);
      expect(read.body.error.code).toBe("PREVIEW_NOT_DEPLOYED");
    }

    const step = await call(`/api/projects/${p.project}/workflows/wf_write/nodes/write/test-step`, { token: p.token, body: { orgId: p.orgId, input: {} } });
    expect(step.status, step.text).toBe(200);
    expect(await testStoreRows(p.project)).toBe(1);
  });

  for (const order of ["a run, then a redeploy", "a redeploy, then a run"] as const) {
    it(`a preview store has one schema ledger, its platform's: a brick whose migration adds a column works after ${order}`, async () => {
      const p = await brandNewProject(order.startsWith("a run") ? "run-first" : "deploy-first");
      await bindAuthSecrets(p);
      const deploy = () => call(`/api/projects/${p.project}/sandbox/deploy`, { token: p.token, headers: p.headers, body: { orgId: p.orgId } });
      const first = await deploy();
      expect(first.status, first.text).toBe(200);
      const sandboxId = first.body.sandboxId as string;
      expect((await realRun(p)).status).toBe(200);

      // cron-alarms' 0002 is ALTER TABLE ... ADD COLUMN, which fails if it runs twice.
      const added = await call(`/api/projects/${p.project}/ops`, {
        token: p.token,
        headers: p.headers,
        body: { ops: [{ opId: "r-cron", type: "enable_brick", brickId: "cron-alarms", config: {} }] },
      });
      expect(added.status, added.text).toBe(200);
      const steps = order === "a run, then a redeploy" ? (["run", "deploy"] as const) : (["deploy", "run"] as const);
      for (const step of steps) {
        const res = step === "run" ? await realRun(p) : await deploy();
        expect(res.status, `${step}: ${res.text}`).toBe(200);
      }
      expect((await realRun(p)).status).toBe(200);
      expect((await deploy()).status).toBe(200);

      const platform = new DurableSandboxPlatform(namespace, p.project);
      const previewDb = (await platform.getDatabaseBindings(sandboxId))!.rawD1;
      const columns = ((await previewDb.prepare("PRAGMA table_info(cron_schedules)").all<{ name: string }>()).results ?? []).map((c) => c.name);
      expect(columns).toEqual(expect.arrayContaining(["catch_up", "max_catch_up"]));
      // Recorded once, in the platform's ledger, whoever ran it; Studio keeps no second ledger in a preview store.
      const applied = ((await platform.getDatabase(sandboxId))?.appliedMigrations ?? []).map((m) => m.name.replace(/^\d+_/, ""));
      expect(applied.filter((key) => key === "cron-alarms__0002_catch_up.sql")).toHaveLength(1);
      expect(new Set(applied).size).toBe(applied.length);
      expect(await hasTable(previewDb, SCHEMA_APPLIED_TABLE)).toBe(false);
    });
  }

  it("each schema entry is one transaction: a failing second statement leaves nothing of the entry, and a retry applies it", async () => {
    const project = `tds-atomic-${crypto.randomUUID().slice(0, 8)}`;
    const db = (await new DurableSandboxPlatform(namespace, project).ensureDatabase(`sbx-atomic-${crypto.randomUUID().slice(0, 8)}`)).rawD1;
    const entry = "CREATE TABLE IF NOT EXISTS atomic_a (id TEXT);\nINSERT INTO atomic_missing (id) VALUES ('x');";
    await expect(applyProjectDataSchema(db, [entry])).rejects.toMatchObject({ code: "DATA_SCHEMA_APPLY_FAILED" });
    expect(await hasTable(db, "atomic_a")).toBe(false);
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM ${SCHEMA_APPLIED_TABLE}`).first()).toEqual({ n: 0 });

    await db.prepare("CREATE TABLE atomic_missing (id TEXT)").run();
    expect(await applyProjectDataSchema(db, [entry])).toMatchObject({ applied: 1 });
    expect(await hasTable(db, "atomic_a")).toBe(true);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM atomic_missing").first()).toEqual({ n: 1 });
    // Recorded with it: applying again runs nothing.
    expect(await applyProjectDataSchema(db, [entry])).toMatchObject({ applied: 0 });
    expect(await db.prepare("SELECT COUNT(*) AS n FROM atomic_missing").first()).toEqual({ n: 1 });
  });

  it("a blueprint that cannot be read never rebuilds the test store empty: it is used as it is, or refused with a code", async () => {
    // In the DO: no schema (null) keeps the store and its rows; with no store yet it is refused.
    const project = `tds-noread-${crypto.randomUUID().slice(0, 8)}`;
    const platform = new DurableSandboxPlatform(namespace, project);
    const made = await platform.ensureTestStore(["CREATE TABLE IF NOT EXISTS kept (id TEXT);"]);
    await made.bindings.rawD1.prepare("INSERT INTO kept (id) VALUES ('row')").run();
    const reused = await platform.ensureTestStore(null);
    expect(reused).toMatchObject({ created: false, rebuilt: false });
    expect(reused.status).toMatchObject({ exists: true, createdAt: made.status.exists ? made.status.createdAt : "" });
    expect(await reused.bindings.rawD1.prepare("SELECT COUNT(*) AS n FROM kept").first()).toEqual({ n: 1 });
    await expect(new DurableSandboxPlatform(namespace, `${project}-none`).ensureTestStore(null)).rejects.toMatchObject({ code: "PROJECT_STATE_UNAVAILABLE" });

    // Through Studio: the run's own read works, the schema read fails; the store and its rows stay.
    const p = await brandNewProject("noread");
    expect((await testRun(p)).status).toBe(200);
    expect(await testStoreRows(p.project)).toBe(1);
    const failingEnv: StudioApiEnv = { ...DO_ENV, BLUEPRINT_DO: failingSchemaReads(DO_ENV.BLUEPRINT_DO as unknown as DurableObjectNamespace) as never };
    const run = await call(`/api/projects/${p.project}/workflows/wf_write/runs`, {
      token: p.token,
      body: { orgId: p.orgId, mode: "test", triggerPayload: {} },
      env: failingEnv,
    });
    expect(run.status, run.text).toBe(200);
    expect(await testStoreRows(p.project)).toBe(2);

    // A project with no test store yet: the test is refused with the code, and no empty store is made.
    const q = await brandNewProject("noread-new");
    const refused = await call(`/api/projects/${q.project}/workflows/wf_write/runs`, {
      token: q.token,
      body: { orgId: q.orgId, mode: "test", triggerPayload: {} },
      env: failingEnv,
    });
    expect(refused.status, refused.text).toBe(503);
    expect(refused.body.error.code).toBe("PROJECT_STATE_UNAVAILABLE");
    expect(await new DurableSandboxPlatform(namespace, q.project).testStoreStatus()).toEqual({ exists: false });
  });

  it("a sandbox named test from before the name was reserved: a test run gets a coded 409, and the sandbox still redeploys", async () => {
    const p = await brandNewProject("legacy");
    await bindAuthSecrets(p);
    // What an older Studio left: an active preview sandbox named `test`, in the object the test store now uses.
    await new DurableSandboxPlatform(namespace, p.project).ensureDatabase(TEST_STORE_SANDBOX_ID);
    await studioDb
      .prepare(
        `INSERT INTO studio_sandboxes (sandbox_id, project_id, org_id, dispatch_namespace, build_hash, code_hash, graph_hash, deployed_rev, preview_url, status, created_at, expires_at)
         VALUES (?, ?, ?, 'px-sandboxes', 'b', 'c', 'g', 1, 'https://x.example', 'active', ?, ?)`,
      )
      .bind(TEST_STORE_SANDBOX_ID, p.project, p.orgId, new Date().toISOString(), new Date(Date.now() + 86_400_000).toISOString())
      .run();

    const test = await testRun(p);
    expect(test.status, test.text).toBe(409);
    expect(test.body.error.code).toBe("TEST_STORE_ID_TAKEN");

    const redeploy = await call(`/api/projects/${p.project}/sandbox/deploy`, { token: p.token, headers: p.headers, body: { orgId: p.orgId } });
    expect(redeploy.status, redeploy.text).toBe(200);
    expect(redeploy.body.sandboxId).toBe(TEST_STORE_SANDBOX_ID);
  });

  it("no studio-api source reads env.DB", () => {
    // every source file: a route that moves out of index.ts is still read
    expect(Object.keys(studioSources)).toEqual(expect.arrayContaining(["../src/index.ts", "../src/routes/logs.ts"]));
    for (const [name, source] of Object.entries(studioSources)) {
      const code = source
        .split("\n")
        .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
        .join("\n");
      expect(code, name).not.toMatch(/\benv\??\.DB\b|env\[["']DB["']\]/);
    }
  });
});
