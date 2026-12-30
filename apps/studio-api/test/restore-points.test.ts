// Story 14.30: a restore point belongs to the organization whose deploy took it, and is read only for that one.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, test } from "vitest";
import type { D1Like } from "@tangebricks/sdk";
import { recordStudioAuditLog } from "../src/index.ts";
import type { StudioApiEnv } from "../src/index.ts";
import { ensureStudioD1Schema } from "../src/blueprint-do.ts";
import { findRestorePoint, recordRestorePoint } from "../src/restore-points.ts";

const db = (env as unknown as StudioApiEnv).STUDIO_DB as D1Like;
const TARGET = { deploy_id: "dep_target", created_at: "2026-01-01T00:00:00.000Z" };
const run = (sql: string, ...binds: unknown[]) =>
  db
    .prepare(sql)
    .bind(...binds)
    .run();
let project = "";
const point = (deployId: string) => ({ project, envName: "preview", deployId, databaseId: `db-${deployId}`, bookmark: `bm-${deployId}` });
const find = async (orgId: string, databaseId = "db-now") => {
  const found = await findRestorePoint(db, { orgId, project, envName: "preview", databaseId }, TARGET);
  return found && found !== "unproven" ? found.deploymentId : found;
};

/** The table as it was made before it had an organization, with these deploys' points in it. */
async function oldTable(...deployIds: string[]) {
  await run("DROP TABLE IF EXISTS deploy_restore_points");
  await run(
    "CREATE TABLE deploy_restore_points (project_id TEXT NOT NULL, env_name TEXT NOT NULL, deploy_id TEXT NOT NULL, database_id TEXT NOT NULL, bookmark TEXT NOT NULL, created_at TEXT NOT NULL)",
  );
  for (const id of deployIds)
    await run("INSERT INTO deploy_restore_points VALUES (?, 'preview', ?, ?, ?, '2026-02-01T00:00:00.000Z')", project, id, `db-${id}`, `bm-${id}`);
}
const failed = (orgId: string, deployId: string) =>
  recordStudioAuditLog(db, {
    orgId,
    projectId: project,
    actorType: "human",
    actorId: "u",
    action: "environment.deploy",
    status: "failed",
    details: { deployId },
  });

beforeEach(async () => {
  await ensureStudioD1Schema(db);
  project = `rp-${crypto.randomUUID().slice(0, 8)}`;
  await run("INSERT INTO projects (project_id, org_id, semantic_hash, updated_at) VALUES (?, 'org_own', 'h', '2026-01-01')", project);
});

describe("restore points", () => {
  test("one of a failed deploy is found by its own organization only", async () => {
    await recordRestorePoint(db, { orgId: "org_other", ...point("dep_theirs") });
    expect(await find("org_own")).toBeNull();
    // Nor by the organization that took it, once the project is another's.
    expect(await find("org_other")).toBe("unproven");
    await recordRestorePoint(db, { orgId: "org_own", ...point("dep_own") });
    expect(await find("org_own")).toBe("dep_own");
  });

  test("an old one gets the organization of its deploy: from the history, or from the log of a failed deploy", async () => {
    const [history, log, theirs, unknown] = ["history", "log", "theirs", "unknown"].map((name) => `dep_${name}_${project}`) as [string, string, string, string];
    await oldTable(theirs, log, history, unknown);
    await run(
      `INSERT INTO deployments (deploy_id, project_id, org_id, env_name, revision, build_hash, code_hash, graph_hash, action, status, worker_url, version_id, database_id, actor_id, state_json, created_at)
       VALUES (?, ?, 'org_own', 'preview', 1, 'b', 'c', 'g', 'deploy', 'succeeded', 'u', 'v', 'd', 'u', '{}', '2026-02-01')`,
      history,
      project,
    );
    await failed("org_own", log);
    await failed("org_other", theirs);
    expect(await find("org_own")).toBe(log);
    const rows = await db.prepare("SELECT deploy_id, org_id FROM deploy_restore_points WHERE project_id = ?").bind(project).all();
    expect(rows.results).toEqual([
      { deploy_id: theirs, org_id: "org_other" },
      { deploy_id: log, org_id: "org_own" },
      { deploy_id: history, org_id: "org_own" },
      { deploy_id: unknown, org_id: null },
    ]);
  });

  test("one whose organization is not known is not used", async () => {
    await oldTable("dep_unknown");
    expect(await find("org_own")).toBe("unproven");
  });

  test.each([
    ["an unknown one", undefined],
    ["another organization's", "org_other"],
  ])("a later one is never used in place of the first: %s comes first on the same database", async (_name, orgId) => {
    await oldTable("dep_first");
    if (orgId) await failed(orgId, "dep_first");
    await recordRestorePoint(db, { orgId: "org_own", ...point("dep_later"), databaseId: "db-dep_first" });
    expect(await find("org_own", "db-dep_first")).toBe("unproven");
  });

  test("an old table gets the column once, also when two requests come together", async () => {
    await oldTable();
    await Promise.all(["dep_a", "dep_b", "dep_c"].map((id) => recordRestorePoint(db, { orgId: "org_own", ...point(id) })));
    expect(await find("org_own")).toMatch(/^dep_[abc]$/);
  });
});
