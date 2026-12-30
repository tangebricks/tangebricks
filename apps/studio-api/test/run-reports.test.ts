import { describe, expect, test } from "vitest";
import { TELEMETRY_SIGNATURE_HEADER, signTelemetryWebhook } from "@tangebricks/telemetry";
import { env } from "cloudflare:workers";
import { app, ensureStudioD1Schema } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { getBlueprintStub } from "../src/blueprint-stub.ts";
import { claimProject } from "../src/project-claim.ts";
import { projectSecrets, secretsToCallApp } from "../src/project-signing.ts";
import { ensureTestProjectToken } from "./project-token.ts";
import { activateTestSandbox } from "./sandbox-data-store.ts";
import { before } from "./before-statement.ts";
import { postOpsWithReview, signInTestHuman } from "./human-session.ts";
import { secretsOfProject } from "./project-secrets.ts";

// Story 14.37: whose project a run report is stored under. The deployed app's side is in scripts/test/studio-run-reports.node.test.ts.

const studioEnv = env as unknown as StudioApiEnv;
const db = studioEnv.STUDIO_DB;
const newName = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}`;

const event = (runId: string, n = 1) => ({
  eventId: `${runId}:n${n}:succeeded:1`,
  runId,
  workflowId: "wf",
  revision: 1,
  workspaceId: `ws_${runId}`,
  nodeId: `n${n}`,
  status: "succeeded",
  durationMs: 1,
  retries: 0,
  createdAt: new Date().toISOString(),
});
const run = (runId: string) => ({
  runId,
  workflowId: "wf",
  revision: 1,
  triggerType: "manual",
  workspaceId: `ws_${runId}`,
  status: "succeeded",
  durationMs: 1,
  retries: 0,
  startedAt: new Date().toISOString(),
});
const log = (runId: string) => ({ logId: `log_${runId}`, ts: new Date().toISOString(), level: "info", message: "said", workspaceId: `ws_${runId}` });

async function report(project: string, body: Record<string, unknown>, secret: string, on: StudioApiEnv = studioEnv) {
  const text = JSON.stringify({ project, ...body });
  const headers = { "content-type": "application/json", [TELEMETRY_SIGNATURE_HEADER]: await signTelemetryWebhook(text, secret) };
  return app.request(`/api/projects/${project}/telemetry/webhook`, { method: "POST", headers, body: text }, on);
}
async function rowsOf(project: string): Promise<number> {
  let n = 0;
  for (const table of ["px_runs", "px_step_events", "px_logs"])
    n += Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`).bind(project).first<{ n: number }>())!.n);
  return n;
}

describe("run reports and a project that changes hands", () => {
  for (const next of ["another organization", "the same organization", "nobody"] as const) {
    test(`a report that is being written while the name goes to ${next} leaves no rows`, async () => {
      const name = newName("mid");
      const first = await signInTestHuman(studioEnv, "first", "owner", name);
      const { webhook } = await secretsOfProject(studioEnv, name);
      const runId = newName("run");
      const taken = before(/INTO px_step_events/i, async () => {
        await db.prepare("DELETE FROM projects WHERE project_id = ?").bind(name).run();
        await db.prepare("DELETE FROM px_runs WHERE project_id = ?").bind(name).run();
        if (next !== "nobody") expect(await claimProject(db, name, next === "the same organization" ? first.orgId : "org_next")).toBeNull();
      });
      const res = await report(name, { run: run(runId), events: [event(runId, 1), event(runId, 2)], logs: [log(runId)] }, webhook, taken);
      expect(res.status, await res.clone().text()).toBe(404);
      expect(await rowsOf(name)).toBe(0);
    });
  }

  /** The project deleted, its reports emptied, and the name given to another organization's new project. */
  const handOver = async (name: string) => {
    await db.prepare("DELETE FROM projects WHERE project_id = ?").bind(name).run();
    for (const table of ["px_runs", "px_step_events", "px_logs"]) await db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).bind(name).run();
    await db
      .prepare("INSERT INTO projects (project_id, org_id, current_revision, semantic_hash, updated_at) VALUES (?, 'org_next', 0, 'h', 'now')")
      .bind(name)
      .run();
  };

  test("a run, a rerun, a tested step and logs that end after the name went to another organization leave no rows", async () => {
    const name = newName("inside");
    const { headers, orgId } = await ensureTestProjectToken(studioEnv, name);
    await activateTestSandbox(db, { project: name, orgId });
    const mine = await db.prepare("SELECT unique_id FROM projects WHERE project_id = ?").bind(name).first<{ unique_id: string | null }>();
    const post = (path: string, body: unknown, on: StudioApiEnv = studioEnv) =>
      app.request(
        `/api/projects/${name}${path}`,
        { method: "POST", headers: { ...headers, "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify(body) },
        on,
      );
    const node = { id: "n_start", type: "core.webhook", position: { x: 0, y: 0 }, data: { method: "post" } };
    const added = await postOpsWithReview(studioEnv, name, headers, {
      ops: [{ opId: "op_wf", type: "add_workflow", workflow: { id: "wf", name: "Wf", nodes: [node], edges: [] } }],
    });
    expect(added.status, await added.clone().text()).toBe(200);
    const ran = await post("/workflows/wf/runs", { payload: {} });
    expect(ran.status, await ran.clone().text()).toBe(200);
    const { runId } = (await ran.json()) as { runId: string };
    expect(await rowsOf(name)).toBeGreaterThan(0);

    for (const [path, body, table] of [
      [`/runs/${runId}/rerun`, { fromNodeId: "n_start" }, /INTO px_step_events/i],
      ["/workflows/wf/runs", { payload: {} }, /INTO px_step_events/i],
      ["/workflows/wf/nodes/n_start/test-step", { input: {} }, /INTO px_step_events/i],
      ["/environments/preview/logs", { entries: [{ message: "said", workspaceId: "ws_a" }] }, /INTO px_logs/i],
    ] as const) {
      let went = false;
      const res = await post(
        path,
        body,
        before(table, async () => handOver(name).then(() => void (went = true))),
      );
      expect(went, path).toBe(true);
      expect(res.status, `${path}: ${await res.clone().text()}`).toBe(404);
      expect(await rowsOf(name), path).toBe(0);
      await db
        .prepare("UPDATE projects SET org_id = ?, unique_id = ? WHERE project_id = ?")
        .bind(orgId, mine?.unique_id ?? null, name)
        .run();
    }
  });

  test("a report or a batch of logs that fails half-way after the name went to another organization leaves no rows", async () => {
    const name = newName("half");
    await ensureTestProjectToken(studioEnv, name);
    const { webhook } = await secretsOfProject(studioEnv, name);
    const runId = newName("run");
    // The new project has a line under the id of the report's last one, so the report's last write is refused.
    const taken = before(/INTO px_step_events/i, async () => {
      await handOver(name);
      await db
        .prepare(
          "INSERT INTO px_logs (log_id, ts, level, message, workspace_id, fields_json, project_id) VALUES (?, 'now', 'info', 'theirs', 'ws_next', '{}', ?)",
        )
        .bind(`log_${runId}`, name)
        .run();
    });
    const res = await report(name, { run: run(runId), events: [event(runId)], logs: [log(runId)] }, webhook, taken);
    expect(res.status, await res.clone().text()).toBe(404);
    expect(await rowsOf(name), "only the new project's own line").toBe(1);

    const other = newName("half");
    const second = await ensureTestProjectToken(studioEnv, other);
    const line = (workspaceId: string) => ({ logId: `log_${other}`, message: "said", workspaceId });
    const logs = await app.request(
      `/api/projects/${other}/environments/preview/logs`,
      {
        method: "POST",
        headers: { ...second.headers, "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify({ entries: [line("ws_a"), line("ws_b")] }),
      },
      before(/INTO px_logs/i, () => handOver(other)),
    );
    expect(logs.status, await logs.clone().text()).toBe(404);
    expect(await rowsOf(other)).toBe(0);
  });

  test("a log line that is stored in another form than it was sent leaves no row either", async () => {
    for (const other of [
      { logId: ` ${newName("log")} ` },
      { workspaceId: " ws_x " },
      { workspaceId: undefined, fields: { workspaceId: "ws_x" } },
      { logId: "  " },
    ]) {
      const name = newName("form");
      await ensureTestProjectToken(studioEnv, name);
      const { webhook } = await secretsOfProject(studioEnv, name);
      const line = (id: string) => ({ ...log(id), ...other });
      const honest = await report(name, { events: [], logs: [line(name)] }, webhook);
      expect(honest.status, await honest.clone().text()).toBe(200);
      expect(await rowsOf(name)).toBe(1);
      const res = await report(
        name,
        { events: [], logs: [line("late")] },
        webhook,
        before(/INTO px_logs/i, () => handOver(name)),
      );
      expect(res.status, await res.clone().text()).toBe(404);
      expect(await rowsOf(name), JSON.stringify(other)).toBe(0);
    }
  });

  test("a pull that ends, or fails half-way, after the name went to another organization leaves no rows", async () => {
    for (const bad of [false, true]) {
      const name = newName("pull");
      const { headers, orgId } = await ensureTestProjectToken(studioEnv, name);
      await db
        .prepare(
          `INSERT INTO deployments (deploy_id, project_id, org_id, env_name, revision, build_hash, code_hash, graph_hash, action, worker_url, version_id, database_id, actor_id, state_json, created_at)
         VALUES (?, ?, ?, 'preview', 1, 'b', 'c', 'g', 'deploy', 'https://app.example.test', 'v', 'd', 'u', '{}', 'now')`,
        )
        .bind(newName("dep"), name, orgId)
        .run();
      const runId = newName("run");
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async () => {
        await handOver(name);
        return Response.json({ runs: [run(runId)], events: [event(runId), ...(bad ? [{ ...event(runId, 2), status: "unheard-of" }] : [])] });
      }) as typeof fetch;
      try {
        const body = JSON.stringify({ workspaceId: `ws_${runId}` });
        const res = await app.request(
          `/api/projects/${name}/telemetry/reconcile`,
          { method: "POST", headers: { ...headers, "content-type": "application/json" }, body },
          studioEnv,
        );
        expect(res.status, await res.clone().text()).toBe(404);
        expect(await rowsOf(name)).toBe(0);
      } finally {
        globalThis.fetch = realFetch;
      }
    }
  });

  test("log lines are shown live only for the organization that has the project", async () => {
    const name = newName("live");
    await ensureTestProjectToken(studioEnv, name);
    const send = (orgId: string) =>
      getBlueprintStub(studioEnv, name).fetch(`http://blueprint-do/log-broadcast?project=${name}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ envName: "preview", orgId, entries: [{ message: "said" }] }),
      });
    const { org_id } = (await db.prepare("SELECT org_id FROM projects WHERE project_id = ?").bind(name).first<{ org_id: string }>())!;
    expect((await send(org_id)).status).toBe(200);
    expect((await send("org_other")).ok).toBe(false);
  });

  test("the secrets of a project are given for its own organization only", async () => {
    await ensureStudioD1Schema(db);
    const name = newName("mine");
    expect(await claimProject(db, name, "org_first")).toBeNull();
    const mine = (await projectSecrets(studioEnv, name, "org_first"))!;
    await expect(projectSecrets(studioEnv, name, "org_other")).rejects.toMatchObject({ status: 404 });
    await expect(secretsToCallApp(studioEnv, name, "org_other", "preview")).rejects.toMatchObject({ status: 404 });
    await expect(projectSecrets(studioEnv, newName("none"), "org_first")).rejects.toMatchObject({ status: 404 });
    // The same again for the same project; others after it is removed and made again.
    expect((await projectSecrets(studioEnv, name, "org_first"))!.bindings).toEqual(mine.bindings);
    await db.prepare("DELETE FROM projects WHERE project_id = ?").bind(name).run();
    expect(await claimProject(db, name, "org_first")).toBeNull();
    const again = (await projectSecrets(studioEnv, name, "org_first"))!;
    for (const field of ["controlPlane", "webhook"] as const) expect(again[field]).not.toBe(mine[field]);
    expect(await again.accessKey("preview")).not.toBe(await mine.accessKey("preview"));
    expect(await again.accessKey("preview")).not.toBe(await again.accessKey("production"));
  });

  test("two first uses of a project made before the upgrade give it one id", async () => {
    await ensureStudioD1Schema(db);
    const name = newName("older");
    await db
      .prepare("INSERT INTO projects (project_id, org_id, current_revision, semantic_hash, updated_at) VALUES (?, 'org_first', 0, 'h', 'now')")
      .bind(name)
      .run();
    const both = await Promise.all([projectSecrets(studioEnv, name, "org_first"), projectSecrets(studioEnv, name, "org_first")]);
    expect(both[0]!.bindings).toEqual(both[1]!.bindings);
    expect((await projectSecrets(studioEnv, name, "org_first"))!.bindings).toEqual(both[0]!.bindings);
  });
});
