import { env as workerEnv } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { insertStepEvent, insertStructuredLog, upsertHttpRollup, upsertQueueMetrics, upsertRunRecord } from "@tangebricks/telemetry";
import type { RunRecord, StepEvent } from "@tangebricks/telemetry";
import { ensureStudioD1Schema, type BlueprintDO, type StudioApiEnv } from "../src/blueprint-do.ts";
import { getBlueprintStub } from "../src/blueprint-stub.ts";
import { dailyCleanUp } from "../src/daily-clean-up.ts";
import { lastDataSweep } from "../src/old-run-data.ts";
import { projectOwnsWorkspace } from "../src/telemetry-scope.ts";

// Story 16.9: the daily clean-up deletes runs, steps, logs and counts that are older than the project's settings, and no others.

const env = workerEnv as unknown as StudioApiEnv;
const db = env.STUDIO_DB;
const DAY = 86_400_000;
const NOW = Date.now();
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
let project = "";
let count = 0;

async function makeProject(id: string) {
  await db.prepare("INSERT INTO projects (project_id, org_id, semantic_hash, unique_id) VALUES (?, 'org_ages', 'x', ?)").bind(id, crypto.randomUUID()).run();
}
beforeEach(async () => {
  await ensureStudioD1Schema(db);
  for (const table of [
    "projects",
    "studio_data_sweeps",
    "project_retention_settings",
    "px_runs",
    "px_step_events",
    "px_logs",
    "px_http_rollups",
    "px_queue_metrics",
  ])
    await db.prepare(`DELETE FROM ${table}`).run();
  project = `ages-${++count}`;
  await makeProject(project);
});

const setting = (values: { envName?: string; runs?: number; logs?: number; of?: string }) =>
  db
    .prepare(
      "INSERT INTO project_retention_settings (project_id, org_id, env_name, run_retention_days, telemetry_retention_days) VALUES (?, 'org_ages', ?, ?, ?)",
    )
    .bind(values.of ?? project, values.envName ?? "default", values.runs ?? 14, values.logs ?? 7)
    .run();

interface Made {
  of?: string;
  startedDays: number;
  endedDays?: number;
  status?: RunRecord["status"];
  stepDays?: number;
  envName?: string;
  steps?: number;
  copy?: boolean;
}
/** A run with steps, in the database and (as every way in does) in the project's object. */
async function run(id: string, made: Made) {
  const of = made.of ?? project;
  const status = made.status ?? "succeeded";
  const record = {
    runId: id,
    workflowId: "wf",
    revision: 1,
    triggerType: "manual",
    workspaceId: "ws_one",
    status,
    durationMs: 1,
    retries: 0,
    startedAt: ago(made.startedDays),
    endedAt: status === "running" ? null : ago(made.endedDays ?? made.startedDays),
  } as RunRecord;
  const events = Array.from({ length: made.steps ?? 1 }, (_, i): StepEvent => ({
    eventId: `${id}:${i}`,
    runId: id,
    workflowId: "wf",
    revision: 1,
    workspaceId: "ws_one",
    nodeId: "n1",
    status: "succeeded",
    durationMs: 1,
    retries: 0,
    inputPreview: "{}",
    outputPreview: "{}",
    createdAt: ago(made.stepDays ?? made.startedDays),
  }));
  await upsertRunRecord(db, record, { projectId: of });
  if (made.envName) await db.prepare("UPDATE px_runs SET env_name = ? WHERE run_id = ?").bind(made.envName, id).run();
  if (events.length > 10) {
    for (let i = 0; i < events.length; i += 50)
      await db.batch(
        events
          .slice(i, i + 50)
          .map((e) =>
            db
              .prepare(
                "INSERT INTO px_step_events (event_id, run_id, workflow_id, node_id, status, created_at, workspace_id, project_id) VALUES (?, ?, 'wf', 'n1', 'succeeded', ?, 'ws_one', ?)",
              )
              .bind(e.eventId, id, e.createdAt, of),
          ),
      );
  } else for (const event of events) await insertStepEvent(db, event, { projectId: of });
  if (made.copy === false) return;
  await runInDurableObject(getBlueprintStub(env, of) as never, (instance: BlueprintDO) =>
    instance.ingestTelemetry(of, { run: record, events, ...(made.envName ? { envName: made.envName } : {}) }),
  );
}
const names = async (table: string, column: string, of = project) =>
  (await db.prepare(`SELECT ${column} AS v FROM ${table} WHERE project_id = ? ORDER BY 1`).bind(of).all<{ v: string }>()).results!.map((r) => r.v);
const copies = async (of = project) =>
  runInDurableObject(getBlueprintStub(env, of) as never, (instance: BlueprintDO) => {
    const { runs, events } = instance.listTelemetry(of);
    return { runs: runs.map((r) => r.runId).sort(), steps: events.map((e) => e.runId).sort() };
  });

describe("old run data", () => {
  it("goes by the shown defaults when nothing was saved: runs 14 days after their end, logs and counts after 7", async () => {
    await run("over", { startedDays: 14.1 });
    await run("valid", { startedDays: 13.9 });
    await run("long", { startedDays: 20, endedDays: 13 });
    const log = (logId: string, days: number) =>
      insertStructuredLog(db, { logId, ts: ago(days), level: "info", message: "m", workspaceId: "ws_one" }, {}, { projectId: project });
    await log("over", 7.1);
    await log("valid", 6.9);
    for (const days of [8, 6]) {
      await upsertHttpRollup(db, { bucketMinute: ago(days), workspaceId: "ws_one", requestCount: 1 } as never, { projectId: project });
      await upsertQueueMetrics(db, { queueName: `q${days}`, pendingCount: 1, dlqCount: 0, workspaceId: "ws_one", updatedAt: ago(days) } as never, {
        projectId: project,
      });
    }
    const report = await dailyCleanUp(env, NOW);
    expect(report.failed).toEqual([]);
    expect(report.unfinished).toEqual([]);
    expect(await names("px_runs", "run_id")).toEqual(["long", "valid"]);
    expect(await names("px_step_events", "run_id")).toEqual(["long", "valid"]);
    expect(await copies()).toEqual({ runs: ["long", "valid"], steps: ["long", "valid"] });
    expect(await names("px_logs", "log_id")).toEqual(["valid"]);
    expect(await names("px_http_rollups", "bucket_minute")).toHaveLength(1);
    expect(await names("px_queue_metrics", "queue_name")).toEqual(["q6"]);
    expect(report.deleted).toMatchObject({ runs: 1, runSteps: 1, logs: 1, requestCounts: 1, queueCounts: 1 });
    expect(await lastDataSweep(db, project)).toBe(new Date(NOW).toISOString());
  });

  it("follows each project's own setting, per environment, and keeps what it cannot place for the longest of them", async () => {
    const other = `${project}-other`;
    await makeProject(other);
    await setting({ runs: 3, logs: 1 });
    await setting({ envName: "production", runs: 60, logs: 30 });
    await run("default-preview", { startedDays: 5, envName: "preview" });
    await run("production", { startedDays: 50, envName: "production" });
    await run("unknown", { startedDays: 50 });
    await run("unknown-over", { startedDays: 61 });
    await run("other", { startedDays: 5, of: other });
    for (const envName of ["preview", "production"])
      await insertStructuredLog(db, { logId: envName, ts: ago(2), level: "info", message: "m", workspaceId: "ws_one", envName }, {}, { projectId: project });
    await dailyCleanUp(env, NOW);
    expect(await names("px_runs", "run_id")).toEqual(["production", "unknown"]);
    expect((await copies()).runs).toEqual(["production", "unknown"]);
    expect(await names("px_logs", "log_id")).toEqual(["production"]);
    expect(await names("px_runs", "run_id", other)).toEqual(["other"]);
    expect((await copies(other)).runs).toEqual(["other"]);
  });

  it("does not take a run that goes on, however long ago it began, until nothing was heard of it for 90 days", async () => {
    await setting({ runs: 1 });
    await run("waits", { startedDays: 89, status: "running" });
    await run("works", { startedDays: 200, status: "running", stepDays: 2 });
    await run("lost", { startedDays: 91, status: "running" });
    await dailyCleanUp(env, NOW);
    expect(await names("px_runs", "run_id")).toEqual(["waits", "works"]);
    expect(await names("px_step_events", "run_id")).toEqual(["waits", "works"]);
    expect(await copies()).toEqual({ runs: ["waits", "works"], steps: ["waits", "works"] });
  });

  it("deletes more than one small step holds, and steps whose run was never reported", async () => {
    await run("big", { startedDays: 30, steps: 1200 });
    await db
      .prepare(
        "INSERT INTO px_step_events (event_id, run_id, workflow_id, node_id, status, created_at, workspace_id, project_id) VALUES ('alone', 'gone', 'wf', 'n1', 'failed', ?, 'ws_one', ?)",
      )
      .bind(ago(15), project)
      .run();
    const report = await dailyCleanUp(env, NOW);
    expect(await names("px_step_events", "run_id")).toEqual([]);
    expect(await names("px_runs", "run_id")).toEqual([]);
    expect(report.deleted.runSteps).toBe(1201);
    expect((await copies()).steps).toEqual([]);
  });

  it("deletes thousands of runs with their copies in one go, quickly", async () => {
    await runInDurableObject(getBlueprintStub(env, project) as never, (instance: BlueprintDO, state) => {
      instance.ensureTables();
      const sql = state.storage.sql;
      const numbers = (n: number) => `WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ${n})`;
      sql.exec(`${numbers(3000)} INSERT INTO telemetry_runs (run_id, workflow_id, status, started_at) SELECT 'r' || n, 'wf', 'succeeded', ? FROM c`, ago(30));
      sql.exec(
        `${numbers(30000)} INSERT INTO telemetry_events (event_id, run_id, workflow_id, node_id, status, created_at) SELECT 'e' || n, 'r' || (n % 3000 + 1), 'wf', 'n1', 'succeeded', ? FROM c`,
        ago(30),
      );
    });
    const began = Date.now();
    const report = await dailyCleanUp(env, NOW);
    expect(report.unfinished).toEqual([]);
    expect(await copies()).toEqual({ runs: [], steps: [] });
    expect(Date.now() - began).toBeLessThan(15_000);
  });

  it("keeps the run in the database when the copies cannot be deleted, says so, and does the next project", async () => {
    const other = `${project}-other`;
    await makeProject(other);
    await run("stuck", { startedDays: 30 });
    await run("fine", { startedDays: 30, of: other });
    const broken = {
      ...env,
      BLUEPRINT_DO: {
        idFromName: (name: string) => name,
        get: (id: string) => (id === project ? { fetch: async () => new Response("no", { status: 500 }) } : getBlueprintStub(env, id)),
      },
    } as unknown as StudioApiEnv;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const report = await dailyCleanUp(broken, NOW);
    quiet.mockRestore();
    expect(report.failed).toEqual(["oldRunData"]);
    expect(report.unfinished).toEqual(["oldRunData"]);
    expect(await names("px_runs", "run_id")).toEqual(["stuck"]);
    expect(await names("px_runs", "run_id", other)).toEqual([]);
    expect(await lastDataSweep(db, project)).toBeNull();
    await dailyCleanUp(env, NOW + DAY);
    expect(await names("px_runs", "run_id")).toEqual([]);
    expect(await lastDataSweep(db, project)).toBe(new Date(NOW + DAY).toISOString());
  });

  it("a workspace with a saved connection stays the project's after its runs are gone", async () => {
    await run("old", { startedDays: 30, copy: false });
    await db
      .prepare("INSERT INTO px_connections (ref, project_id, workspace_id, app, ciphertext_b64, iv_b64) VALUES ('c', ?, 'ws_one', 'slack', 'x', 'x')")
      .bind(project)
      .run();
    await dailyCleanUp(env, NOW);
    expect(await names("px_runs", "run_id")).toEqual([]);
    expect(await projectOwnsWorkspace(db, project, "ws_one")).toBe(true);
    expect(await projectOwnsWorkspace(db, `${project}-x`, "ws_one")).toBe(false);
  });
});
