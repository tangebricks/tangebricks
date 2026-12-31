// Story 14.15: a run on the sandbox's data or in the test store never gets a live payment key: not from the request, not from
// what the project has saved. Nothing runs then.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { D1Like, Executor } from "@tangebricks/sdk";
import { upsertSealedConnection } from "@tangebricks/runtime";
import { createStudioApiApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { placeholderExecutors } from "./placeholder-executors.ts";
import { seedPreviewWorkspace } from "./preview-workspace-seed.ts";

const rawEnv = env as unknown as StudioApiEnv;
const db = rawEnv.STUDIO_DB as D1Like;
const CONN_KEY = "studio-test-live-keys-conn-key-2026";
const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_CONN_KEY: CONN_KEY,
};
const LIVE = ["sk", "live", "0123456789abcdef"].join("_");
const TESTING = LIVE.replace("live", "test");

/** What each step was given: the connection it asked for, or why it got none. */
const ran: string[] = [];
const app = createStudioApiApp({
  executors: new Map<string, Executor>([
    ...placeholderExecutors,
    [
      "core.format_template",
      async (ctx) => {
        ran.push(
          await (ctx.connection!("sec_pay") as Promise<unknown>).then(
            (found) => JSON.stringify(found),
            (error: unknown) => String(error),
          ),
        );
        return { out: { done: true } };
      },
    ],
  ]),
});

type World = { project: string; orgId: string; token: string };
type Answer = { status: number; text: string; body: Record<string, any> };
async function call(path: string, options: Partial<World> & { body?: unknown } = {}): Promise<Answer> {
  const headers = new Headers({ "content-type": "application/json" });
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.orgId) headers.set("x-org-id", options.orgId);
  const init = options.body === undefined ? {} : { method: "POST", body: JSON.stringify(options.body) };
  const res = await app.fetch(new Request(`https://example.test${path}`, { headers, ...init }), TEST_ENV);
  const text = await res.text();
  return { status: res.status, text, body: (text.startsWith("{") ? JSON.parse(text) : {}) as Record<string, any> };
}
const post = (w: World, path: string, body: object = {}) => call(`/api/projects/${w.project}/${path}`, { ...w, body });

const node = (id: string, type: string, data: object) => ({ id, type, label: id, data });
async function world(): Promise<World> {
  const project = `lk-${crypto.randomUUID().slice(0, 8)}`;
  const signUp = await call("/api/auth/signup", { body: { email: `${project}@example.com`, password: "OwnerPassword123!", displayName: "Owner" } });
  const token = signUp.body.token as string;
  const orgId = (await call("/api/orgs", { token, body: { name: "Live keys", slug: project } })).body.id as string;
  expect((await call(`/api/orgs/${orgId}/projects`, { token, orgId, body: { project } })).status).toBe(201);
  const w = { project, orgId, token };
  const workflow = {
    id: "wf_pay",
    name: "Pay",
    trigger: "core.webhook",
    nodes: [node("n_start", "core.webhook", { path: "/pay", method: "post" }), node("n_pay", "core.format_template", { template: "x" })],
    edges: [{ id: "e1", source: "n_start", target: "n_pay" }],
  };
  const ops = [
    { type: "enable_brick", brickId: "multi-workspace", config: {} },
    { type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
    { type: "add_workflow", workflow },
  ].map((op, i) => ({ opId: `op-${i}`, ...op }));
  const saved = await post(w, "ops", { ops });
  expect(saved.status, saved.text).toBe(200);
  const deployed = await post(w, "sandbox/deploy");
  expect(deployed.status, deployed.text).toBe(200);
  await seedPreviewWorkspace(db, project, "ws_run");
  return w;
}

/** The ways to run something on data that is not production's. */
const WAYS = {
  run: (w: World, body: object = {}) => post(w, "workflows/wf_pay/runs", { connectionSteps: ["n_pay"], ...body }),
  "test run": (w: World, body: object = {}) => post(w, "workflows/wf_pay/runs", { mode: "test", connectionSteps: ["n_pay"], ...body }),
  "step test": (w: World, body: object = {}) => post(w, "workflows/wf_pay/nodes/n_pay/test-step", { input: {}, ...body }),
};
const runsOf = async (w: World) => (await db.prepare("SELECT COUNT(*) AS n FROM px_runs WHERE project_id = ?").bind(w.project).first<{ n: number }>())!.n;
async function refused(w: World, answer: Promise<Answer>) {
  const before = await runsOf(w);
  const got = await answer;
  expect([got.status, got.body.error?.code], got.text).toEqual([403, "SANDBOX_LIVE_PAYMENTS_BLOCKED"]);
  expect(got.text).not.toContain(LIVE);
  expect(ran).toEqual([]);
  expect(await runsOf(w)).toBe(before);
}
/** Saves a secret as a project without a sandbox can: with any scope. */
async function store(w: World, envScope: string, value = LIVE) {
  const status = (to: string) => db.prepare("UPDATE studio_sandboxes SET status = ? WHERE project_id = ?").bind(to, w.project).run();
  await status("expired");
  const saved = await post(w, "secrets", { ref: "sec_pay", label: "Stripe key", appOrBrick: "stripe", value, envScope });
  expect(saved.status, saved.text).toBe(200);
  await status("active");
}
const connect = (w: World, envName: "preview" | "production", value = LIVE) =>
  upsertSealedConnection(
    db,
    { ref: "sec_pay", projectId: w.project, envName, app: "stripe", authType: "api-key", label: "Stripe", scopes: [], credentials: { apiKey: value } },
    CONN_KEY,
  );

beforeEach(() => {
  ran.length = 0;
});

describe.each(Object.keys(WAYS) as Array<keyof typeof WAYS>)("a %s", (way) => {
  it("refuses a live payment key in its request, wherever it is", async () => {
    const w = await world();
    for (const body of [
      { secrets: { STRIPE_SECRET_KEY: LIVE } },
      { secrets: { STRIPE_SECRET_KEY: ` Bearer ${LIVE}` } },
      { secrets: { STRIPE_SECRET_KEY: "live_0123456789" } },
      { connections: { sec_pay: { apiKey: LIVE } } },
      { connections: { sec_pay: { app: "stripe", apiKey: "live_0123456789" } } },
      { connections: { sec_pay: { nested: [{ [LIVE]: "x" }] } } },
      { connections: { sec_pay: { app: LIVE } } },
      { secrets: { [LIVE]: "x" } },
    ])
      await refused(w, WAYS[way](w, body));
    const fine = await WAYS[way](w, { secrets: { STRIPE_SECRET_KEY: TESTING }, connections: { sec_pay: { apiKey: TESTING } } });
    expect(fine.status, fine.text).toBe(200);
  });

  it.each(["all", "preview", "sandbox"])("refuses a saved one it would be given: a secret for %s", async (scope) => {
    const w = await world();
    await store(w, scope === "sandbox" ? "all" : scope);
    // Saving one for the sandbox is refused itself: the row is as an older Studio left it.
    if (scope === "sandbox") await db.prepare("UPDATE studio_secret_vault SET env_scope = 'sandbox' WHERE project_id = ?").bind(w.project).run();
    await db.prepare("DELETE FROM px_connections WHERE project_id = ?").bind(w.project).run();
    await refused(w, WAYS[way](w));
  });

  it("refuses a saved connection it could use, and not one for production only, which it does not get", async () => {
    const w = await world();
    await connect(w, "preview");
    const answer = WAYS[way](w);
    await refused(w, answer);
    expect((await answer).body.error.message).toMatch(/production only/);
    await store(w, "production");
    const done = await WAYS[way](w);
    expect(done.status, done.text).toBe(200);
    expect(ran.join()).toMatch(/production/);
    expect(ran.join() + done.text).not.toContain(LIVE);
  });
});

it("a rerun refuses a live payment key saved after the first run", async () => {
  const w = await world();
  await store(w, "all", TESTING);
  const first = await WAYS.run(w);
  expect(first.body.runStatus, first.text).toBe("succeeded");
  const again = () => post(w, `runs/${first.body.runId}/rerun`, { fromNodeId: "n_pay", connectionSteps: ["n_pay"] });
  ran.length = 0;
  await store(w, "all");
  await refused(w, again());
  await store(w, "production");
  expect((await again()).body.runStatus).toBe("succeeded");
  expect(ran.join()).not.toContain(LIVE);
});

it("an environment Studio does not know is not production", async () => {
  const w = await world();
  await refused(w, WAYS["step test"](w, { env: "Production", secrets: { STRIPE_SECRET_KEY: LIVE } }));
  const production = await WAYS.run(w, { env: "production", secrets: { STRIPE_SECRET_KEY: LIVE } });
  expect(production.body.error?.code).not.toBe("SANDBOX_LIVE_PAYMENTS_BLOCKED");
  expect(ran).toEqual([]);
});

describe("when the project's blueprint can't be read", () => {
  it.each(["an error", "no answer"])("everything that needs it says so and does nothing: %s", async (how) => {
    const w = await world();
    const first = await WAYS.run(w);
    ran.length = 0;
    const real = TEST_ENV.BLUEPRINT_DO;
    /** Fails the reads of the blueprint, and only those. */
    const failing = (which: { test(url: string): boolean }) => {
      TEST_ENV.BLUEPRINT_DO = new Proxy(real, {
        get: (target, key) => {
          const value = (target as any)[key];
          if (key !== "get" && key !== "getByName") return typeof value === "function" ? value.bind(target) : value;
          return (...args: unknown[]) => {
            const stub = value.apply(target, args);
            return {
              fetch: async (url: string, init?: RequestInit) => {
                if (!which.test(String(url))) return stub.fetch(url, init);
                if (how === "no answer") throw new Error("Network connection lost");
                return Response.json({ error: { code: "INTERNAL", message: "no" } }, { status: 500 });
              },
            };
          };
        },
      });
    };
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const read = (path: string) => call(`/api/projects/${w.project}/${path}`, w);
    try {
      failing(/\/state\?/);
      for (const [name, answer] of Object.entries({
        run: await WAYS.run(w),
        "step test": await WAYS["step test"](w),
        rerun: await post(w, `runs/${first.body.runId}/rerun`, { fromNodeId: "n_pay" }),
        "one run": await read(`runs/${first.body.runId}`),
        build: await post(w, "build"),
        secrets: await read("secrets"),
        connections: await read("connections"),
        upgrades: await read("environments/preview/upgrades"),
        openapi: await read("openapi.json"),
      }))
        expect([name, answer.status, answer.body.error?.code]).toEqual([name, 503, "PROJECT_STATE_UNAVAILABLE"]);
      // The run read it, but then the tables of the preview's database can't be checked against it.
      let reads = 0;
      failing({ test: (url: string) => /\/state\?/.test(url) && (reads += 1) > 1 });
      const later = await WAYS.run(w);
      expect([later.status, later.body.error?.code], later.text).toEqual([503, "PROJECT_STATE_UNAVAILABLE"]);
      // The revision the person asked for can't be read: the draft is not run in its place.
      TEST_ENV.BLUEPRINT_DO = real;
      expect((await post(w, "ops", { ops: [{ opId: "op-later", type: "enable_brick", brickId: "dynamic-entities", config: {} }] })).status).toBe(200);
      failing(/\/state\?.*revision=/);
      const older = await post(w, `runs/${first.body.runId}/rerun`, { fromNodeId: "n_pay", useCurrentDraftRev: false });
      expect([older.status, older.body.error?.code], older.text).toEqual([503, "PROJECT_STATE_UNAVAILABLE"]);
      expect((await read(`runs/${first.body.runId}`)).status).toBe(503);
      expect(ran).toEqual([]);
    } finally {
      TEST_ENV.BLUEPRINT_DO = real;
      said.mockRestore();
    }
  });
});
