// Story 14.42: a run keeps to the project it began in. A run, a rerun or a tested step that is under way when its project is
// deleted and the name is used for a new project gets nothing of the new one, changes nothing of it, and stops.
// Everything runs on the real routes and the real SandboxDO, as a deployed Studio has them.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like, ExecutionContext } from "@tangebricks/sdk";
import { resolveCaseAConnection, unsealConnectionCredentials, upsertSealedConnection } from "@tangebricks/runtime";
import { ensureTelemetryTables } from "@tangebricks/telemetry";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { createStudioApiApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { ensureStudioD1Schema } from "../src/blueprint-do.ts";
import { getBlueprintStub } from "../src/blueprint-stub.ts";
import { heldProject } from "../src/project-signing.ts";
import { defaultSandboxIdFor, purgeProjectState } from "../src/project-purge.ts";
import { DurableSandboxPlatform, TEST_STORE_SANDBOX_ID } from "../src/sandbox-do.ts";
import type { SandboxDoNamespace } from "../src/sandbox-do.ts";
import { encryptSecretValue } from "../src/secrets-vault.ts";
import { projectOAuthClients } from "../src/oauth-clients.ts";
import { giveOAuthClient } from "./oauth-client.ts";
import { placeholderExecutors } from "./placeholder-executors.ts";

const rawEnv = env as unknown as StudioApiEnv;
const db = rawEnv.STUDIO_DB as D1Like;
const CONN_KEY = "run-keeps-its-project-conn-key";
const VAULT_KEY = "studio-test-aes-gcm-256-vault-master-key-99887766";
let renewals: string[] = [];
const STUDIO: StudioApiEnv = {
  ...rawEnv,
  PX_SANDBOX_PLATFORM: undefined,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: VAULT_KEY,
  PX_CONN_KEY: CONN_KEY,
  __OAUTH_FETCHER: (async (_url: string, init: RequestInit) => {
    renewals.push(String(init.body));
    return Response.json({ access_token: "renewed-token-0001", expires_in: 3600 });
  }) as never,
};
const sandboxes = rawEnv.SANDBOX_DO as unknown as SandboxDoNamespace;

/** What the `write` step does, and which steps ran. */
let atStep: (ctx: ExecutionContext) => Promise<void> = async () => {};
let ran: string[] = [];
const app = createStudioApiApp({
  executors: new Map([
    ...placeholderExecutors,
    [
      "credit-wallet.debit",
      async (ctx: ExecutionContext) => {
        ran.push(ctx.nodeId);
        if (ctx.nodeId === "write") await atStep(ctx);
        return { out: { done: true } };
      },
    ],
  ]),
});

type Owner = { token: string; orgId: string };
type Answer = { status: number; text: string; body: Record<string, any> };
async function call(path: string, by: Partial<Owner>, body?: unknown, method = body === undefined ? "GET" : "POST", on = STUDIO): Promise<Answer> {
  const headers = new Headers({ "content-type": "application/json" });
  if (by.token) headers.set("authorization", `Bearer ${by.token}`);
  if (by.orgId) headers.set("x-org-id", by.orgId);
  const res = await app.fetch(
    new Request(`https://example.test${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    on,
  );
  const text = await res.text();
  return { status: res.status, text, body: text.startsWith("{") ? (JSON.parse(text) as Record<string, any>) : {} };
}
const ok = async (...args: Parameters<typeof call>) => {
  const res = await call(...args);
  expect(res.status, `${args[0]}: ${res.text.slice(0, 500)}`).toBeLessThan(300);
  return res;
};

async function owner(): Promise<Owner> {
  const tag = crypto.randomUUID().slice(0, 8);
  const { token } = (await ok("/api/auth/signup", {}, { email: `keep-${tag}@example.com`, password: "OwnerPassword123!", displayName: "Owner" })).body;
  return { token, orgId: (await ok("/api/orgs", { token }, { name: "Keep Org", slug: `keep-${tag}` })).body.id as string };
}

const step = (id: string) => ({ id, type: "credit-wallet.debit", label: id, data: { amount: 1 } });
/** A project with a workflow of two steps (`write`, then `after`), two sign-ins and a preview. */
async function make(by: Owner, project: string, whose: string) {
  await ok(`/api/orgs/${by.orgId}/projects`, by, { project });
  await ok(`/api/projects/${project}/ops`, by, {
    ops: [
      { opId: "ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
      { opId: "auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
      { opId: "entities", type: "enable_brick", brickId: "dynamic-entities", config: {} },
      { opId: "wallet", type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 1, minOrderAmount: 1 } },
      { opId: "ident", type: "set_identity", identity: "stub" },
      {
        opId: "orders",
        type: "add_entity",
        entity: { name: "orders", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true }] },
      },
      {
        opId: "wf",
        type: "add_workflow",
        workflow: {
          id: "wf",
          name: "Write",
          nodes: [{ id: "trigger", type: "core.webhook", label: "In", data: { method: "post" } }, step("write"), step("after")],
          edges: [
            { id: "e1", source: "trigger", target: "write", sourceHandle: "out", targetHandle: "in" },
            { id: "e2", source: "write", target: "after", sourceHandle: "out", targetHandle: "in" },
          ],
        },
      },
    ],
  });
  await signIns(project, whose, by.orgId);
  await preview(by, project);
}
/** `crm` has a token that still works, `mail` one that has to be renewed. */
async function signIns(project: string, whose: string, orgId: string) {
  await giveOAuthClient(STUDIO, orgId, "slack", { clientId: "the-client", clientSecret: `client-secret-of-${whose}` });
  for (const [ref, expiresAt] of [
    ["crm", Date.now() + 3_600_000],
    ["mail", 1000],
  ] as const) {
    const credentials = { accessToken: `${ref}-token-of-${whose}`, refreshToken: `${ref}-refresh-of-${whose}`, oauthClientId: "the-client" };
    await upsertSealedConnection(db, { ref, projectId: project, app: "slack", authType: "oauth2", expiresAt, credentials }, CONN_KEY);
  }
}
async function preview(by: Owner, project: string) {
  const sandboxId = defaultSandboxIdFor(project);
  await db
    .prepare(
      `INSERT INTO studio_sandboxes (sandbox_id, project_id, org_id, dispatch_namespace, build_hash, code_hash, graph_hash, deployed_rev, preview_url, status, created_at, expires_at)
       VALUES (?, ?, ?, 'px-sandboxes', 'b', 'c', 'g', 1, 'https://preview.example', 'active', ?, '2999-01-01T00:00:00.000Z')`,
    )
    .bind(sandboxId, project, by.orgId, new Date().toISOString())
    .run();
  await new DurableSandboxPlatform(sandboxes, project).ensureDatabase(sandboxId);
}

const insert = (store: D1Like, id: string) => store.prepare("INSERT INTO ent_orders (id, workspace_id, title) VALUES (?, 'ws_x', 'an order')").bind(id);
const storeOf = async (project: string, sandboxId: string) =>
  (await new DurableSandboxPlatform(sandboxes, project).getDatabaseBindings(sandboxId))?.rawD1 ?? null;
const ordersIn = async (store: D1Like | null) =>
  store
    ? (
        (
          await store
            .prepare("SELECT id FROM ent_orders ORDER BY id")
            .all<{ id: string }>()
            .catch(() => null)
        )?.results ?? []
      ).map((r) => r.id)
    : null;

/** Everything of the project that has the name now that a run could read or change. */
async function everythingOf(project: string) {
  const rows: Record<string, unknown> = {};
  for (const table of ["projects", "px_connections", "studio_secret_vault", "studio_sandboxes", "px_runs", "px_step_events", "px_logs"])
    rows[table] = (await db.prepare(`SELECT * FROM ${table} WHERE project_id = ?`).bind(project).all()).results;
  rows.live = await (await getBlueprintStub(STUDIO, project).fetch(`http://blueprint-do/telemetry?project=${project}`)).json();
  rows.migrations = (await new DurableSandboxPlatform(sandboxes, project).getDatabase(defaultSandboxIdFor(project)))?.appliedMigrations.map((m) => m.name);
  rows.test = await ordersIn(await storeOf(project, TEST_STORE_SANDBOX_ID));
  rows.preview = await ordersIn(await storeOf(project, defaultSandboxIdFor(project)));
  return rows;
}

const KINDS = {
  "a run": ["/workflows/wf/runs", { triggerPayload: {}, connectionSteps: ["write"] }],
  "a test run": ["/workflows/wf/runs", { mode: "test", triggerPayload: {}, connectionSteps: ["write"] }],
  "a rerun": ["", { fromNodeId: "write", connectionSteps: ["write"] }],
  "Test Step": ["/workflows/wf/nodes/write/test-step", { input: {} }],
} as const;
type Kind = keyof typeof KINDS;
async function pathOf(kind: Kind, by: Owner, project: string): Promise<string> {
  if (kind !== "a rerun") return `/api/projects/${project}${KINDS[kind][0]}`;
  atStep = async () => {};
  const { runId } = (await ok(`/api/projects/${project}/workflows/wf/runs`, by, KINDS["a run"][1])).body;
  return `/api/projects/${project}/runs/${runId}/rerun`;
}

/** What a step can try: each answer or the error it got. */
async function tryEverything(ctx: ExecutionContext): Promise<Record<string, string>> {
  const store = ctx.binding<D1Like>("DB");
  const tries: Record<string, () => Promise<unknown>> = {
    crm: async () => ((await ctx.connection!("crm")) as { accessToken: string }).accessToken,
    mail: async () => ((await ctx.connection!("mail")) as { accessToken: string }).accessToken,
    read: () => store.prepare("SELECT id FROM ent_orders").all(),
    write: () => insert(store, `late-${crypto.randomUUID()}`).run(),
    batch: () => store.batch([insert(store, `late-${crypto.randomUUID()}`)]),
    exec: () => store.exec("DELETE FROM ent_orders"),
  };
  const got: Record<string, string> = {};
  for (const [name, attempt] of Object.entries(tries))
    got[name] = await attempt().then(
      (value) => `got ${JSON.stringify(value)}`,
      (error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
    );
  return got;
}

/** Studio with `then` run just before the call numbered `at` of a request to its database or to a Durable Object. */
let begunAt = Infinity;
/** How many such calls the last request made. */
let n = 0;
async function atCall(at: number, then: () => Promise<unknown>): Promise<StudioApiEnv> {
  n = -Infinity;
  begunAt = Infinity;
  const reach = async (sql = "") => {
    // The read that says which project the run is one of.
    if (begunAt === Infinity && /^SELECT org_id, unique_id\b.* FROM projects\b/s.test(sql)) begunAt = n;
    if (n++ === at) await then();
  };
  const bare = new WeakMap<object, any>();
  const statement = (real: any, sql: string): any => {
    const wrapped = {
      bind: (...values: unknown[]) => statement(real.bind(...values), sql),
      ...Object.fromEntries(["run", "all", "first"].map((key) => [key, async () => (await reach(sql), real[key]())])),
    };
    bare.set(wrapped, real);
    return wrapped;
  };
  const objects = (namespace: any, method: string) => ({
    idFromName: (name: string) => namespace.idFromName(name),
    get: (id: unknown) => ({ [method]: async (...args: unknown[]) => (await reach(), namespace.get(id)[method](...args)) }),
  });
  const studio = {
    ...STUDIO,
    STUDIO_DB: {
      prepare: (sql: string) => statement(db.prepare(sql), sql),
      batch: async (statements: object[]) => (await reach(), db.batch(statements.map((s) => bare.get(s) ?? s))),
      exec: async (sql: string) => (await reach(), db.exec(sql)),
    },
    BLUEPRINT_DO: objects(rawEnv.BLUEPRINT_DO, "fetch"),
    SANDBOX_DO: objects(sandboxes, "call"),
  } as unknown as StudioApiEnv;
  // What Studio does once for a database it has not seen is no part of the request.
  await ensureStudioD1Schema(studio.STUDIO_DB);
  await ensureTelemetryTables(studio.STUDIO_DB);
  n = 0;
  begunAt = Infinity;
  return studio;
}

async function remove(project: string) {
  await db.prepare("DELETE FROM projects WHERE project_id = ?").bind(project).run();
  await purgeProjectState(STUDIO, project);
}
/** The project deleted and the name used by `by` for a new one that has a sign-in, a secret and data in both of its stores. */
async function handOver(project: string, by: Owner) {
  await remove(project);
  await db
    .prepare("INSERT INTO projects (project_id, org_id, unique_id, current_revision, semantic_hash, updated_at) VALUES (?, ?, ?, 0, 'h', 'now')")
    .bind(project, by.orgId, crypto.randomUUID())
    .run();
  await signIns(project, "second", by.orgId);
  const sealed = await encryptSecretValue("secret-of-second", VAULT_KEY);
  await db
    .prepare(
      `INSERT INTO studio_secret_vault (id, ref, project_id, org_id, kind, label, app_or_brick, status, key_hint, env_scope, ciphertext_b64, iv_b64, created_by, updated_at)
       VALUES (?, 'PAID_KEY', ?, ?, 'brick_secret', 'k', 'x', 'valid', '', 'all', ?, ?, 'u', 'now')`,
    )
    .bind(crypto.randomUUID(), project, by.orgId, sealed.ciphertextB64, sealed.ivB64)
    .run();
  await preview(by, project);
  const table = "CREATE TABLE IF NOT EXISTS ent_orders (id TEXT PRIMARY KEY, workspace_id TEXT, title TEXT)";
  const test = (await new DurableSandboxPlatform(sandboxes, project).ensureTestStore([table])).bindings.rawD1;
  const previewStore = (await storeOf(project, defaultSandboxIdFor(project)))!;
  await previewStore.prepare(table).run();
  for (const store of [test, previewStore]) await insert(store, "of-second").run();
}

beforeEach(async () => {
  await applyMigration(db, approvalsSql);
  await ensureStudioD1Schema(db);
  renewals = [];
  ran = [];
  atStep = async () => {};
});

describe("a run keeps to the project it began in", () => {
  for (const kind of Object.keys(KINDS) as Kind[]) {
    it(`${kind} held at a step while its project is deleted and the name used again stops, and the new project is untouched`, { timeout: 60_000 }, async () => {
      const [first, second] = [await owner(), await owner()];
      const project = `keep-${crypto.randomUUID().slice(0, 8)}`;
      await make(first, project, "first");
      const path = await pathOf(kind, first, project);
      ran = [];

      let reached = () => {};
      const atTheStep = new Promise<void>((resolve) => (reached = resolve));
      let letGo = () => {};
      const free = new Promise<void>((resolve) => (letGo = resolve));
      let got: Record<string, string> = {};
      atStep = async (ctx) => {
        reached();
        await free;
        got = await tryEverything(ctx);
      };
      const answer = call(path, first, KINDS[kind][1]);
      await atTheStep;

      await ok(`/api/projects/${project}`, first, { confirmProject: project }, "DELETE");
      await make(second, project, "second");
      const held = atStep;
      atStep = async (ctx) => void (await insert(ctx.binding<D1Like>("DB"), `of-second-${ctx.runId}`).run());
      for (const own of ["a run", "a test run"] as const) await ok(`/api/projects/${project}${KINDS[own][0]}`, second, KINDS[own][1]);
      atStep = held;
      const before = await everythingOf(project);
      expect(before.test).toHaveLength(1);
      expect(before.preview).toHaveLength(1);
      ran = [];

      letGo();
      const res = await answer;
      expect(Object.keys(got)).toHaveLength(6);
      expect(Object.entries(got).filter(([, outcome]) => !outcome.startsWith("refused"))).toEqual([]);
      expect(res.status, res.text).toBe(404);
      expect(ran, "no further step").toEqual([]);
      expect(renewals, "nothing sent to a provider").toEqual([]);
      expect(await everythingOf(project)).toEqual(before);
    });
  }

  // Every STEP-th call to a database or a Durable Object; 1 for all of them (some minutes).
  const STEP = 4;
  for (const kind of ["a run", "Test Step"] as Kind[]) {
    it(`${kind} is the earlier project's or stops, whenever the name changes hands`, { timeout: 120_000 }, async () => {
      const [first, second] = [await owner(), await owner()];
      let at = 0;
      let ended = false;
      const stopped: number[] = [];
      for (; !ended; at += STEP) {
        const project = `keep-${crypto.randomUUID().slice(0, 8)}`;
        await make(first, project, "first");
        const path = await pathOf(kind, first, project);
        renewals = [];
        const got: string[] = [];
        atStep = async (ctx) => {
          for (const ref of ["crm", "mail"]) got.push(((await ctx.connection!(ref)) as { accessToken: string }).accessToken);
          await insert(ctx.binding<D1Like>("DB"), `mine-${ctx.runId}`).run();
        };
        let before: Record<string, unknown> | null = null;
        // In turn: another organization takes the name, the same one does, and nobody does.
        const next = [second, first, null][(at / STEP) % 3];
        const on = await atCall(at, async () => {
          if (next) await handOver(project, next);
          else await remove(project);
          before = await everythingOf(project);
        });
        const res = await call(path, first, KINDS[kind][1], "POST", on);
        // Nothing to keep to yet: the run began in the organization's new project.
        if (next === first && at <= begunAt) continue;
        const where = `call ${at}: ${res.status} ${res.text.slice(0, 300)}`;
        expect(res.text, where).not.toContain("of-second");
        expect(got.join() + renewals.join(), where).not.toContain("of-second");
        if (before) {
          expect(await everythingOf(project), where).toEqual(before);
          if (res.status !== 200) stopped.push(res.status);
        } else {
          ended = true;
          expect(res.status, where).toBe(200);
          expect(got).toEqual(["crm-token-of-first", "renewed-token-0001"]);
        }
      }
      expect(at).toBeGreaterThan(40);
      expect(stopped.length).toBeGreaterThan(8);
      // 403 while the caller is still being authorized: the name is another organization's.
      expect(stopped.filter((status) => status !== 404 && status !== 403)).toEqual([]);
    });
  }

  it("a run goes on as before when its project is renamed, and when the project was made before projects had ids", { timeout: 60_000 }, async () => {
    const by = await owner();
    const project = `keep-${crypto.randomUUID().slice(0, 8)}`;
    await make(by, project, "first");
    await db.prepare("UPDATE projects SET unique_id = NULL WHERE project_id = ?").bind(project).run();
    let got: Record<string, string> = {};
    atStep = async (ctx) => {
      await ok(`/api/projects/${project}`, by, { displayName: "Another name" }, "PATCH");
      got = await tryEverything(ctx);
    };
    for (const kind of ["a run", "a test run"] as const) {
      ran = [];
      const res = await ok(await pathOf(kind, by, project), by, KINDS[kind][1]);
      expect(res.body.runStatus, res.text).toBe("succeeded");
      expect(Object.entries(got).filter(([, outcome]) => !outcome.startsWith("got"))).toEqual([]);
      expect(ran).toEqual(["write", "after"]);
    }
  });

  it("two projects of one name, one after the other, never share a renewal under way", async () => {
    const [first, second] = [await owner(), await owner()];
    const project = `keep-${crypto.randomUUID().slice(0, 8)}`;
    const answer = async (whose: string, wait: Promise<void>) => {
      const held = await heldProject(db, project, whose === "first" ? first.orgId : second.orgId);
      return resolveCaseAConnection("mail", {
        db: held.db,
        connKey: CONN_KEY,
        projectId: project,
        workspaceId: "ws_x",
        oauthClients: projectOAuthClients(STUDIO, held),
        oauthFetcher: async () => {
          asked.push(whose);
          await wait;
          return Response.json({ access_token: `renewed-for-${whose}`, expires_in: 3600 });
        },
      }).then(
        (connection) => connection.accessToken,
        (error: Error) => error.message,
      );
    };
    const asked: string[] = [];
    let letGo = () => {};
    const free = new Promise<void>((resolve) => (letGo = resolve));
    await ok(`/api/orgs/${first.orgId}/projects`, first, { project });
    await signIns(project, "first", first.orgId);
    const old = answer("first", free);
    while (asked.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await handOver(project, second);
    expect(await answer("second", Promise.resolve())).toBe("renewed-for-second");
    letGo();
    expect(await old).toContain("it was removed meanwhile");
    const row = await db
      .prepare("SELECT * FROM px_connections WHERE project_id = ? AND ref = 'mail'")
      .bind(project)
      .first<{ ciphertext_b64: string; iv_b64: string; status: string }>();
    expect(row?.status).toBe("connected");
    expect((await unsealConnectionCredentials(row!.ciphertext_b64, row!.iv_b64, CONN_KEY)).accessToken).toBe("renewed-for-second");
  });

  it("live events and log lines of a project are not kept or shown for a later one of the same organization", async () => {
    const by = await owner();
    const project = `keep-${crypto.randomUUID().slice(0, 8)}`;
    await ok(`/api/orgs/${by.orgId}/projects`, by, { project });
    const send = async (uniqueId: string) => {
      const event = { eventId: "e", runId: "r", workflowId: "wf", revision: 1, workspaceId: "ws", nodeId: "n", status: "succeeded", durationMs: 1, retries: 0 };
      const events = [{ ...event, inputPreview: "{}", outputPreview: "{}", createdAt: new Date().toISOString() }];
      const statuses: number[] = [];
      for (const [path, more] of [
        ["telemetry", { events }],
        ["log-broadcast", { entries: [{ message: "said" }] }],
      ] as const) {
        const body = JSON.stringify({ project, orgId: by.orgId, uniqueId, ...more });
        statuses.push((await getBlueprintStub(STUDIO, project).fetch(`http://blueprint-do/${path}?project=${project}`, { method: "POST", body })).status);
      }
      return statuses;
    };
    const earlier = (await heldProject(db, project, by.orgId)).uniqueId;
    expect(await send(earlier)).toEqual([200, 200]);
    await ok(`/api/projects/${project}`, by, { confirmProject: project }, "DELETE");
    expect(await send(earlier)).toEqual([404, 404]);
    await ok(`/api/orgs/${by.orgId}/projects`, by, { project });
    expect(await send(earlier)).toEqual([404, 404]);
    expect((await everythingOf(project)).live).toMatchObject({ runs: [], events: [] });
    expect(await send((await heldProject(db, project, by.orgId)).uniqueId)).toEqual([200, 200]);
  });

  it("a run, a tested step and logs send nothing live to a later project of the same organization", { timeout: 60_000 }, async () => {
    const by = await owner();
    for (const [path, body, target] of [
      [KINDS["a run"][0], KINDS["a run"][1], "/telemetry?"],
      [KINDS["Test Step"][0], KINDS["Test Step"][1], "/telemetry?"],
      ["/environments/preview/logs", { entries: [{ message: "said", workspaceId: "ws_a" }] }, "/log-broadcast?"],
    ] as const) {
      const project = `keep-${crypto.randomUUID().slice(0, 8)}`;
      await make(by, project, "first");
      const answers: number[] = [];
      const objects = rawEnv.BLUEPRINT_DO as unknown as DurableObjectNamespace;
      const BLUEPRINT_DO = {
        idFromName: (name: string) => objects.idFromName(name),
        get: (id: DurableObjectId) => ({
          fetch: async (url: string, init?: RequestInit) => {
            const live = url.includes(target) && init?.method === "POST";
            if (live && answers.length === 0) await handOver(project, by);
            const res = await objects.get(id).fetch(url, init);
            if (live) answers.push(res.status);
            return res;
          },
        }),
      };
      await call(`/api/projects/${project}${path}`, by, body, "POST", { ...STUDIO, BLUEPRINT_DO } as unknown as StudioApiEnv);
      expect(answers, path).toEqual([404]);
      expect((await everythingOf(project)).live).toMatchObject({ runs: [], events: [] });
    }
  });

  it("an answer about something read by the project's name is not given once the project is gone", { timeout: 60_000 }, async () => {
    const by = await owner();
    const shortened = { out: { __truncated: true, originalBytes: 9000, preview: "x" } };
    const [run, testStep] = ["/workflows/wf/runs", "/workflows/wf/nodes/write/test-step"];
    const pinIt = (project: string) =>
      getBlueprintStub(STUDIO, project).fetch(`http://blueprint-do/pins?project=${project}`, {
        method: "PUT",
        body: JSON.stringify({ project, workflowId: "wf", nodeId: "trigger", output: shortened }),
      });
    const big = (project: string) => ok(`/api/projects/${project}${run}`, by, { triggerPayload: { note: "x".repeat(20_000) } });
    for (const [path, body, code, prepare] of [
      [run, { useDeployedGraph: true }, "DEPLOYED_WORKFLOW_NOT_FOUND"],
      [run, { usePinnedOutputs: true, pinnedOutputs: { write: shortened } }, "UPSTREAM_OUTPUT_UNAVAILABLE"],
      [testStep, {}, "UPSTREAM_OUTPUT_UNAVAILABLE", pinIt],
      [testStep, {}, "UPSTREAM_OUTPUT_UNAVAILABLE", big],
      [testStep, { input: shortened }, "INVALID_REQUEST"],
      [testStep, { input: {}, config: { amount: "{{ steps.trigger.out.note }}" }, upstreamSteps: { trigger: shortened } }, "UPSTREAM_OUTPUT_UNAVAILABLE"],
      ["/workflows/wf/nodes/write/pin", { output: { nested: { "crm-token-of-first": 1 } } }, "SECRET_NOT_PINNABLE"],
    ] as Array<[string, object, string, ((project: string) => Promise<unknown>)?]>) {
      const project = `keep-${crypto.randomUUID().slice(0, 8)}`;
      await make(by, project, "first");
      await prepare?.(project);
      const ask = (on: StudioApiEnv) => call(`/api/projects/${project}${path}`, by, body, path.endsWith("/pin") ? "PUT" : "POST", on);
      await ask(STUDIO); // the first request also prepares the project's stores
      const there = await ask(await atCall(Infinity, async () => {}));
      expect(there.body.error?.code, there.text).toBe(code);
      const gone = await ask(await atCall(n - 1, () => remove(project)));
      expect([gone.status, gone.body.error?.message], `${code}: ${gone.text}`).toEqual([404, expect.stringContaining("it was removed meanwhile")]);
    }
  });

  it("a pin is set or taken away in the project it was asked for, not in a later one of the same organization", async () => {
    const by = await owner();
    for (const method of ["PUT", "DELETE"]) {
      const project = `keep-${crypto.randomUUID().slice(0, 8)}`;
      await make(by, project, "first");
      const pin = `/api/projects/${project}/workflows/wf/nodes/write/pin`;
      const pins = async () => (await ok(`/api/projects/${project}/workflows/wf/pins`, by)).body.pinnedOutputs as Record<string, { output: unknown }>;
      const body = method === "PUT" ? { output: { of: "first" } } : undefined;
      await ok(pin, by, { output: { of: "first" } }, "PUT");
      await ok(pin, by, body, method, await atCall(Infinity, async () => {}));
      const last = n - 1; // the call to the Blueprint object
      const late = await call(
        pin,
        by,
        body,
        method,
        await atCall(last, async () => {
          await handOver(project, by);
          await ok(pin, by, { output: { of: "second" } }, "PUT");
        }),
      );
      expect(late.status, late.text).toBe(404);
      expect((await pins()).write?.output).toEqual({ of: "second" });
    }
  });

  it("a store's database is one store: one made before this keeps its data, a rebuilt one goes on, a later one is out of reach", async () => {
    const by = await owner();
    const project = `keep-${crypto.randomUUID().slice(0, 8)}`;
    await ok(`/api/orgs/${by.orgId}/projects`, by, { project });
    const { uniqueId } = await heldProject(db, project, by.orgId);
    const platform = new DurableSandboxPlatform(sandboxes, project);
    const table = (more = "") => `CREATE TABLE IF NOT EXISTS ent_orders (id TEXT PRIMARY KEY, workspace_id TEXT, title TEXT${more})`;

    const { bindings } = await platform.ensureTestStore([table()], uniqueId);
    await insert(bindings.d1Binding, "one").run();
    const object = rawEnv.SANDBOX_DO as unknown as DurableObjectNamespace;
    await runInDurableObject(object.get(object.idFromName(`${project}/${TEST_STORE_SANDBOX_ID}`)), async (instance, state) => {
      await (state.storage as DurableObjectStorage).delete("life");
      (instance as unknown as { life?: string }).life = undefined;
    });
    const again = (await platform.getDatabaseBindings(TEST_STORE_SANDBOX_ID))!;
    expect(await ordersIn(again.d1Binding)).toEqual(["one"]);

    expect((await platform.ensureTestStore([table(", note TEXT")], uniqueId)).rebuilt).toBe(true);
    await insert(again.d1Binding, "two").run();
    expect(await ordersIn(again.d1Binding)).toEqual(["two"]);

    await expect(platform.ensureTestStore([table()], "another-project")).rejects.toMatchObject({ code: "PROJECT_GONE" });
    expect(await ordersIn(again.d1Binding)).toEqual(["two"]);

    await handOver(project, by);
    await expect(insert(again.d1Binding, "three").run()).rejects.toMatchObject({ code: "SANDBOX_NOT_FOUND" });
    await expect(again.platform!.applyMigration(TEST_STORE_SANDBOX_ID, { name: "0001_x.sql", sql: "DROP TABLE ent_orders", sha256: "x" })).rejects.toThrow();
    await expect(platform.ensureTestStore([table(", other TEXT")], uniqueId)).rejects.toMatchObject({ code: "PROJECT_GONE" });
    expect(await ordersIn(await storeOf(project, TEST_STORE_SANDBOX_ID))).toEqual(["of-second"]);
  });
});
