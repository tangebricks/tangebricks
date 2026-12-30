import { describe, expect, test } from "vitest";
import { TELEMETRY_SIGNATURE_HEADER, signTelemetryWebhook } from "@tangebricks/telemetry";
import { env } from "cloudflare:workers";
import { app, ensureStudioD1Schema } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { claimProject } from "../src/project-claim.ts";
import { projectSecrets, secretsToCallApp } from "../src/project-signing.ts";
import { before } from "./before-statement.ts";
import { signInTestHuman } from "./human-session.ts";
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
