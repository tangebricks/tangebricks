// Story 14.15: a deployed app's rerun starts on its source run's data, or runs nothing.
import { env } from "cloudflare:workers";
import { expect, test } from "vitest";
import type { D1Like, Executor } from "@tangebricks/sdk";
import { signControlPlaneRequest } from "@tangebricks/telemetry";
import { buildExecutorsFromCatalog, buildRegistryFromCatalog, handleWorkflowRerunRequest, handleWorkflowRunRequest } from "../src/index.ts";

const db = (env as unknown as { DB: D1Like }).DB;
const secret = "px-rerun-trigger-test-secret";
const registry = buildRegistryFromCatalog();
const ran: unknown[] = [];
const executors = new Map<string, Executor>([
  ...buildExecutorsFromCatalog(),
  [
    "core.format_template",
    async (ctx) => {
      ran.push(ctx.data.template);
      return { out: {} };
    },
  ],
]);

async function send(path: "/__px/runs" | "/__px/runs/rerun", trigger: string, body: Record<string, unknown>, production = false) {
  const payload = JSON.stringify({
    requestId: crypto.randomUUID(),
    workflowId: "wf",
    workspaceId: "ws_test",
    graph: {
      nodes: [
        { id: "a", type: trigger, data: {} },
        { id: "b", type: "core.format_template", data: { template: "{{trigger.kind}}" } },
        { id: "c", type: "core.noop", data: {} },
      ],
      edges: [
        { id: "e1", source: "a", target: "b" },
        { id: "e2", source: "b", target: "c" },
      ],
    },
    ...body,
  });
  const request = new Request(`https://app.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(await signControlPlaneRequest(secret, "POST", path, payload)) },
    body: payload,
  });
  const handle = path === "/__px/runs" ? handleWorkflowRunRequest : handleWorkflowRerunRequest;
  const options = {
    registry,
    executors,
    db,
    telemetrySecret: secret,
    ...(production ? { env: { PX_ENV: "production", PX_CAPTURE_STEP_IO_IN_PROD: "false" } } : {}),
  };
  const res = (await handle(request, options))!;
  return { status: res.status, body: (await res.json()) as { runId: string; runStatus: string; error?: { code: string } } };
}

test.each([
  ["core.webhook", { kind: "x" }, "x"],
  ["dynamic-entities.record_created", { kind: "x" }, "x"],
  ["webhook-gateway.inbound_webhook", { kind: "x" }, "x"],
  ["core.schedule", { kind: "x" }, null],
  ["core.brick_event", { kind: "x" }, null],
])("%s: the rerun gets the same data, or is refused", async (trigger, triggerPayload, again) => {
  const first = await send("/__px/runs", trigger, { triggerPayload });
  expect(first.body.runStatus).toBe("succeeded");
  ran.length = 0;
  const res = await send("/__px/runs/rerun", trigger, { sourceRunId: first.body.runId, fromNodeId: "b" });
  expect([res.status, res.body.error?.code, ran]).toEqual(again === null ? [422, "TRIGGER_DATA_UNAVAILABLE", []] : [200, undefined, [again]]);
});

test("a run id is used once, and a run that kept no step data can't be rerun from a step", async () => {
  const runId = `run_${crypto.randomUUID()}`;
  expect((await send("/__px/runs", "core.webhook", { runId, triggerPayload: { kind: "x" } }, true)).status).toBe(200);
  ran.length = 0;
  expect((await send("/__px/runs", "core.webhook", { runId }, true)).body.error?.code).toBe("RUN_ID_USED");
  // Also after the app was told to keep step data again.
  for (const production of [true, false]) {
    const res = await send("/__px/runs/rerun", "core.webhook", { sourceRunId: runId, fromNodeId: "b", triggerPayload: { kind: "y" } }, production);
    expect([res.status, res.body.error?.code, ran]).toEqual([422, "UPSTREAM_OUTPUT_UNAVAILABLE", []]);
  }
});

test("a test of one step is not rerun", async () => {
  const first = await send("/__px/runs", "core.webhook", { triggerType: "rehearsal" });
  ran.length = 0;
  const res = await send("/__px/runs/rerun", "core.webhook", { sourceRunId: first.body.runId, fromNodeId: "b", triggerPayload: {} });
  expect([res.status, res.body.error?.code, ran]).toEqual([409, "TEST_RUN_NOT_RERUNNABLE", []]);
});
