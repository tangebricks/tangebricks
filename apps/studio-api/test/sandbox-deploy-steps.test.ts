// Story 8.10: the sandbox deploy reports its real steps on the project socket while it runs, and records their times.
//
// The story's I/O matrix:
//   first deploy, socket open  -> deploy_started, then per step step_started then step (finished, with times), then
//                                 deploy_finished with the total; order preserved
//   redeploy, no changes       -> the real short step list; skipped steps report status "skipped" with times
//   a step fails               -> step_started for it, then deploy_failed naming it with code + message; the HTTP
//                                 answer is unchanged; rows: the completed steps, and the failed one marked failed
//   read after                 -> GET /sandbox lastDeploy: steps in order with times, and the deploy's total; rows
//                                 without times read as null
//   no socket open             -> the deploy succeeds and the rows are written
//   MCP token without approval -> refused as before, no frames, no rows
//   another project's socket   -> receives nothing
//   BYOC deploy                -> unchanged frames (event "step" only) and rows (no times)
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import studioAuthOrgsSql from "../migrations/0001_studio_auth_orgs.sql?raw";
import studioSecretVaultSql from "../migrations/0002_studio_secret_vault.sql?raw";
import cp5DeployTokensSql from "../migrations/0003_cp5_deploy_tokens.sql?raw";
import approvalsSql from "../migrations/0006_approval_requests.sql?raw";
import { addSandboxDeployTimingColumnsOnce } from "../src/blueprint-do.ts";
import { StudioDeployRefusal, app as defaultApp, createStudioApiApp, ensureStudioD1Schema, resetStudioDeployTestState } from "../src/index.ts";
import { SandboxDeployReporter } from "../src/sandbox-deploy-steps.ts";
import type { StudioApiEnv } from "../src/index.ts";

const rawEnv = env as unknown as StudioApiEnv;
const studioDb = rawEnv.STUDIO_DB as D1Like;

const TEST_ENV: StudioApiEnv = {
  ...rawEnv,
  BETTER_AUTH_SECRET: "studio-test-better-auth-secret-0123456789abcdef",
  PX_VAULT_KEY: "studio-test-aes-gcm-256-vault-master-key-99887766",
  PX_TOKEN_KEK: "studio-cp5-test-master-kek-v1-256bit-key-material-0001",
  PX_TOKEN_KEK_VERSION: "1",
  GITHUB_CLIENT_ID: "studio-gh-test-client-id",
  GITHUB_CLIENT_SECRET: "studio-gh-test-client-secret",
};

/** A clock that moves 5 ms on every read: every recorded duration is a known, non-zero difference. */
let clockMs = Date.parse("2026-12-04T09:00:00.000Z");
const steppingClock = () => {
  clockMs += 5;
  return clockMs;
};
const clockedApp = createStudioApiApp({ clock: steppingClock });

type App = { fetch: (request: Request, env: StudioApiEnv) => Response | Promise<Response> };

async function call(
  path: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string>; app?: App } = {},
): Promise<{ status: number; text: string; body: Record<string, any> }> {
  const headers = new Headers(options.headers);
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let rawBody: string | undefined;
  if (options.body !== undefined) {
    headers.set("content-type", "application/json");
    rawBody = JSON.stringify(options.body);
  }
  const res = await (options.app ?? clockedApp).fetch(
    new Request(`https://example.test${path}`, { method: options.method ?? (rawBody !== undefined ? "POST" : "GET"), headers, body: rawBody }),
    TEST_ENV,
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

let counter = 0;
interface World {
  project: string;
  orgId: string;
  token: string;
}

async function world(label: string): Promise<World> {
  counter += 1;
  const tag = `${counter}-${crypto.randomUUID().slice(0, 6)}`;
  const signup = await call("/api/auth/signup", {
    body: { email: `steps-${label}-${tag}@example.com`, password: "OwnerPassword123!", displayName: "Steps" },
  });
  expect(signup.status).toBe(201);
  const token = signup.body.token as string;
  const org = await call("/api/orgs", { token, body: { name: "Steps Org", slug: `steps-${tag}` } });
  const orgId = org.body.id as string;
  const project = `sbx-steps-${label}-${tag}`;
  expect((await call(`/api/orgs/${orgId}/projects`, { token, body: { project } })).status).toBe(201);
  // A project that assembles: workspaces, sign-in, a data table (the approvals suite's seed).
  const seeded = await call(`/api/projects/${project}/ops`, {
    token,
    headers: { "x-org-id": orgId },
    body: {
      ops: [
        { opId: "s-ws", type: "enable_brick", brickId: "multi-workspace", config: {} },
        { opId: "s-auth", type: "enable_brick", brickId: "core-auth", config: { authProfile: "paid" } },
        { opId: "s-ent", type: "enable_brick", brickId: "dynamic-entities", config: {} },
        { opId: "s-id", type: "set_identity", identity: "stub" },
        {
          opId: "s-orders",
          type: "add_entity",
          entity: { name: "orders", workspaceScoped: true, fields: [{ name: "title", type: "text", required: true }] },
        },
      ],
    },
  });
  expect(seeded.status, seeded.text).toBe(200);
  for (const secName of ["BETTER_AUTH_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
    const secret = await call(`/api/projects/${project}/secrets`, {
      token,
      headers: { "x-org-id": orgId },
      body: {
        ref: `sec_${project.replace(/-/g, "_")}_${secName.toLowerCase()}`,
        kind: "brick_secret",
        label: secName,
        appOrBrick: "core-auth",
        value: `test_only_${secName.toLowerCase()}_value_12345`,
        bindTarget: { targetKind: "brick", targetId: "core-auth", secretName: secName },
      },
    });
    expect(secret.status, secret.text).toBe(200);
  }
  return { project, orgId, token };
}

interface Socket {
  frames: Array<Record<string, any>>;
  deployFrames: () => Array<Record<string, any>>;
  close: () => void;
}

async function openSocket(w: World): Promise<Socket> {
  const res = await defaultApp.fetch(
    new Request(`https://example.test/api/projects/${w.project}/ws`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${w.token}`, "x-org-id": w.orgId },
    }),
    TEST_ENV,
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  const frames: Array<Record<string, any>> = [];
  ws.addEventListener("message", (event: MessageEvent) => {
    const raw = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
    frames.push(JSON.parse(raw) as Record<string, any>);
  });
  ws.accept();
  return {
    frames,
    deployFrames: () => frames.filter((f) => f.type === "deploy"),
    close: () => {
      try {
        ws.close(1000, "done");
      } catch {
        // already closed
      }
    },
  };
}

/** Frames are sent while the request runs; give the socket a moment to deliver the last ones. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

async function stepRows(deployId: string) {
  const rows = await studioDb
    .prepare(
      "SELECT step_order, step_name, status, action, summary, started_at, finished_at, duration_ms FROM deployment_steps WHERE deploy_id = ? ORDER BY step_order",
    )
    .bind(deployId)
    .all<{
      step_order: number;
      step_name: string;
      status: string;
      action: string;
      summary: string;
      started_at: string | null;
      finished_at: string | null;
      duration_ms: number | null;
    }>();
  return rows.results ?? [];
}

const ms = (iso: string) => Date.parse(iso);

beforeEach(async () => {
  resetStudioDeployTestState();
  await applyMigration(studioDb, studioAuthOrgsSql);
  await applyMigration(studioDb, studioSecretVaultSql);
  await applyMigration(studioDb, cp5DeployTokensSql);
  await applyMigration(studioDb, approvalsSql);
  await ensureStudioD1Schema(studioDb);
});

afterEach(() => {
  resetStudioDeployTestState();
});

describe("Story 8.10: the sandbox deploy reports its real steps with times", () => {
  it("first deploy: deploy_started, each step's start then finish in order with times, deploy_finished with the total; rows and the read agree", async () => {
    const w = await world("first");
    const socket = await openSocket(w);

    const deployed = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: { "x-org-id": w.orgId }, body: {} });
    expect(deployed.status, deployed.text).toBe(200);
    await settle();
    socket.close();
    const deployId = deployed.body.deployId as string;

    const frames = socket.deployFrames();
    expect(frames.every((f) => f.project === w.project && f.deployId === deployId && f.envName === "preview")).toBe(true);
    const events = frames.map((f) => f.event);
    expect(events[0]).toBe("deploy_started");
    expect(events.at(-1)).toBe("deploy_finished");
    const stepFrames = frames.slice(1, -1);
    expect(stepFrames.length % 2).toBe(0);
    const names: string[] = [];
    for (let i = 0; i < stepFrames.length; i += 2) {
      const started = stepFrames[i]!;
      const finished = stepFrames[i + 1]!;
      expect(started.event).toBe("step_started");
      expect(finished.event).toBe("step");
      expect(started.stepOrder).toBe(i / 2 + 1);
      expect(finished.stepOrder).toBe(started.stepOrder);
      expect(finished.stepName).toBe(started.stepName);
      expect(finished.startedAt).toBe(started.startedAt);
      expect(finished.durationMs).toBe(ms(finished.finishedAt) - ms(finished.startedAt));
      expect(finished.durationMs).toBeGreaterThan(0);
      // The finished frame keeps the BYOC step frame's shape, plus the times.
      expect(finished.step).toMatchObject({
        stepOrder: finished.stepOrder,
        stepName: finished.stepName,
        status: expect.stringMatching(/^(succeeded|skipped)$/),
        summary: expect.any(String),
        timestamp: finished.finishedAt,
        startedAt: finished.startedAt,
        finishedAt: finished.finishedAt,
        durationMs: finished.durationMs,
      });
      if (i > 0) expect(ms(started.startedAt)).toBeGreaterThanOrEqual(ms(stepFrames[i - 1]!.finishedAt));
      names.push(started.stepName as string);
    }
    // Real work only: the build, the sandbox database, its migrations, the Worker upload and the app's data tables.
    expect(names[0]).toBe("build");
    expect(names[1]).toBe("d1_database");
    expect(names).toContain("d1_migrations");
    expect(names).toContain("worker_bundle");
    expect(names.at(-1)).toBe("data_schema");
    expect(stepFrames[1]!.step.status).toBe("succeeded");

    const started = frames[0]!;
    const finished = frames.at(-1)!;
    expect(started.startedAt).toBe(stepFrames[0]!.startedAt);
    expect(finished.durationMs).toBe(ms(finished.finishedAt) - ms(finished.startedAt));
    expect(finished.startedAt).toBe(started.startedAt);
    expect(ms(finished.finishedAt)).toBeGreaterThanOrEqual(ms(stepFrames.at(-1)!.finishedAt));
    expect(finished.stepCount).toBe(names.length);
    expect(finished.url).toBe(deployed.body.url);

    // The response is unchanged in shape; its steps (the provisioner's) now carry times too.
    expect(deployed.body.ok).toBe(true);
    expect(Array.isArray(deployed.body.steps)).toBe(true);
    expect(deployed.body.steps[0]).toMatchObject({ stepOrder: 1, stepName: "d1_database", timestamp: expect.any(String), durationMs: expect.any(Number) });
    // Review fix 7: each response step names its number in the frames and lastDeploy.
    for (const step of deployed.body.steps as Array<{ stepOrder: number; stepName: string; reportedStepOrder: number }>) {
      expect(step.reportedStepOrder).toBe(step.stepOrder + 1);
      expect(stepFrames.find((f) => f.event === "step" && f.stepOrder === step.reportedStepOrder)?.stepName).toBe(step.stepName);
    }

    // Rows: every step with its times, in order.
    const rows = await stepRows(deployId);
    expect(rows.map((r) => r.step_name)).toEqual(names);
    for (const r of rows) {
      expect(r.status).toMatch(/^(succeeded|skipped)$/);
      expect(Number(r.duration_ms)).toBe(ms(r.finished_at!) - ms(r.started_at!));
    }

    // Read after: the same steps and times, and the deploy's total.
    const read = await call(`/api/projects/${w.project}/sandbox`, { token: w.token, headers: { "x-org-id": w.orgId } });
    expect(read.status).toBe(200);
    expect(read.body.sandbox).toMatchObject({ projectId: w.project });
    const last = read.body.lastDeploy;
    expect(last).toMatchObject({
      deployId,
      status: "succeeded",
      startedAt: finished.startedAt,
      finishedAt: finished.finishedAt,
      durationMs: finished.durationMs,
    });
    expect(last.steps.map((s: { stepName: string }) => s.stepName)).toEqual(names);
    for (let i = 0; i < last.steps.length; i += 1) {
      const fin = stepFrames[i * 2 + 1]!;
      expect(last.steps[i]).toMatchObject({
        stepOrder: i + 1,
        startedAt: fin.startedAt,
        finishedAt: fin.finishedAt,
        durationMs: fin.durationMs,
        status: fin.step.status,
      });
    }
  });

  it("redeploy with no changes: the real short list, skipped steps with times", async () => {
    const w = await world("again");
    expect((await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: { "x-org-id": w.orgId }, body: {} })).status).toBe(200);
    const socket = await openSocket(w);

    const again = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: { "x-org-id": w.orgId }, body: {} });
    expect(again.status, again.text).toBe(200);
    await settle();
    socket.close();

    const finishedSteps = socket.deployFrames().filter((f) => f.event === "step");
    const byName = Object.fromEntries(finishedSteps.map((f) => [f.stepName as string, f]));
    expect(byName.build?.step).toMatchObject({ status: "skipped", action: "unchanged" });
    expect(byName.d1_database?.step).toMatchObject({ status: "skipped", action: "noop" });
    expect(Object.keys(byName)).not.toContain("worker_bundle");
    for (const f of finishedSteps) {
      expect(typeof f.startedAt).toBe("string");
      expect(f.durationMs).toBe(ms(f.finishedAt) - ms(f.startedAt));
    }
    expect(socket.deployFrames().at(-1)?.event).toBe("deploy_finished");
    const last = (await call(`/api/projects/${w.project}/sandbox`, { token: w.token, headers: { "x-org-id": w.orgId } })).body.lastDeploy;
    expect(last.deployId).toBe(again.body.deployId);
    expect(last.steps.filter((s: { status: string }) => s.status === "skipped").length).toBeGreaterThanOrEqual(2);
  });

  it("a failing step: step_started for it, then deploy_failed naming it; the HTTP answer is unchanged; the rows show it failed", async () => {
    const w = await world("fail");
    resetStudioDeployTestState({
      createSandboxD1: () => {
        throw new Error("the sandbox database could not be created");
      },
    });
    const socket = await openSocket(w);

    const failed = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: { "x-org-id": w.orgId }, body: {} });
    // Exactly what the handler answered before this story: app.onError's generic 500.
    expect(failed.status).toBe(500);
    expect(failed.text).toBe("Internal Server Error");
    await settle();
    socket.close();

    const frames = socket.deployFrames();
    expect(frames.map((f) => `${f.event}:${f.stepName ?? ""}`)).toEqual([
      "deploy_started:",
      "step_started:build",
      "step:build",
      "step_started:d1_database",
      "deploy_failed:d1_database",
    ]);
    const failure = frames.at(-1)!;
    expect(failure).toMatchObject({
      stepOrder: 2,
      failedStep: { stepOrder: 2, stepName: "d1_database" },
      error: { code: "DEPLOY_FAILED", message: "Internal Server Error" },
    });
    // Nothing internal reaches the socket.
    expect(JSON.stringify(frames)).not.toContain("could not be created");

    const rows = await stepRows(failure.deployId as string);
    expect(rows.map((r) => [r.step_name, r.status])).toEqual([
      ["build", "succeeded"],
      ["d1_database", "failed"],
    ]);
    expect(rows[0]!.finished_at).not.toBeNull();
    expect(rows[1]!.started_at).not.toBeNull();
    expect(rows[1]!.finished_at).toBeNull();
    expect(rows[1]!.duration_ms).toBeNull();

    const last = (await call(`/api/projects/${w.project}/sandbox`, { token: w.token, headers: { "x-org-id": w.orgId } })).body.lastDeploy;
    expect(last).toMatchObject({
      deployId: failure.deployId,
      status: "failed",
      finishedAt: null,
      failedAt: failure.failedAt,
      durationMs: failure.durationMs,
      errorCode: "DEPLOY_FAILED",
    });
  });

  it("a refusal carries the code and message the request answers with", async () => {
    const w = await world("coded");
    resetStudioDeployTestState({
      createSandboxD1: () => {
        throw new StudioDeployRefusal("SANDBOX_STORAGE_CAP_EXCEEDED", "The sandbox hit its storage cap.", 507);
      },
    });
    const socket = await openSocket(w);
    const failed = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: { "x-org-id": w.orgId }, body: {} });
    expect(failed.status).toBe(507);
    expect(failed.body.error).toEqual({ code: "SANDBOX_STORAGE_CAP_EXCEEDED", message: "The sandbox hit its storage cap." });
    await settle();
    socket.close();
    expect(socket.deployFrames().at(-1)).toMatchObject({
      event: "deploy_failed",
      stepName: "d1_database",
      error: failed.body.error,
    });
  });

  it("rows written before the times existed read as null, not errors", async () => {
    const w = await world("old");
    const deployId = `sbxdep_old_${crypto.randomUUID().slice(0, 8)}`;
    for (const [order, name] of [
      [1, "d1_database"],
      [2, "worker_bundle"],
    ] as const) {
      await studioDb
        .prepare(
          `INSERT INTO deployment_steps (step_id, deploy_id, project_id, env_name, step_order, step_name, resource_kind, resource_name, action, status, summary, created_at)
           VALUES (?, ?, ?, 'preview', ?, ?, 'd1_database', 'db', 'create', 'succeeded', 'old row', ?)`,
        )
        .bind(`dstep_old_${order}_${deployId}`, deployId, w.project, order, name, new Date().toISOString())
        .run();
    }
    const read = await call(`/api/projects/${w.project}/sandbox`, { token: w.token, headers: { "x-org-id": w.orgId } });
    expect(read.status).toBe(200);
    expect(read.body.lastDeploy).toMatchObject({ deployId, startedAt: null, finishedAt: null, durationMs: null });
    expect(read.body.lastDeploy.steps).toEqual([
      expect.objectContaining({ stepOrder: 1, stepName: "d1_database", startedAt: null, finishedAt: null, durationMs: null }),
      expect.objectContaining({ stepOrder: 2, stepName: "worker_bundle", startedAt: null, finishedAt: null, durationMs: null }),
    ]);
    // A project with no sandbox deploy has none.
    const fresh = await world("none");
    expect((await call(`/api/projects/${fresh.project}/sandbox`, { token: fresh.token, headers: { "x-org-id": fresh.orgId } })).body.lastDeploy).toBeNull();
  });

  it("with no socket open the deploy succeeds and the rows are written", async () => {
    const w = await world("quiet");
    const deployed = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: { "x-org-id": w.orgId }, body: {} });
    expect(deployed.status, deployed.text).toBe(200);
    const rows = await stepRows(deployed.body.deployId as string);
    expect(rows.length).toBeGreaterThanOrEqual(4);
    expect(rows.every((r) => r.finished_at !== null)).toBe(true);
  });

  it("another project's socket receives no frames, and an MCP deploy without approval is refused with no frames and no rows", async () => {
    const a = await world("proj-a");
    const b = await world("proj-b");
    const socketA = await openSocket(a);
    const socketB = await openSocket(b);

    const issued = await call(`/api/orgs/${a.orgId}/mcp-tokens`, {
      token: a.token,
      body: { clientName: "claude-code", projectId: a.project, scopes: ["read", "edit", "deploy"] },
    });
    expect(issued.status).toBe(201);
    const refused = await call(`/api/projects/${a.project}/sandbox/deploy`, { token: issued.body.token as string, body: {} });
    expect(refused.status, refused.text).toBe(403);
    expect(refused.body.error.code).toBe("APPROVAL_REQUIRED");
    await settle();
    expect(socketA.deployFrames()).toEqual([]);
    const anyRows = await studioDb.prepare("SELECT COUNT(*) AS n FROM deployment_steps WHERE project_id = ?").bind(a.project).first<{ n: number }>();
    expect(Number(anyRows?.n)).toBe(0);

    const deployed = await call(`/api/projects/${a.project}/sandbox/deploy`, { token: a.token, headers: { "x-org-id": a.orgId }, body: {} });
    expect(deployed.status, deployed.text).toBe(200);
    await settle();
    socketA.close();
    socketB.close();
    expect(socketA.deployFrames().length).toBeGreaterThan(2);
    expect(socketB.deployFrames()).toEqual([]);
  });

  it("a BYOC deploy is unchanged: only `step` frames, rows without the new times", async () => {
    const w = await world("byoc");
    const connected = await call(`/api/orgs/${w.orgId}/cloudflare-tokens/verify-and-save`, {
      token: w.token,
      body: { token: "cf_scoped_valid_token_story810_least_privilege", projectId: w.project },
    });
    expect(connected.status, connected.text).toBe(201);
    const socket = await openSocket(w);
    const deployed = await call(`/api/projects/${w.project}/environments/preview/deploy`, { token: w.token, headers: { "x-org-id": w.orgId }, body: {} });
    expect(deployed.status, deployed.text).toBe(200);
    await settle();
    socket.close();
    const events = new Set(socket.deployFrames().map((f) => f.event));
    expect(events.has("step")).toBe(true);
    for (const added of ["deploy_started", "step_started", "deploy_finished", "deploy_failed"]) expect(events.has(added)).toBe(false);
    const rows = await stepRows(deployed.body.deployId as string);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.started_at === null && r.finished_at === null && r.duration_ms === null)).toBe(true);
    // Its history read keeps its shape.
    const history = await call(`/api/projects/${w.project}/environments/preview/deployments`, { token: w.token, headers: { "x-org-id": w.orgId } });
    expect(history.status).toBe(200);
    expect(history.body.deployments[0].steps[0]).not.toHaveProperty("startedAt");
  });

  // --- Review fixes ---

  it("fix 1 + 3: row writes are best effort and reporting is queued in order, drained before the deploy ends", async () => {
    const sent: Array<Record<string, any>> = [];
    let writes = 0;
    const failingDb = {
      prepare: () => ({
        bind: () => ({
          run: async () => {
            writes += 1;
            throw new Error("D1 is unavailable");
          },
        }),
      }),
    } as unknown as D1Like;
    const reporter = new SandboxDeployReporter({
      db: failingDb,
      project: "p-best-effort",
      deployId: "sbxdep_best_effort",
      context: { sandboxId: "sbx-1", revision: 1, buildHash: "b", codeHash: "c", graphHash: "g" },
      // A slow socket: each frame takes a while, yet the order holds and nothing waits for it inline.
      broadcast: async (body) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        sent.push(body);
      },
    });
    reporter.deployStarted(1_000);
    const step = reporter.begin("data_schema", "data_schema", "db");
    expect(sent).toEqual([]);
    step.start(1_010);
    reporter.finish(step.stepOrder, { action: "update", status: "succeeded", summary: "done" }, 1_030);
    const timing = await reporter.deployFinished({ action: "create", url: "https://x", finishedMs: 1_050 });
    expect(timing).toEqual({ startedAt: new Date(1_000).toISOString(), finishedAt: new Date(1_050).toISOString(), durationMs: 50 });
    expect(sent.map((f) => f.event)).toEqual(["deploy_started", "step_started", "step", "deploy_finished"]);
    expect(sent[2]).toMatchObject({ startedAt: new Date(1_010).toISOString(), durationMs: 20 });
    expect(writes).toBe(4);
  });

  it("fix 1: a deploy whose step rows cannot be written still succeeds and sends every frame", async () => {
    const w = await world("rows-fail");
    await studioDb
      .prepare(
        `CREATE TRIGGER IF NOT EXISTS trg_test_810_no_steps BEFORE INSERT ON deployment_steps WHEN NEW.project_id = '${w.project}' BEGIN SELECT RAISE(ABORT, 'test: step rows refused'); END`,
      )
      .run();
    try {
      const socket = await openSocket(w);
      const deployed = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: { "x-org-id": w.orgId }, body: {} });
      expect(deployed.status, deployed.text).toBe(200);
      socket.close();
      const events = socket.deployFrames().map((f) => f.event);
      expect(events[0]).toBe("deploy_started");
      expect(events.at(-1)).toBe("deploy_finished");
      expect(events.filter((e) => e === "step").length).toBeGreaterThan(3);
    } finally {
      await studioDb.prepare("DROP TRIGGER IF EXISTS trg_test_810_no_steps").run();
    }
  });

  it("fix 4: a failure after the last step (the sandbox row) ends the deploy as failed, never running", async () => {
    const w = await world("upsert-fail");
    await studioDb
      .prepare(
        `CREATE TRIGGER IF NOT EXISTS trg_test_810_no_sandbox BEFORE INSERT ON studio_sandboxes WHEN NEW.project_id = '${w.project}' BEGIN SELECT RAISE(ABORT, 'test: sandbox row refused'); END`,
      )
      .run();
    try {
      const socket = await openSocket(w);
      const failed = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: { "x-org-id": w.orgId }, body: {} });
      expect(failed.status).toBe(500);
      socket.close();
      const frames = socket.deployFrames();
      expect(frames.at(-1)).toMatchObject({ event: "deploy_failed", stepName: null, failedStep: null, error: { code: "DEPLOY_FAILED" } });
      expect(frames.some((f) => f.event === "deploy_finished")).toBe(false);
      // Every step finished, yet the deploy reads as failed.
      const last = (await call(`/api/projects/${w.project}/sandbox`, { token: w.token, headers: { "x-org-id": w.orgId } })).body.lastDeploy;
      expect(last.status).toBe("failed");
      expect(last.steps.every((s: { finishedAt: string | null }) => s.finishedAt !== null)).toBe(true);
    } finally {
      await studioDb.prepare("DROP TRIGGER IF EXISTS trg_test_810_no_sandbox").run();
    }
  });

  // Once the sandbox was deployed, a log write that fails no longer fails the deploy: the last frame says what the answer says.
  it.each([
    { lost: "audit row", table: "studio_audit_log", when: "NEW.action = 'sandbox.deploy' AND ", status: 200, frame: "deploy_finished", other: "deploy_failed" },
    { lost: "sandbox row", table: "studio_sandboxes", when: "", status: 500, frame: "deploy_failed", other: "deploy_finished" },
  ])("fix 5: without its $lost, the deploy answers $status and sends $frame", async ({ table, when, status, frame, other }) => {
    const w = await world(status === 200 ? "audit-fail" : "row-fail");
    await studioDb
      .prepare(
        `CREATE TRIGGER IF NOT EXISTS trg_test_810_no_audit BEFORE INSERT ON ${table} WHEN ${when}NEW.project_id = '${w.project}' BEGIN SELECT RAISE(ABORT, 'test: audit refused'); END`,
      )
      .run();
    try {
      const socket = await openSocket(w);
      const answer = await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: { "x-org-id": w.orgId }, body: {} });
      expect([answer.status, answer.body.notRecorded]).toEqual([status, status === 200 ? true : undefined]);
      socket.close();
      const events = socket.deployFrames().map((f) => f.event);
      expect(events.at(-1)).toBe(frame);
      expect(events).not.toContain(other);
      const last = (await call(`/api/projects/${w.project}/sandbox`, { token: w.token, headers: { "x-org-id": w.orgId } })).body.lastDeploy;
      expect(last).toMatchObject(status === 200 ? { status: "succeeded" } : { status: "failed", finishedAt: null, errorCode: "DEPLOY_FAILED" });
    } finally {
      await studioDb.prepare("DROP TRIGGER IF EXISTS trg_test_810_no_audit").run();
    }
  });

  it("fix 2: a timing column error other than duplicate-column leaves the database unmarked, so the next request retries", async () => {
    const issued: string[] = [];
    let failing = true;
    const db = {
      prepare: (sql: string) => ({
        run: async () => {
          issued.push(sql);
          if (failing) throw new Error("D1_ERROR: database is locked");
          throw new Error("D1_ERROR: duplicate column name: started_at: SQLITE_ERROR");
        },
      }),
    } as unknown as D1Like;
    await addSandboxDeployTimingColumnsOnce(db);
    expect(issued).toHaveLength(3);
    failing = false;
    await addSandboxDeployTimingColumnsOnce(db);
    expect(issued).toHaveLength(6);
    // Every column is there now (duplicate-column): marked, no more ALTERs.
    await addSandboxDeployTimingColumnsOnce(db);
    expect(issued).toHaveLength(6);
  });

  it("fix 2: GET /sandbox does not fail when the timing columns are missing", async () => {
    const w = await world("no-columns");
    expect((await call(`/api/projects/${w.project}/sandbox/deploy`, { token: w.token, headers: { "x-org-id": w.orgId }, body: {} })).status).toBe(200);
    await studioDb.prepare("ALTER TABLE deployment_steps DROP COLUMN duration_ms").run();
    try {
      const read = await call(`/api/projects/${w.project}/sandbox`, { token: w.token, headers: { "x-org-id": w.orgId } });
      expect(read.status, read.text).toBe(200);
      expect(read.body.sandbox).toMatchObject({ projectId: w.project });
      expect(read.body.lastDeploy).toBeNull();
    } finally {
      await studioDb.prepare("ALTER TABLE deployment_steps ADD COLUMN duration_ms INTEGER").run();
    }
  });

  it("fix 6: the read's index exists and the latest-deploy query uses it", async () => {
    const index = await studioDb
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'deployment_steps_project_env_idx'")
      .first<{ sql: string }>();
    expect(index?.sql).toContain("(project_id, env_name, created_at)");
    const plan = await studioDb
      .prepare(
        String.raw`EXPLAIN QUERY PLAN SELECT deploy_id FROM deployment_steps WHERE project_id = ? AND env_name = ? AND deploy_id LIKE 'sbxdep\_%' ESCAPE '\' ORDER BY created_at DESC, deploy_id DESC LIMIT 1`,
      )
      .bind("p", "preview")
      .all<{ detail: string }>();
    expect((plan.results ?? []).map((r) => r.detail).join(" ")).toContain("deployment_steps_project_env_idx");
  });
});
