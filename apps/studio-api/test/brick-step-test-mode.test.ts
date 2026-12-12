import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { getRunRecord, listStepEventsForRun } from "@tangebricks/telemetry";
import { catalog } from "@tangebricks/assembler/catalog";
import { buildRegistryFromCatalog, isDryRunExecutor, isNotConfiguredExecutor, withDryBrickActions } from "@tangebricks/runtime";
import { createStudioApiApp, defaultStudioRuntimeExecutors, ensureStudioD1Schema } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { ensureTestProjectToken } from "./project-token.ts";
import { postOpsWithReview, signInTestHuman } from "./human-session.ts";
import { seedPreviewWorkspace } from "./preview-workspace-seed.ts";
import { activateTestSandbox } from "./sandbox-data-store.ts";

// Story 9.2 (R7): testing a brick step shows what it would do, says nothing was sent and sends nothing; real runs are
// unchanged. Studio's default wiring (no injected executors): every brick action is the NOT_CONFIGURED executor (0.9).
const app = createStudioApiApp();
const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;
const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  PX_TELEMETRY_SECRET: "px-studio-brick-test-mode-secret-2026",
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
};

let PROJECT = "brick-test-mode";
let orgId = "";
const WORKSPACE = "ws_brick_test";
const SEND = "omnichannel-outbound.send_message";
const MESSAGE = { recipient: "priya@example.com", subject: "Low balance", body: "Your balance is below 50 credits." };
const CANARY = "sk_live_canary_brick_test_mode_5566";

interface DryOut {
  sent: false;
  mode: "dry";
  nodeType: string;
  summary: string;
  wouldDo: Record<string, unknown>;
  note: string;
}

let headers: Record<string, string>;

async function post(path: string, body: unknown, envOverride: StudioApiEnv = TEST_ENV, method = "POST"): Promise<Response> {
  return app.fetch(
    new Request(
      path.startsWith("/runs/")
        ? `http://localhost/api/projects/${PROJECT}${path}`
        : `http://localhost/api/projects/${PROJECT}/workflows/${path.startsWith("@chain") ? `wf_chain${path.slice(6)}` : `wf_alert${path}`}`,
      {
        method,
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    ),
    envOverride,
  );
}

async function auditRows(runId: string): Promise<Array<{ status: string; details: Record<string, unknown> }>> {
  const rows = await studioDb
    .prepare("SELECT status, details_json FROM studio_audit_logs WHERE project_id = ? AND action = 'workflow.run'")
    .bind(PROJECT)
    .all<{ status: string; details_json: string }>();
  return (rows.results ?? [])
    .map((r) => ({ status: r.status, details: JSON.parse(r.details_json) as Record<string, unknown> }))
    .filter((r) => r.details.runId === runId);
}

describe("story 9.2: a brick step is tested without sending anything", () => {
  const originalFetch = globalThis.fetch;
  const outbound: string[] = [];

  beforeEach(async () => {
    await ensureStudioD1Schema(studioDb);
    await studioDb.batch([studioDb.prepare("DELETE FROM px_step_events"), studioDb.prepare("DELETE FROM px_runs")]);
    PROJECT = `brick-test-mode-${crypto.randomUUID().slice(0, 8)}`;
    const projectToken = await ensureTestProjectToken(TEST_ENV, PROJECT);
    headers = projectToken.headers;
    orgId = projectToken.orgId;
    const setup = await postOpsWithReview(TEST_ENV, PROJECT, headers, {
      author: { type: "human", id: "priya" },
      ops: [
        { opId: `op-${crypto.randomUUID()}`, type: "enable_brick", brickId: "multi-workspace" },
        { opId: `op-${crypto.randomUUID()}`, type: "enable_brick", brickId: "omnichannel-outbound" },
        {
          opId: `op-${crypto.randomUUID()}`,
          type: "add_workflow",
          workflow: {
            id: "wf_alert",
            name: "Low balance alert",
            // J2's trigger is a brick event: it hands the payload on as it is (a webhook trigger's `body` is the whole
            // request body, so a message's body would need mapping first).
            trigger: "core.brick_event",
            nodes: [
              { id: "trig", type: "core.brick_event", label: "Balance changed", data: {} },
              { id: "check", type: "core.if", label: "Below 50", data: { field: "balance", operator: "lt", value: 50 } },
              { id: "send", type: SEND, label: "Send message", data: { channel: "email" } },
            ],
            edges: [
              { id: "e1", source: "trig", sourceHandle: "out", target: "check", targetHandle: "in" },
              { id: "e2", source: "check", sourceHandle: "true", target: "send", targetHandle: "in" },
            ],
          },
        },
        {
          opId: `op-${crypto.randomUUID()}`,
          type: "add_workflow",
          workflow: {
            // An HTTP step after Send message (it must not run in a test) and an independent HTTP branch (it does).
            id: "wf_chain",
            name: "Alert then call",
            trigger: "core.brick_event",
            nodes: [
              { id: "trig", type: "core.brick_event", label: "Balance changed", data: {} },
              { id: "send", type: SEND, label: "Send message", data: { channel: "email" } },
              { id: "hook", type: "core.http_request", label: "After send", data: { method: "post", url: "http://fixture.local/after-send", timeoutMs: 2000 } },
              { id: "ping", type: "core.http_request", label: "Ping", data: { method: "post", url: "http://fixture.local/ping", timeoutMs: 2000 } },
            ],
            edges: [
              { id: "c1", source: "trig", sourceHandle: "out", target: "send", targetHandle: "in" },
              { id: "c2", source: "send", sourceHandle: "out", target: "hook", targetHandle: "in" },
              { id: "c3", source: "trig", sourceHandle: "out", target: "ping", targetHandle: "in" },
            ],
          },
        },
      ],
    });
    expect(setup.status).toBe(200);
    await seedPreviewWorkspace(studioDb, PROJECT, WORKSPACE);
    // Every outbound call made during a test is recorded; the brick step must make none.
    outbound.length = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("http://localhost/")) outbound.push(url);
      if (url.startsWith("http://fixture.local/"))
        return new Response(typeof init?.body === "string" ? init.body : "{}", { status: 200, headers: { "content-type": "application/json" } });
      return originalFetch(input, init);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  test("Test Step on Send message returns the message that would be sent, passed, `mode: dry`, `sent: false`", async () => {
    const res = await post("/nodes/send/test-step", { workspaceId: WORKSPACE, input: { in: MESSAGE } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; mode: string; sent?: boolean; runId: string; output: { out: DryOut } };
    expect(body.status).toBe("succeeded");
    expect(body.mode).toBe("dry");
    expect(body.sent).toBe(false);
    expect(body.output.out).toMatchObject({
      sent: false,
      mode: "dry",
      nodeType: SEND,
      summary: "Would send an email to priya@example.com.",
      wouldDo: { channel: "email", ...MESSAGE },
    });
    expect(body.output.out.note).toMatch(/^Not sent\./);
    expect(outbound).toEqual([]);

    // The step event and the audit log say it was not sent.
    const events = await listStepEventsForRun(studioDb, body.runId, { projectId: PROJECT });
    expect(events[0]?.outputPreview).toContain('"sent":false');
    const audit = await auditRows(body.runId);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toMatchObject({ rehearsal: true, mode: "dry", sent: false });
  });

  test("Test Step with invalid inputs fails with what, why and a fix, and sends nothing", async () => {
    const res = await post("/nodes/send/test-step", { workspaceId: WORKSPACE, input: { in: { recipient: "priya", body: "hi" } } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      mode: string;
      sent?: boolean;
      error: { whatHappened: string; why: string; whatToDo: string; field: string };
    };
    expect(body.status).toBe("failed");
    expect(body.mode).toBe("dry");
    expect(body.sent).toBe(false);
    expect(body.error.whatHappened).toMatch(/tested without sending.*Nothing was sent/);
    expect(body.error.why).toBe("The recipient is not one valid email address.");
    expect(body.error.whatToDo).toBe("Use an address like name@example.com.");
    expect(body.error.field).toBe("recipient");
    expect(outbound).toEqual([]);
  });

  test("a test run of trigger, If and Send message passes with the message that would be sent; a real run still fails NOT_CONFIGURED", async () => {
    const payload = { balance: 20, ...MESSAGE };
    const testRes = await post("/runs", { mode: "test", workspaceId: WORKSPACE, triggerPayload: payload });
    expect(testRes.status).toBe(200);
    const test = (await testRes.json()) as {
      runId: string;
      runStatus: string;
      mode: string;
      triggerType: string;
      notSent: string[];
      outputs: Record<string, { out?: unknown }>;
      failed: Record<string, string>;
    };
    expect(test.runStatus).toBe("succeeded");
    expect(test.mode).toBe("test");
    expect(test.triggerType).toBe("test");
    expect(test.notSent).toEqual(["send"]);
    expect(test.failed).toEqual({});
    expect(test.outputs.send?.out).toMatchObject({ sent: false, mode: "dry", wouldDo: { channel: "email", ...MESSAGE } });
    expect(outbound).toEqual([]);
    expect((await getRunRecord(studioDb, test.runId, { projectId: PROJECT }))?.triggerType).toBe("test");
    const testAudit = await auditRows(test.runId);
    expect(testAudit[0]).toMatchObject({ status: "succeeded", details: { mode: "test", notSent: ["send"] } });

    // The same workflow, run for real: unchanged, Send message fails NOT_CONFIGURED and nothing says "not sent". A real run
    // writes to the project's preview (story 11.25: a test run never needs one).
    await activateTestSandbox(studioDb, { project: PROJECT, orgId });
    const realRes = await post("/runs", { workspaceId: WORKSPACE, triggerPayload: payload });
    expect(realRes.status).toBe(200);
    const real = (await realRes.json()) as {
      runId: string;
      runStatus: string;
      mode: string;
      triggerType: string;
      notSent: string[];
      failed: Record<string, string>;
    };
    expect(real.runStatus).toBe("failed");
    expect(real.mode).toBe("run");
    expect(real.triggerType).toBe("manual");
    expect(real.notSent).toEqual([]);
    expect(real.failed.send).toMatch(/^NOT_CONFIGURED: omnichannel-outbound\.send_message/);
    const realAudit = await auditRows(real.runId);
    expect(realAudit[0]).toMatchObject({ status: "failed", details: { mode: "run" } });
    expect(realAudit[0]?.details.notSent).toBeUndefined();
  });

  test("a test run with invalid inputs fails with what, why and a fix per step", async () => {
    const res = await post("/runs", { mode: "test", workspaceId: WORKSPACE, triggerPayload: { balance: 20, recipient: "priya@example.com" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      runStatus: string;
      notSent: string[];
      stepErrors: Record<string, { whatHappened: string; why: string; whatToDo: string; field: string }>;
    };
    expect(body.runStatus).toBe("failed");
    expect(body.notSent).toEqual(["send"]);
    expect(body.stepErrors.send).toMatchObject({ field: "body", why: "The message has no body and no template." });
    expect(body.stepErrors.send?.whatToDo).toMatch(/body/);
    expect(outbound).toEqual([]);
  });

  test("a sealed secret that reaches the message is shown as [REDACTED]", async () => {
    const human = await signInTestHuman(TEST_ENV, "brick-test-mode", "owner", PROJECT);
    const sealed = await app.fetch(
      new Request(`http://localhost/api/projects/${PROJECT}/secrets`, {
        method: "POST",
        headers: { ...human.headers, "content-type": "application/json" },
        body: JSON.stringify({ ref: "sec_alert_canary", kind: "api_key", label: "Canary", appOrBrick: SEND, value: CANARY }),
      }),
      TEST_ENV,
    );
    expect(sealed.status).toBe(200);

    const stepRes = await post("/nodes/send/test-step", { workspaceId: WORKSPACE, input: { in: { ...MESSAGE, body: `token ${CANARY}` } } });
    const stepText = await stepRes.text();
    expect(stepText).not.toContain(CANARY);
    expect((JSON.parse(stepText) as { output: { out: DryOut } }).output.out.wouldDo.body).toBe("token [REDACTED]");

    const runRes = await post("/runs", { mode: "test", workspaceId: WORKSPACE, triggerPayload: { balance: 20, ...MESSAGE, body: `token ${CANARY}` } });
    const runText = await runRes.text();
    expect(runText).not.toContain(CANARY);
    const run = JSON.parse(runText) as { runId: string; outputs: Record<string, { out: DryOut }> };
    expect(run.outputs.send?.out.wouldDo.body).toBe("token [REDACTED]");
    const events = await listStepEventsForRun(studioDb, run.runId, { projectId: PROJECT });
    expect(JSON.stringify(events)).not.toContain(CANARY);
  });

  test("a test run is refused in production and an unknown mode is refused; nothing runs", async () => {
    const before = Number((await studioDb.prepare("SELECT COUNT(*) AS c FROM px_runs").first<{ c: number }>())?.c ?? 0);
    const prod = await post("/runs", { mode: "test", env: "production", workspaceId: WORKSPACE, triggerPayload: {} });
    expect(prod.status).toBe(403);
    expect(((await prod.json()) as { error: { code: string } }).error.code).toBe("REHEARSAL_FORBIDDEN_IN_PRODUCTION");
    const bad = await post("/runs", { mode: "dry-ish", workspaceId: WORKSPACE, triggerPayload: {} });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("INVALID_REQUEST");
    expect(Number((await studioDb.prepare("SELECT COUNT(*) AS c FROM px_runs").first<{ c: number }>())?.c ?? 0)).toBe(before);
  });

  test("a test run never runs a step after a dry step, runs an independent HTTP branch and lists it as sent for real", async () => {
    const res = await post("@chain/runs", { mode: "test", workspaceId: WORKSPACE, triggerPayload: MESSAGE });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; runStatus: string; notSent: string[]; notRun: string[]; sentForReal: string[]; skipped: string[] };
    expect(outbound.some((u) => u.includes("after-send"))).toBe(false);
    expect(outbound.filter((u) => u.includes("/ping"))).toHaveLength(1);
    expect(body.runStatus).toBe("succeeded");
    expect(body.notSent).toEqual(["send"]);
    expect(body.notRun).toEqual(["hook"]);
    expect(body.sentForReal).toEqual(["ping"]);
    expect(body.skipped).toContain("hook");
    const audit = await auditRows(body.runId);
    expect(audit[0]?.details).toMatchObject({ mode: "test", notSent: ["send"], notRun: ["hook"], sentForReal: ["ping"] });

    // Test Step on the HTTP step afterwards never takes Send message's dry output as its input.
    outbound.length = 0;
    const step = await post("@chain/nodes/hook/test-step", { workspaceId: WORKSPACE });
    expect(step.status).toBe(200);
    const stepBody = (await step.json()) as { inputPreview: string };
    expect(stepBody.inputPreview).not.toContain('"mode":"dry"');
  });

  test("a test run cannot be rerun from a step", async () => {
    const test = (await (await post("/runs", { mode: "test", workspaceId: WORKSPACE, triggerPayload: { balance: 20, ...MESSAGE } })).json()) as {
      runId: string;
    };
    const rerun = await post(`/runs/${encodeURIComponent(test.runId)}/rerun`, { fromNodeId: "send" });
    expect(rerun.status).toBe(409);
    expect(((await rerun.json()) as { error: { code: string } }).error.code).toBe("TEST_RUN_NOT_RERUNNABLE");
  });

  test('a real run cannot record trigger type "test"', async () => {
    const res = await post("/runs", { triggerType: "test", workspaceId: WORKSPACE, triggerPayload: {} });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("INVALID_REQUEST");
  });

  test("a dry value a client sends as an earlier step's output is never used as real data", async () => {
    const config = { channel: "{{ steps.prev.out.channel }}" };
    const settingsUsed = async (prev: Record<string, unknown>) => {
      const res = await post("/nodes/send/test-step", { workspaceId: WORKSPACE, input: { in: MESSAGE }, config, upstreamSteps: { prev } });
      expect(res.status).toBe(200);
      return (JSON.parse(((await res.json()) as { inputPreview: string }).inputPreview) as { data: Record<string, unknown> }).data;
    };
    // Control: a real earlier output fills the setting.
    expect(await settingsUsed({ channel: "email" })).toEqual({ channel: "email" });
    // The same value shaped as a dry output (not sent) is dropped, so the setting has nothing to read.
    expect(await settingsUsed({ sent: false, mode: "dry", nodeType: SEND, summary: "s", wouldDo: {}, note: "n", channel: "email" })).toEqual({});
    expect(outbound).toEqual([]);
  });

  test("a dry output cannot be pinned", async () => {
    const dry = { out: { sent: false, mode: "dry", nodeType: SEND, summary: "s", wouldDo: {}, note: "n" } };
    const res = await post("/nodes/send/pin", { output: dry }, TEST_ENV, "PUT");
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("DRY_OUTPUT_NOT_PINNABLE");
  });
});

describe("story 9.2: which steps a test leaves unsent", () => {
  test("Studio's default wiring has no real executor for any brick action, so a test sends none of them", () => {
    // If a real brick executor is ever wired into Studio, this fails: decide then whether a test of it may send.
    const actions = Object.values(catalog.bricks ?? {}).flatMap((b) =>
      (b.manifest.nodes ?? []).filter((n) => (n as { role?: string }).role !== "trigger").map((n) => n.type),
    );
    expect(actions).toContain(SEND);
    const dry = withDryBrickActions(buildRegistryFromCatalog(catalog), defaultStudioRuntimeExecutors);
    for (const type of actions) {
      expect(isNotConfiguredExecutor(defaultStudioRuntimeExecutors.get(type)), type).toBe(true);
      expect(isDryRunExecutor(dry.get(type)), type).toBe(true);
    }
  });
});
