// D1 restore points: one row per pre-migration bookmark, written as soon as it is taken (before any migration runs), so a
// deploy that fails after migrating still leaves one. A failed deploy has no row in `deployments`, so the restore point
// itself says which organization it belongs to, and it is read only for that organization.
import type { D1Like } from "@tangebricks/sdk";
import { DEPLOYMENT_OF_PROJECT_ORG } from "./project-org.ts";

export interface RestorePoint {
  deploymentId: string;
  createdAt: string;
  bookmark: string;
  databaseId: string;
}

async function hasOrgColumn(db: D1Like): Promise<boolean> {
  const columns = await db.prepare("PRAGMA table_info(deploy_restore_points)").all<{ name: string }>();
  return (columns.results ?? []).some((c) => c.name === "org_id");
}

/** The table, with its organization column added to one made before that column existed. */
async function ensureRestorePointTable(db: D1Like): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS deploy_restore_points (
         project_id TEXT NOT NULL,
         env_name TEXT NOT NULL,
         deploy_id TEXT NOT NULL,
         database_id TEXT NOT NULL,
         bookmark TEXT NOT NULL,
         created_at TEXT NOT NULL,
         org_id TEXT
       )`,
    )
    .run();
  if (await hasOrgColumn(db)) return;
  try {
    await db.prepare("ALTER TABLE deploy_restore_points ADD COLUMN org_id TEXT").run();
  } catch (error) {
    // Another request added it between the two statements; anything else is a real failure.
    if (!(await hasOrgColumn(db))) throw error;
  }
}

/**
 * Gives a project's restore points without an organization the one that is on record for the same deploy: its row in the
 * deployment history, or the audit row of a deploy that failed. One with neither stays without, and is not restored.
 */
async function fillOrganizations(db: D1Like, project: string): Promise<void> {
  const missing = await db.prepare("SELECT 1 AS hit FROM deploy_restore_points WHERE project_id = ? AND org_id IS NULL LIMIT 1").bind(project).first();
  if (!missing) return;
  await db
    .prepare(
      `UPDATE deploy_restore_points SET org_id = COALESCE(
         (SELECT d.org_id FROM deployments d WHERE d.deploy_id = deploy_restore_points.deploy_id AND d.project_id = deploy_restore_points.project_id),
         (SELECT a.org_id FROM studio_audit_logs a
          WHERE a.project_id = deploy_restore_points.project_id AND a.status = 'failed' AND a.action IN ('environment.deploy', 'environment.promote')
            AND CASE WHEN json_valid(a.details_json) THEN json_extract(a.details_json, '$.deployId') END = deploy_restore_points.deploy_id
          LIMIT 1))
       WHERE project_id = ? AND org_id IS NULL`,
    )
    .bind(project)
    .run();
}

export async function recordRestorePoint(
  db: D1Like,
  p: { orgId: string; project: string; envName: string; deployId: string; databaseId: string; bookmark: string },
): Promise<void> {
  await ensureRestorePointTable(db);
  await db
    .prepare(
      `INSERT INTO deploy_restore_points (project_id, env_name, deploy_id, database_id, bookmark, created_at, org_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(p.project, p.envName, p.deployId, p.databaseId, p.bookmark, new Date().toISOString(), p.orgId)
    .run();
}

/**
 * The restore point for a data rollback to `target`: the first bookmark this environment took, after the target
 * deployment, before applying a migration (from any deploy, including one that failed after migrating). Null when none.
 *
 * Only the first one is the database as the target left it. So when that one is not provably `orgId`'s, the answer is
 * "unproven" and never the next one, which was taken after another migration. The only ones passed over are those known to
 * be another organization's on another database: they say nothing about this one.
 */
export async function findRestorePoint(
  db: D1Like,
  environment: { orgId: string; project: string; envName: string; databaseId: string | null },
  target: { deploy_id: string; created_at: string },
): Promise<RestorePoint | "unproven" | null> {
  const { orgId, project, envName, databaseId } = environment;
  await ensureRestorePointTable(db);
  await fillOrganizations(db, project);
  const row = await db
    .prepare(
      `SELECT deploy_id, database_id, bookmark, created_at,
         (org_id IS ?
           AND EXISTS (SELECT 1 FROM projects WHERE projects.project_id = deploy_restore_points.project_id AND projects.org_id = deploy_restore_points.org_id)
           AND NOT EXISTS (SELECT 1 FROM deployments WHERE deployments.deploy_id = deploy_restore_points.deploy_id AND NOT ${DEPLOYMENT_OF_PROJECT_ORG})
         ) AS proven
       FROM deploy_restore_points
       WHERE project_id = ? AND env_name = ? AND deploy_id != ? AND created_at >= ?
         AND NOT (org_id IS NOT NULL AND org_id != ? AND database_id IS NOT ?)
       ORDER BY created_at ASC, rowid ASC
       LIMIT 1`,
    )
    .bind(orgId, project, envName, target.deploy_id, target.created_at, orgId, databaseId)
    .first<{ deploy_id: string; database_id: string; bookmark: string; created_at: string; proven: number }>();
  if (!row) return null;
  if (row.proven !== 1) return "unproven";
  return { deploymentId: row.deploy_id, createdAt: row.created_at, bookmark: row.bookmark, databaseId: row.database_id };
}
