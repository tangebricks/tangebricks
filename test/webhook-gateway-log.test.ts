// Story 14.15: webhook-gateway's line in the app's log, against the table the telemetry package makes.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration, type D1Like } from "@tangebricks/sdk";
import m0001 from "../bricks/webhook-gateway/migrations/0001_webhook_gateway.sql?raw";
import m0002 from "../bricks/webhook-gateway/migrations/0002_webhook_signature_scheme.sql?raw";
import { createWebhookRoutes, signHmacSha256, WebhookService, type WebhookEnv, type WebhookGatewayAdapter } from "../bricks/webhook-gateway/src/index.ts";
import { PX_TELEMETRY_MIGRATION_SQL } from "../packages/telemetry/src/index.ts";

const db = env.DB as D1Like;
const WS = "ws_log";
const SECRET = "log_signing_secret_0123456789abcdef";

beforeEach(async () => {
  for (const table of ["px_webhook_deliveries", "wh_subscriptions", "px_connections", "wh_deliveries", "wh_endpoints", "px_logs"]) {
    await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  }
  for (const sql of [m0001, m0002, PX_TELEMETRY_MIGRATION_SQL]) await applyMigration(db, sql);
});

async function deliver(body: string, adapter?: WebhookGatewayAdapter, vars: Record<string, unknown> = {}) {
  const sub = await new WebhookService(db).registerSubscription({
    workspaceId: WS,
    workflowId: "wf_log",
    app: "custom",
    triggerId: "event",
    verifier: "hmac-sha256",
    signingSecret: SECRET,
  });
  const app = new Hono<WebhookEnv>().route("/api", createWebhookRoutes({ adapter }));
  const signature = await signHmacSha256(body, SECRET);
  const request = new Request(`http://localhost/api/webhooks/in/${sub.id}`, {
    method: "POST",
    headers: { "x-hub-signature-256": `sha256=${signature}` },
    body,
  });
  const res = await app.fetch(request, { DB: db, ...vars } as unknown as WebhookEnv["Bindings"]);
  expect(res.status).toBe(200);
  const logs = (await db.prepare("SELECT * FROM px_logs").all<Record<string, unknown>>()).results;
  expect(logs).toHaveLength(1);
  return { sub, signature, log: logs[0]!, fields: JSON.parse(String(logs[0]!.fields_json)) as Record<string, unknown> };
}

describe("webhook-gateway writes one line per delivery in px_logs", () => {
  it("nothing starts a workflow: webhook.received without a run id, and without body, secret or signature", async () => {
    const { sub, signature, log, fields } = await deliver(JSON.stringify({ id: "evt_log", note: "private text" }));
    expect(log).toMatchObject({ level: "info", brick_id: "webhook-gateway", workspace_id: WS, workflow_id: "wf_log", run_id: null, env_name: "preview" });
    expect(fields).toMatchObject({ event: "webhook.received", subscriptionId: sub.id, eventId: "evt_log", runId: null });
    for (const hidden of ["private text", SECRET, signature]) expect(JSON.stringify(log)).not.toContain(hidden);
  });

  it("an adapter starts a run: trigger.fired with its id, in the environment the app runs in", async () => {
    const { log, fields } = await deliver('{"id":"evt_run"}', { onTriggerWorkflow: () => ({ runId: "run_real" }) }, { PX_ENVIRONMENT: "production" });
    expect(log).toMatchObject({ run_id: "run_real", env_name: "production" });
    expect(fields).toMatchObject({ event: "trigger.fired", runId: "run_real" });
  });
});
