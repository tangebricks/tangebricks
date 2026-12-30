// Story 14.15: a run or rerun in Studio starts on the data it was asked to run on, once, and says plainly when it can't.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like, Executor } from "@tangebricks/sdk";
import { upsertSealedConnection } from "@tangebricks/runtime";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { createStudioApiApp } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { ensureStudioD1Schema } from "../src/blueprint-do.ts";
import { placeholderExecutors } from "./placeholder-executors.ts";
import { seedPreviewWorkspace } from "./preview-workspace-seed.ts";

const rawEnv = env as unknown as StudioApiEnv;
const db = rawEnv.STUDIO_DB as D1Like;
const CONN_KEY = "studio-test-run-refusals-conn-key-2026";
const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_CONN_KEY: CONN_KEY,
};

/** What each debit step was given: one entry per time it ran. */
const debits: Array<Record<string, unknown>> = [];
let failDebit = false;
const app = createStudioApiApp({
  executors: new Map<string, Executor>([
    ...placeholderExecutors,
    [
      "core.format_template",
      async (ctx) => {
        debits.push({ ...ctx.data });
        if (failDebit) throw new Error("no credit");
        return { out: { charged: ctx.data.template ?? null } };
      },
    ],
  ]),
});

type World = { project: string; orgId: string; token: string };
type Answer = { status: number; text: string; body: Record<string, any> };

async function call(path: string, options: { method?: string; token?: string; orgId?: string; body?: unknown; raw?: string } = {}): Promise<Answer> {
  const headers = new Headers({ "content-type": "application/json" });
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  if (options.orgId) headers.set("x-org-id", options.orgId);
  const body = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const res = await app.fetch(
    new Request(`https://example.test${path}`, {
      method: options.method ?? (body === undefined ? "GET" : "POST"),
      headers,
      ...(body === undefined ? {} : { body }),
    }),
    TEST_ENV,
  );
  const text = await res.text();
  let parsed: Record<string, any> = {};
  try {
    parsed = JSON.parse(text) as Record<string, any>;
  } catch {
    // not JSON
  }
  return { status: res.status, text, body: parsed };
}

const node = (id: string, type: string, data: Record<string, unknown>) => ({ id, type, label: id, data });
const WORKFLOWS = [
  { id: "wf_reads", amount: "{{trigger.amount}}" },
  { id: "wf_plain", amount: "one" },
  { id: "wf_inside", amount: "{{trigger.token.amount}}" },
  { id: "wf_step", amount: "{{ steps . n_start . output . amount }}" },
].map(({ id, amount }) => ({
  id,
  name: id,
  trigger: "core.webhook",
  nodes: [
    node("n_start", "core.webhook", { path: `/${id}`, method: "post" }),
    node("n_pass", "core.noop", {}),
    node("n_debit", "core.format_template", { amount }),
    node("n_end", "core.noop", {}),
  ],
  edges: [
    { id: "e1", source: "n_start", target: "n_pass" },
    { id: "e2", source: "n_pass", target: "n_debit" },
    { id: "e3", source: "n_debit", target: "n_end" },
  ],
}));

async function world(): Promise<World> {
  const project = `rr-${crypto.randomUUID().slice(0, 8)}`;
  const signUp = await call("/api/auth/signup", { body: { email: `${project}@example.com`, password: "OwnerPassword123!", displayName: "Owner" } });
  const token = signUp.body.token as string;
  const orgId = (await call("/api/orgs", { token, body: { name: "Run Org", slug: project } })).body.id as string;
  expect((await call(`/api/orgs/${orgId}/projects`, { token, body: { project } })).status).toBe(201);
  const w = { project, orgId, token };
  const ops = [
    { type: "enable_brick", brickId: "multi-workspace", config: {} },
    { type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
    { type: "enable_brick", brickId: "credit-wallet", config: { creditsPerUnit: 1, minOrderAmount: 1 } },
    ...WORKFLOWS.map((workflow) => ({ type: "add_workflow", workflow })),
  ].map((op, i) => ({ opId: `op-${i}`, ...op }));
  const saved = await call(`/api/projects/${project}/ops`, { ...w, body: { ops } });
  expect(saved.status, saved.text).toBe(200);
  expect((await call(`/api/projects/${project}/sandbox/deploy`, { ...w, body: {} })).status).toBe(200);
  await seedPreviewWorkspace(db, project, "ws_run");
  return w;
}

const post = (w: World, path: string, body: Record<string, unknown> = {}) =>
  call(`/api/projects/${w.project}/${path}`, { ...w, body: { workspaceId: "ws_run", ...body } });
const run = (w: World, workflow: string, body: Record<string, unknown> = {}) => post(w, `workflows/${workflow}/runs`, body);
const pin = (w: World, raw: string) => call(`/api/projects/${w.project}/workflows/wf_reads/nodes/n_start/pin`, { ...w, method: "PUT", raw });
const pins = async (w: World) => (await call(`/api/projects/${w.project}/workflows/wf_reads/pins`, w)).body.pinnedOutputs as Record<string, any>;
const eventsOf = async (runId: string) =>
  (await db.prepare("SELECT COUNT(*) AS n FROM px_step_events WHERE run_id = ?").bind(runId).first<{ n: number }>())?.n ?? 0;

beforeEach(async () => {
  debits.length = 0;
  failDebit = false;
  await ensureStudioD1Schema(db);
  await applyMigration(db, approvalsSql);
});

describe("a rerun and the data its run started with", () => {
  it("runs on the source run's trigger data, again and again, or on the data that is sent", async () => {
    const w = await world();
    failDebit = true;
    const first = await run(w, "wf_reads", { triggerPayload: { amount: 25 } });
    expect(first.body.runStatus, first.text).toBe("failed");
    const second = await post(w, `runs/${first.body.runId}/rerun`);
    expect(second.status, second.text).toBe(200);
    failDebit = false;
    const third = await post(w, `runs/${second.body.runId}/rerun`);
    expect(third.body.runStatus, third.text).toBe("succeeded");
    const sent = await post(w, `runs/${first.body.runId}/rerun`, { triggerPayload: { amount: 7 } });
    expect(sent.body.runStatus, sent.text).toBe("succeeded");
    expect(debits.map((d) => d.amount)).toEqual([25, 25, 25, 7]);
    // The rerun on other data has the first run's trigger step in it: that is not the data it ran on.
    const after = await post(w, `runs/${sent.body.runId}/rerun`, { fromNodeId: "n_debit" });
    expect([after.status, after.body.error?.code]).toEqual([422, "TRIGGER_DATA_UNAVAILABLE"]);
    expect(debits).toHaveLength(4);
  });

  it("refuses when what is kept of it is shortened or has a hidden value the rerun reads", async () => {
    const w = await world();
    for (const triggerPayload of [{ amount: 5, note: "x".repeat(20_000) }, { amount: "Bearer abcdefghij1234" }]) {
      const first = await run(w, "wf_reads", { triggerPayload });
      debits.length = 0;
      const again = await post(w, `runs/${first.body.runId}/rerun`, { fromNodeId: "n_debit", triggerPayload: undefined });
      expect(again.status, again.text).toBe(422);
      expect(debits).toEqual([]);
    }
  });

  it("keeps refusing after a rerun in between that reads none of it", async () => {
    const w = await world();
    const pinned = { usePinnedOutputs: true, pinnedOutputs: { n_start: { out: { trigger: "webhook", body: { amount: 99 } } } } };
    const first = await run(w, "wf_reads", { triggerPayload: { amount: 25 } });
    const other = await post(w, `runs/${first.body.runId}/rerun`, { fromNodeId: "n_debit", triggerPayload: { amount: 7 } });
    const fromPin = await run(w, "wf_reads", { triggerPayload: { amount: 25 }, ...pinned });
    for (const source of [other, fromPin]) {
      const between = await post(w, `runs/${source.body.runId}/rerun`, { fromNodeId: "n_end" });
      expect(between.body.runStatus, between.text).toBe("succeeded");
      debits.length = 0;
      const last = await post(w, `runs/${between.body.runId}/rerun`, { fromNodeId: "n_debit" });
      expect([last.status, last.body.error?.code], last.text).toEqual([422, "TRIGGER_DATA_UNAVAILABLE"]);
      expect(debits).toEqual([]);
    }
  });

  it("refuses a field of a hidden object, and a hidden value of an earlier step", async () => {
    const w = await world();
    for (const [workflow, triggerPayload, code] of [
      ["wf_inside", { token: { amount: 5 } }, "TRIGGER_DATA_UNAVAILABLE"],
      ["wf_step", { amount: "Bearer abcdefghij1234" }, "UPSTREAM_OUTPUT_UNAVAILABLE"],
    ] as const) {
      const first = await run(w, workflow, { triggerPayload });
      expect(first.body.runStatus, first.text).toBe("succeeded");
      debits.length = 0;
      const again = await post(w, `runs/${first.body.runId}/rerun`, { fromNodeId: "n_debit" });
      expect([again.status, again.body.error?.code], again.text).toEqual([422, code]);
      expect(debits).toEqual([]);
    }
  });

  it("does not ask for it when no step that runs reads it", async () => {
    const w = await world();
    const first = await run(w, "wf_plain", { triggerPayload: { token: "abcdefghij1234" } });
    const again = await post(w, `runs/${first.body.runId}/rerun`, { fromNodeId: "n_debit" });
    expect(again.body.runStatus, again.text).toBe("succeeded");
    // From the trigger on, every step gets all of it, and the hidden value is not the real one.
    const whole = await post(w, `runs/${first.body.runId}/rerun`, { fromNodeId: "n_start" });
    expect([whole.status, whole.body.error?.code]).toEqual([422, "TRIGGER_DATA_UNAVAILABLE"]);
    expect(debits).toHaveLength(2);
  });

  it("refuses a run that was a step test, as it refuses a test run", async () => {
    const w = await world();
    const tested = await post(w, "workflows/wf_plain/nodes/n_start/test-step", { input: { amount: 1 } });
    expect(tested.status, tested.text).toBe(200);
    const again = await post(w, `runs/${tested.body.runId}/rerun`, { fromNodeId: "n_start" });
    expect([again.status, again.body.error?.code]).toEqual([409, "TEST_RUN_NOT_RERUNNABLE"]);
    expect(debits).toEqual([]);
  });
});

describe("a run that can't start", () => {
  it("says what is wrong with the workflow", async () => {
    const w = await world();
    const broken = { ...WORKFLOWS[1]!, id: "wf_broken", nodes: [], edges: [] };
    const saved = await call(`/api/projects/${w.project}/ops`, { ...w, body: { ops: [{ opId: "op-b", type: "add_workflow", workflow: broken }] } });
    expect(saved.status, saved.text).toBe(200);
    const res = await run(w, "wf_broken", { runId: "run_broken" });
    expect([res.status, res.body.error?.code], res.text).toEqual([422, "WORKFLOW_INVALID"]);
    expect(res.body.error.issues.length).toBeGreaterThan(0);
    expect(await db.prepare("SELECT 1 FROM px_runs WHERE run_id = 'run_broken'").first()).toBeNull();
  });

  it("does not run the draft in place of a deployed workflow that is not there", async () => {
    const w = await world();
    const res = await run(w, "wf_plain", { env: "production", useDeployedGraph: true });
    expect([res.status, res.body.error?.code], res.text).toEqual([409, "DEPLOYED_WORKFLOW_NOT_FOUND"]);
    expect(debits).toEqual([]);
  });

  it("a run id is used once: later, at the same moment, by a rerun and by another project", async () => {
    const w = await world();
    const runId = `run_mine_${w.project}`;
    const both = await Promise.all([run(w, "wf_plain", { runId }), run(w, "wf_plain", { runId })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const events = await eventsOf(runId);
    const other = await world();
    for (const res of [
      await run(w, "wf_plain", { runId }),
      await run(w, "wf_reads", { runId, triggerPayload: { amount: 3 } }),
      await post(w, `runs/${runId}/rerun`, { runId, fromNodeId: "n_debit" }),
      await run(other, "wf_plain", { runId }),
    ]) {
      expect([res.status, res.body.error?.code], res.text).toEqual([409, "RUN_ID_USED"]);
    }
    expect(debits).toHaveLength(1);
    expect(await eventsOf(runId)).toBe(events);
  });
});

describe("the input of a step test, and pins", () => {
  it("a shortened output is not used as a step's input", async () => {
    const w = await world();
    await run(w, "wf_plain", { triggerPayload: { note: "x".repeat(20_000) } });
    debits.length = 0;
    const res = await post(w, "workflows/wf_plain/nodes/n_debit/test-step");
    expect([res.status, res.body.error?.code], res.text).toEqual([422, "UPSTREAM_OUTPUT_UNAVAILABLE"]);
    expect((await post(w, "workflows/wf_plain/nodes/n_debit/test-step", { input: { typed: true } })).status).toBe(200);
    const spaced = {
      input: {},
      config: { amount: "{{ steps . n_pass . out . note }}" },
      upstreamSteps: { n_pass: { out: { __truncated: true, preview: "x" } } },
    };
    expect((await post(w, "workflows/wf_plain/nodes/n_debit/test-step", spaced)).body.error?.code).toBe("UPSTREAM_OUTPUT_UNAVAILABLE");
    // Nor from a pin: left out, the pinned step would run for real.
    debits.length = 0;
    const shortened = { out: { __truncated: true, originalBytes: 9000, preview: "x" } };
    const pinned = await run(w, "wf_plain", { usePinnedOutputs: true, pinnedOutputs: { n_pass: shortened } });
    expect([pinned.status, pinned.body.error?.code], pinned.text).toEqual([422, "UPSTREAM_OUTPUT_UNAVAILABLE"]);
    expect(debits).toEqual([]);
  });

  it("a pin that can't be read, names no output or is shortened changes nothing", async () => {
    const w = await world();
    expect((await pin(w, JSON.stringify({ output: { amount: 9 } }))).status).toBe(200);
    const shortened = { output: { out: { __truncated: true, originalBytes: 9000, preview: "x" } } };
    for (const raw of ["{not json", "[]", "null", JSON.stringify({ sourceRunId: "run_1" }), JSON.stringify(shortened)]) {
      const res = await pin(w, raw);
      expect([400, 422], raw).toContain(res.status);
      expect((await pins(w)).n_start.output).toEqual({ amount: 9 });
    }
    expect((await pin(w, JSON.stringify({ output: null }))).status).toBe(200);
  });

  it("a stored connection's value is not kept in a pin", async () => {
    const w = await world();
    await upsertSealedConnection(
      db,
      {
        ref: "sec_pin",
        projectId: w.project,
        envName: "preview",
        workspaceId: "default",
        app: "slack",
        authType: "bearer",
        label: "Slack",
        credentials: { accessToken: "stored_value_1234", username: "customer", accountId: "12345678" },
      },
      CONN_KEY,
    );
    const res = await pin(w, JSON.stringify({ output: { echoed: "sent with stored_value_1234" }, sourceRunId: "stored_value_1234" }));
    expect(res.status, res.text).toBe(200);
    expect((await pin(w, JSON.stringify({ output: { nested: { stored_value_1234: 1 } } }))).body.error?.code).toBe("SECRET_NOT_PINNABLE");
    // A stored word inside an ordinary name, and a number, are no secret in a field's name.
    expect((await pin(w, JSON.stringify({ output: { customer_id: 5, order: 9912345678001, list: [1, 2] } }))).status).toBe(200);
    expect(res.text + JSON.stringify(await pins(w))).not.toContain("stored_value_1234");
  });
});
