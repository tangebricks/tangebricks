import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { TELEMETRY_SIGNATURE_HEADER, signTelemetryWebhook } from "@tangebricks/telemetry";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { app, ensureStudioD1Schema } from "../src/index.ts";
import type { BlueprintDO } from "../src/blueprint-do.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { getBlueprintStub } from "../src/blueprint-stub.ts";
import { ensureTestProjectToken } from "./project-token.ts";
import { activateTestSandbox } from "./sandbox-data-store.ts";
import { postOpsWithReview } from "./human-session.ts";
import { secretsOfProject } from "./project-secrets.ts";

// Story 16.9: the switch for step data in production and the extra keys count on every way in for the data of a run, in
// Studio's database and in the project's object.

const studioEnv = env as unknown as StudioApiEnv;
const db = studioEnv.STUDIO_DB;
const CANARY = "canary-7731-4420";
const SEEN = "plain-5512";
let name = "";
let headers: Record<string, string>;
let orgId = "";

const post = (path: string, body: unknown, method = "POST") =>
  app.request(
    `/api/projects/${name}${path}`,
    { method, headers: { ...headers, "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify(body) },
    studioEnv,
  );
/** Everything stored about runs of the project, as one text per place. */
async function stored() {
  let rows = "";
  for (const table of ["px_runs", "px_step_events", "px_logs"])
    rows += JSON.stringify((await db.prepare(`SELECT * FROM ${table} WHERE project_id = ?`).bind(name).all()).results);
  const copies = await runInDurableObject(getBlueprintStub(studioEnv, name) as never, (instance: BlueprintDO, state) => {
    instance.ensureTables();
    return JSON.stringify([
      (state.storage.sql.exec("SELECT * FROM telemetry_runs") as { toArray(): unknown[] }).toArray(),
      (state.storage.sql.exec("SELECT * FROM telemetry_events") as { toArray(): unknown[] }).toArray(),
      (state.storage.sql.exec("SELECT * FROM pinned_outputs") as { toArray(): unknown[] }).toArray(),
    ]);
  });
  return { rows, copies };
}
const envsOf = async () =>
  (await db.prepare("SELECT DISTINCT env_name AS e FROM px_runs WHERE project_id = ?").bind(name).all<{ e: string | null }>()).results!.map((r) => r.e);

const event = (runId: string) => ({
  eventId: `${runId}:n1:succeeded:1`,
  runId,
  workflowId: "wf",
  revision: 1,
  workspaceId: "ws_app",
  nodeId: "n1",
  status: "succeeded",
  durationMs: 1,
  retries: 0,
  inputPreview: JSON.stringify({ customer_pin: CANARY, note: SEEN }),
  outputPreview: JSON.stringify({ body: `{"customer_pin":"${CANARY}"}`, note: SEEN }),
  errorStack: `Error: customer_pin=${CANARY}`,
  createdAt: new Date().toISOString(),
});
const run = (runId: string) => ({
  runId,
  workflowId: "wf",
  revision: 1,
  triggerType: "manual",
  workspaceId: "ws_app",
  status: "failed",
  durationMs: 1,
  retries: 0,
  errorStack: `Error: customer_pin=${CANARY}`,
  startedAt: new Date().toISOString(),
});
async function report(body: Record<string, unknown>) {
  const text = JSON.stringify({ project: name, ...body });
  const signature = await signTelemetryWebhook(text, (await secretsOfProject(studioEnv, name)).webhook);
  return app.request(
    `/api/projects/${name}/telemetry/webhook`,
    { method: "POST", headers: { "content-type": "application/json", [TELEMETRY_SIGNATURE_HEADER]: signature }, body: text },
    studioEnv,
  );
}

beforeAll(async () => {
  await ensureStudioD1Schema(db);
});
async function project(captureStepIoInProd: boolean) {
  name = `ways-${crypto.randomUUID().slice(0, 8)}`;
  ({ headers, orgId } = await ensureTestProjectToken(studioEnv, name));
  await activateTestSandbox(db, { project: name, orgId });
  const saved = await post("/settings/retention", { captureStepIoInProd, additionalRedactKeys: ["customer_pin"] }, "PUT");
  expect(saved.status, await saved.clone().text()).toBe(200);
  expect(await saved.json()).toMatchObject({ settings: { captureStepIoInProd, additionalRedactKeys: ["customer_pin"], oldDataDeletedAt: null } });
  const node = { id: "n_start", type: "core.webhook", position: { x: 0, y: 0 }, data: { method: "post" } };
  const added = await postOpsWithReview(studioEnv, name, headers, {
    ops: [{ opId: "op_wf", type: "add_workflow", workflow: { id: "wf", name: "Wf", nodes: [node], edges: [] } }],
  });
  expect(added.status, await added.clone().text()).toBe(200);
}
const expectHidden = async (seen: boolean) => {
  const { rows, copies } = await stored();
  for (const [place, text] of Object.entries({ rows, copies })) {
    expect(text, place).not.toContain(CANARY);
    if (seen) expect(text, place).toContain(SEEN);
    else expect(text, place).not.toContain(SEEN);
  }
};
afterEach(() => vi.unstubAllGlobals());

describe("the project's settings on every way in for the data of a run", () => {
  test("a run in Studio, a rerun, a tested step and a pin hide the extra keys and keep the rest", async () => {
    await project(false);
    const ran = await post("/workflows/wf/runs", { payload: { customer_pin: CANARY, note: SEEN, text: `customer_pin: ${CANARY}` } });
    expect(ran.status, await ran.clone().text()).toBe(200);
    await expectHidden(true);
    expect(await envsOf()).toEqual(["preview"]);
    const { runId } = (await ran.json()) as { runId: string };
    const again = await post(`/runs/${runId}/rerun`, { fromNodeId: "n_start", triggerPayload: { customer_pin: CANARY, note: SEEN } });
    expect(again.status, await again.clone().text()).toBe(200);
    const tested = await post("/workflows/wf/nodes/n_start/test-step", { input: { customer_pin: CANARY, note: SEEN, text: `{"customer_pin":"${CANARY}"}` } });
    expect(tested.status, await tested.clone().text()).toBe(200);
    const pinned = await post("/workflows/wf/nodes/n_start/pin", { output: { customer_pin: CANARY, note: SEEN, body: `{"customer_pin":"${CANARY}"}` } }, "PUT");
    expect(pinned.status, await pinned.clone().text()).toBe(200);
    await expectHidden(true);
  });

  test("a report of a deployed app is cleaned before it is stored", async () => {
    await project(true);
    const log = {
      logId: `log_${name}`,
      ts: new Date().toISOString(),
      level: "info",
      message: `${SEEN} customer_pin=${CANARY}`,
      workspaceId: "ws_app",
      fields: { customer_pin: CANARY },
    };
    const res = await report({ envName: "production", run: run(`run_${name}`), events: [event(`run_${name}`)], logs: [log] });
    expect(res.status, await res.clone().text()).toBe(200);
    await expectHidden(true);
    expect(await envsOf()).toEqual(["production"]);
    expect((await db.prepare("SELECT env_name AS e FROM px_logs WHERE project_id = ?").bind(name).first<{ e: string }>())!.e).toBe("production");
  });

  test.each([
    ["production", false],
    [undefined, false],
    ["preview", true],
  ] as const)("with the switch off, a report from %s keeps its step data: %s", async (envName, kept) => {
    await project(false);
    const res = await report({ ...(envName ? { envName } : {}), run: { ...run(`run_${name}`), errorStack: null }, events: [event(`run_${name}`)] });
    expect(res.status, await res.clone().text()).toBe(200);
    await expectHidden(kept);
    expect((await db.prepare("SELECT status AS s FROM px_step_events WHERE project_id = ?").bind(name).first<{ s: string }>())!.s).toBe("succeeded");
  });

  test("what Studio pulls from a deployed app is cleaned before it is stored", async () => {
    await project(false);
    await db
      .prepare(
        "INSERT INTO deployments (deploy_id, project_id, org_id, env_name, revision, build_hash, code_hash, graph_hash, action, worker_url, version_id, database_id, actor_id, state_json, created_at) VALUES (?, ?, ?, 'production', 1, 'b', 'c', 'g', 'deploy', 'https://app.example.test', 'v', 'd', 'a', '{}', ?)",
      )
      .bind(crypto.randomUUID(), name, orgId, new Date().toISOString())
      .run();
    vi.stubGlobal("fetch", async () => Response.json({ runs: [run(`run_${name}`)], events: [event(`run_${name}`)], nextCursor: 1, hasMore: false }));
    const res = await post("/telemetry/reconcile", { env: "production", workspaceId: "ws_app" });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ reconciledEvents: 1 });
    await expectHidden(false);
    expect(await envsOf()).toEqual(["production"]);
  });

  test("log lines sent to Studio are cleaned before they are stored", async () => {
    await project(true);
    const res = await post("/environments/production/logs", {
      entries: [
        { message: `customer_pin: ${CANARY}`, workspaceId: "ws_app", fields: { customer_pin: CANARY, body: `{"customer_pin":"${CANARY}"}`, note: SEEN } },
      ],
    });
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await res.text()).not.toContain(CANARY);
    const { rows } = await stored();
    expect(rows).not.toContain(CANARY);
    expect(rows).toContain(SEEN);
  });
});
