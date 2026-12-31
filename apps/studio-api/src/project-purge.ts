import type { D1Like } from "@tangebricks/sdk";
import { closeProjectSockets } from "./socket-access.ts";
import type { StudioApiEnv } from "./blueprint-do.ts";
import { TEST_STORE_SANDBOX_ID, sandboxDurableObjectName } from "./sandbox-do.ts";
import type { SandboxDoNamespace, SandboxDoRpc } from "./sandbox-do.ts";

// A project slug is global (`projects.project_id` is the primary key), and everything Studio keeps per project is keyed
// by it: the Blueprint DO (named by the slug), each sandbox DO (`<slug>/<sandboxId>`), the test store (`<slug>/test`,
// story 11.25) and the per-project STUDIO_DB rows.
// When a project goes (with its org, or on its own from Settings' Danger zone, story 11.18), all of that goes with it,
// so a later project with the same slug, in any org, starts empty.
//
// Design (fix/reused-project-slug-state):
//  1. Org delete writes a purge marker (studio_project_purges) for each of its projects in the same batch that removes
//     their rows, then purges each one and clears its marker. A purge that fails keeps its marker.
//  2. Creating a project purges the slug's leftover state right after the creating org has claimed the slug and before
//     the project is initialised, whether or not a marker is there (this also clears state left by deletes made before
//     this fix). Only the request whose insert made the row purges (a lost race is refused with 409). If the purge
//     fails, the marker is kept (or written) and the claim this request made is given back (503).
//  3. A first write that would claim a slug with no project row (project-claim.ts) is refused while the slug
//     carries leftover state (a purge marker, or another org's history or rows); the project has to be created through
//     the create route, which purges first. Migration 0009 (and a once-per-isolate step in ensureStudioD1Schema) writes
//     markers for slugs left with state by deletes made before this fix.
//  4. A purge never touches a project that exists: every step re-checks that the slug has no projects row, or only the
//     row of the org that has just claimed it. The Blueprint DO and each sandbox DO make that check and their wipe as
//     one step; approval requests are deleted before the Blueprint DO (its expiry alarm reads them).
//  5. Retries: a Studio may run without its daily clean-up, so org delete retries a few pending markers (fewest attempts
//     first) after its own purges, and project create finishes the purge of the slug it claims. An operator
//     can go on with all of them (organization-deletion.ts, finishOpenDeletions).
// Purges are idempotent: a retry deletes what is left and is a no-op once nothing is.
//
// Kept on purpose when one project goes: the audit logs (studio_audit_log, studio_audit_logs) and the onboarding analytics are org-scoped
// records of what an org did; every read of them is scoped to the reader's org, so they are not project state. Also
// kept: the org's own things a project only uses (its Cloudflare deploy tokens, pending or not, its connected apps,
// its invites and members), and everything on the user's Cloudflare account: Studio never deletes a deployed app.
// What goes with an org is listed in stored-data.ts (story 16.8).

/**
 * STUDIO_DB tables that hold state of one project, keyed by its slug (`column`). A table that does not exist yet (made
 * lazily, or by a later story) or lacks the column is skipped.
 */
const PROJECT_STATE_TABLES: ReadonlyArray<{ table: string; column: string }> = [
  { table: "studio_builds", column: "project_id" },
  { table: "builds", column: "project_id" },
  { table: "project_environments", column: "project_id" },
  { table: "project_deployments", column: "project_id" },
  { table: "deployments", column: "project_id" },
  { table: "deployment_steps", column: "project_id" },
  { table: "deploy_restore_points", column: "project_id" },
  { table: "environment_deploy_claims", column: "project_id" },
  { table: "sandbox_deploys", column: "project_id" },
  { table: "studio_push_sends", column: "project_id" },
  { table: "studio_sandboxes", column: "project_id" },
  { table: "studio_secret_vault", column: "project_id" },
  { table: "studio_connections_metadata", column: "project_id" },
  { table: "studio_oauth_states", column: "project_id" },
  { table: "studio_connection_requests", column: "project_id" },
  { table: "px_connections", column: "project_id" },
  { table: "project_retention_settings", column: "project_id" },
  { table: "studio_data_sweeps", column: "project_id" },
  { table: "studio_approval_requests", column: "project_id" },
  { table: "data_browser_audit_log", column: "project_id" },
  { table: "mcp_files", column: "project" },
  { table: "mcp_builds", column: "project" },
  { table: "px_runs", column: "project_id" },
  { table: "px_step_events", column: "project_id" },
  { table: "px_logs", column: "project_id" },
  { table: "px_http_rollups", column: "project_id" },
  { table: "px_queue_metrics", column: "project_id" },
  // Story 11.18: agent tokens bound to the project (an org-wide token has no project_id) and its starter template.
  { table: "studio_mcp_tokens", column: "project_id" },
  { table: "studio_project_templates", column: "project_id" },
];

/** The sandbox id Studio gives a project's sandbox when the caller names none (one per project). */
export function defaultSandboxIdFor(project: string): string {
  const sanitized = project
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  return `sbx-${sanitized || "project"}`;
}

export class ProjectStillExistsError extends Error {
  constructor(project: string) {
    super(`Project "${project}" exists; its state is not purged`);
    this.name = "ProjectStillExistsError";
  }
}

export interface PurgeProjectStateOptions {
  /** The org that has just claimed the slug (project create): its own fresh projects row does not stop the purge. */
  claimedByOrgId?: string;
  /** The hosted sandbox platform of the project (Studio's in-memory one in tests); its sandboxes are destroyed. */
  sandboxPlatformFor?: (project: string) => { destroySandbox(dispatchNamespace: string, sandboxId: string): unknown };
}

function isMissingTableOrColumn(error: unknown): boolean {
  const message = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? "")}` : String(error);
  return /no such table|no such column/i.test(message);
}

async function assertPurgeable(db: D1Like, project: string, claimedByOrgId: string | undefined): Promise<void> {
  const row = await db.prepare("SELECT org_id FROM projects WHERE project_id = ? LIMIT 1").bind(project).first<{ org_id: string }>();
  if (row && row.org_id !== claimedByOrgId) throw new ProjectStillExistsError(project);
}

/**
 * Deletes everything Studio keeps for `project`: its Blueprint DO storage (and alarm), its sandboxes (platform and
 * sandbox DOs), its test store and its rows in the per-project STUDIO_DB tables.
 * Refuses (ProjectStillExistsError) while the slug belongs to a project, unless it is the fresh claim of
 * `claimedByOrgId`. Safe to retry.
 */
export async function purgeProjectState(env: StudioApiEnv, project: string, options: PurgeProjectStateOptions = {}): Promise<void> {
  const db = env.STUDIO_DB;
  const claimedByOrgId = options.claimedByOrgId;
  await assertPurgeable(db, project, claimedByOrgId);

  // Approval requests go before the Blueprint DO: its expiry alarm reads them, so none is left for a later alarm.
  await deleteGuardedRows(db, "studio_approval_requests", "project_id", project, claimedByOrgId);

  // Sandboxes: every one recorded for the project, also by a deploy that failed before the sandbox had a row, and the default id.
  // `held`: another project has a sandbox with this id. The in-memory platform knows only the id, so it is not asked then.
  const sandboxRows = await db
    .prepare(
      `WITH ids AS (
         SELECT sandbox_id AS id FROM studio_sandboxes WHERE project_id = ?1
         UNION SELECT sandbox_id FROM sandbox_deploys WHERE project_id = ?1 AND sandbox_id IS NOT NULL
         UNION SELECT ?2)
       SELECT ids.id AS sandbox_id, s.dispatch_namespace, (s.project_id IS NOT NULL AND s.project_id <> ?1) AS held
       FROM ids LEFT JOIN studio_sandboxes s ON s.sandbox_id = ids.id`,
    )
    .bind(project, defaultSandboxIdFor(project))
    .all<{ sandbox_id: string; dispatch_namespace: string | null; held: number }>();
  const sandboxNamespace = env.SANDBOX_DO as unknown as SandboxDoNamespace | undefined;
  // Story 11.25: the project's test store lives only in a sandbox DO (no studio_sandboxes row, no in-memory twin).
  if (sandboxNamespace) {
    const stub = sandboxNamespace.get(sandboxNamespace.idFromName(sandboxDurableObjectName(project, TEST_STORE_SANDBOX_ID))) as SandboxDoRpc;
    const result = await stub.call({ op: "purge", project, claimedByOrgId: claimedByOrgId ?? null }, Date.now());
    if (!result.ok) {
      if (result.error.code === "PROJECT_STILL_EXISTS") throw new ProjectStillExistsError(project);
      throw new Error(`The test store of project ${project} was not purged: ${result.error.message}`);
    }
  }
  for (const { sandbox_id: sandboxId, dispatch_namespace: dispatchNamespace, held } of sandboxRows.results ?? []) {
    if (options.sandboxPlatformFor && !held) {
      // The in-memory platform has no guard of its own: the slug is checked again right before.
      await assertPurgeable(db, project, claimedByOrgId);
      await options.sandboxPlatformFor(project).destroySandbox(dispatchNamespace || "px-sandboxes", sandboxId);
    }
    // The sandbox DO is named by project and sandbox, so it is this project's whichever platform is selected. Like the
    // Blueprint DO, it checks that the slug is still free and wipes itself in one step.
    if (sandboxNamespace) {
      const stub = sandboxNamespace.get(sandboxNamespace.idFromName(sandboxDurableObjectName(project, sandboxId))) as SandboxDoRpc;
      const result = await stub.call({ op: "purge", project, claimedByOrgId: claimedByOrgId ?? null }, Date.now());
      if (!result.ok) {
        if (result.error.code === "PROJECT_STILL_EXISTS") throw new ProjectStillExistsError(project);
        throw new Error(`Sandbox ${sandboxId} of project ${project} was not purged: ${result.error.message}`);
      }
    }
  }

  // The Blueprint DO checks that the slug is still free and wipes itself in one step (no other request runs between).
  if (env.BLUEPRINT_DO) {
    const stub = env.BLUEPRINT_DO.get(env.BLUEPRINT_DO.idFromName(project));
    const res = await stub.fetch(`http://blueprint-do/purge?project=${encodeURIComponent(project)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project, claimedByOrgId: claimedByOrgId ?? null }),
    });
    if (res.status === 409) throw new ProjectStillExistsError(project);
    if (!res.ok) throw new Error(`Blueprint state of project ${project} was not purged (status ${res.status})`);
  }

  // STUDIO_DB rows: each delete holds its own guard, so a project created meanwhile keeps its rows.
  for (const { table, column } of PROJECT_STATE_TABLES) {
    await deleteGuardedRows(db, table, column, project, claimedByOrgId);
  }
}

/** The rows of the project that `orgId` has under this name, and no more: neither its Durable Objects nor the name itself. */
export async function deleteProjectRows(db: D1Like, project: string, orgId: string): Promise<void> {
  for (const { table, column } of PROJECT_STATE_TABLES) await deleteGuardedRows(db, table, column, project, orgId);
}

async function deleteGuardedRows(db: D1Like, table: string, column: string, project: string, claimedByOrgId: string | undefined): Promise<void> {
  try {
    await db
      .prepare(`DELETE FROM ${table} WHERE ${column} = ?1 AND NOT EXISTS (SELECT 1 FROM projects WHERE project_id = ?1 AND org_id IS NOT ?2)`)
      .bind(project, claimedByOrgId ?? null)
      .run();
  } catch (error) {
    if (!isMissingTableOrColumn(error)) throw error;
  }
}

/** Keeps (or writes) the slug's purge marker and counts the failed attempt. */
export async function recordProjectPurgeFailure(db: D1Like, project: string, orgId: string, error: unknown): Promise<void> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  await db
    .prepare(
      `INSERT INTO studio_project_purges (project_id, org_id, requested_at, attempts, last_error) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT(project_id) DO UPDATE SET attempts = studio_project_purges.attempts + 1, last_error = excluded.last_error`,
    )
    .bind(project, orgId, new Date().toISOString(), message)
    .run();
}

/**
 * Purges each deleted project and clears its marker; a failure is recorded on the marker and returned. So is a project that was
 * not begun because the time or the number was used up. A project whose name is in use again was purged when it was made.
 */
export async function purgeDeletedProjects(
  env: StudioApiEnv,
  projects: readonly string[],
  orgId: string,
  options: Omit<PurgeProjectStateOptions, "claimedByOrgId"> = {},
  { until = Infinity, atMost = Infinity }: { until?: number; atMost?: number } = {},
): Promise<string[]> {
  // First of all, whatever becomes of the purges below: nobody listens to a deleted project.
  await closeProjectSockets(env, projects, { all: true });
  const pending: string[] = [];
  for (const [i, project] of projects.entries()) {
    if (i >= atMost || Date.now() >= until) {
      pending.push(project);
      continue;
    }
    try {
      await purgeProjectState(env, project, options);
      await env.STUDIO_DB.prepare("DELETE FROM studio_project_purges WHERE project_id = ?").bind(project).run();
    } catch (error) {
      if (error instanceof ProjectStillExistsError) {
        await env.STUDIO_DB.prepare("DELETE FROM studio_project_purges WHERE project_id = ?").bind(project).run();
        continue;
      }
      console.error(`purge of deleted project ${project} failed:`, error instanceof Error ? error.message : error);
      await recordProjectPurgeFailure(env.STUDIO_DB, project, orgId, error).catch(() => {});
      pending.push(project);
    }
  }
  return pending;
}

/**
 * Retries up to `limit` pending purges, fewest attempts first (org delete calls this after its own purges, and
 * daily-clean-up.ts once a day where the operator turned that on). A marker whose slug has since become a project again is dropped: project create
 * purged before claiming it.
 */
export async function retryPendingProjectPurges(
  env: StudioApiEnv,
  options: Omit<PurgeProjectStateOptions, "claimedByOrgId"> = {},
  limit = 3,
  until = Infinity,
  /** Gets the projects that failed again. */
  failed: string[] = [],
): Promise<string[]> {
  const rows = await env.STUDIO_DB.prepare("SELECT project_id, org_id FROM studio_project_purges ORDER BY attempts ASC, requested_at ASC LIMIT ?")
    .bind(limit)
    .all<{ project_id: string; org_id: string }>();
  const purged: string[] = [];
  for (const row of rows.results ?? []) {
    if (Date.now() >= until) break;
    try {
      await purgeProjectState(env, row.project_id, options);
      await env.STUDIO_DB.prepare("DELETE FROM studio_project_purges WHERE project_id = ?").bind(row.project_id).run();
      purged.push(row.project_id);
    } catch (error) {
      if (error instanceof ProjectStillExistsError) {
        await env.STUDIO_DB.prepare("DELETE FROM studio_project_purges WHERE project_id = ?").bind(row.project_id).run();
        continue;
      }
      failed.push(row.project_id);
      console.error(`purge of project ${row.project_id} failed again:`, error instanceof Error ? error.message : error);
      await recordProjectPurgeFailure(env.STUDIO_DB, row.project_id, row.org_id, error).catch(() => {});
    }
  }
  return purged;
}

/**
 * Tables whose rows for a slug with no projects row can only be a deleted project's state (or a late write of a deploy
 * that was running when it was deleted). Any org's rows count, the claiming org's own included (story 11.18 review M2):
 * a slug claimed by a write must start as empty as one made through project create.
 */
const LEFTOVER_STATE_TABLES: readonly string[] = [
  "studio_secret_vault",
  "studio_sandboxes",
  "sandbox_deploys",
  "project_environments",
  "studio_connections_metadata",
  "studio_approval_requests",
  "deployments",
  "deployment_steps",
  "deploy_restore_points",
  "environment_deploy_claims",
];

/**
 * Whether a slug with no projects row still carries state of a deleted project that `orgId` must not inherit: a pending
 * purge marker, audit history of another org (of changes made: a refused request leaves no project), or per-project rows of any org (the caller's own too: late writes of a
 * deploy that outlived its project's delete). A write must not claim such a slug; project create purges it first. A
 * table that does not exist yet holds nothing.
 */
export async function hasLeftoverProjectState(db: D1Like, project: string, orgId: string): Promise<boolean> {
  const checks: Array<{ sql: string; binds: unknown[] }> = [
    { sql: "SELECT 1 AS hit FROM studio_project_purges WHERE project_id = ? LIMIT 1", binds: [project] },
    { sql: "SELECT 1 AS hit FROM studio_audit_log WHERE project_id = ? AND org_id IS NOT ? AND status = 'succeeded' LIMIT 1", binds: [project, orgId] },
    ...LEFTOVER_STATE_TABLES.map((table) => ({ sql: `SELECT 1 AS hit FROM ${table} WHERE project_id = ? LIMIT 1`, binds: [project] })),
  ];
  for (const check of checks) {
    try {
      const row = await db
        .prepare(check.sql)
        .bind(...check.binds)
        .first<{ hit: number }>();
      if (row) return true;
    } catch (error) {
      if (!isMissingTableOrColumn(error)) throw error;
    }
  }
  return false;
}

/**
 * Story 11.18: how recent a deploy's last sign of life must be for it to count as running. A sandbox deploy is recorded
 * as running (story 8.11's 120 s rule); an environment deploy or rollback holds its environment (story 14.45) and writes a deployment_steps row as each step finishes and
 * its deployments row only at the end, so one with steps and no deployments row whose newest step is this recent is
 * still running (or stopped a moment ago). An environment deploy that failed part-way looks the same, so it holds off a
 * delete for up to ENV_DEPLOY_RUNNING_MS (accepted: a failed deploy writes no record that it ended).
 */
const SANDBOX_DEPLOY_RUNNING_MS = 120_000;
const ENV_DEPLOY_RUNNING_MS = 5 * 60_000;

/** The binds `noDeployRunning` takes: when a deploy must have shown its last sign of life to count. */
export const deployRunningSince = (nowMs: number) => ({
  sandbox: new Date(nowMs - SANDBOX_DEPLOY_RUNNING_MS).toISOString(),
  environment: new Date(nowMs - ENV_DEPLOY_RUNNING_MS).toISOString(),
});

/**
 * The SQL condition "no deploy of `project` is running" (`sandboxSince` and `environmentSince`: deployRunningSince). The
 * tables are made by ensureStudioD1Schema, which the delete routes run first; if one were missing, the batch would fail with
 * "no such table" and nothing would be deleted (the check is never skipped).
 */
export const noDeployRunning = (
  project: string,
  sandboxSince: string,
  environmentSince: string,
) => `NOT EXISTS (SELECT 1 FROM sandbox_deploys WHERE project_id = ${project} AND status = 'running' AND started_at > ${sandboxSince})
  AND NOT EXISTS (SELECT 1 FROM environment_deploy_claims WHERE project_id = ${project} AND lease_until > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  AND NOT EXISTS (
    SELECT 1 FROM deployment_steps s
    WHERE s.project_id = ${project} AND s.created_at > ${environmentSince}
      AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.deploy_id = s.deploy_id)
      AND NOT EXISTS (SELECT 1 FROM sandbox_deploys sd WHERE sd.deploy_id = s.deploy_id)
  )`;
const NO_DEPLOY_RUNNING = noDeployRunning("?1", "?2", "?3");

export type DeleteProjectResult = { deleted: true; pendingPurge: boolean } | { deleted: false; reason: "DEPLOY_RUNNING" | "PROJECT_NOT_FOUND" };

/**
 * Story 11.18: deletes one project of `orgId` and purges its state. One D1 batch (a transaction) writes the purge
 * marker, deletes the project's agent tokens and template, and deletes the projects row, every statement guarded by the
 * same "no deploy running" condition, so a deploy that is running refuses the whole delete and nothing changes. Then the
 * state is purged (purgeDeletedProjects): a purge that fails keeps its marker, so the slug is claimed only through
 * project create, which finishes it first. The caller has checked who may delete and the typed confirmation.
 */
export async function deleteProject(
  env: StudioApiEnv,
  project: string,
  orgId: string,
  options: Omit<PurgeProjectStateOptions, "claimedByOrgId"> = {},
): Promise<DeleteProjectResult> {
  const db = env.STUDIO_DB;
  const now = Date.now();
  const deletedAt = new Date(now).toISOString();
  const { sandbox: sandboxSince, environment: envSince } = deployRunningSince(now);
  const owned = `EXISTS (SELECT 1 FROM projects WHERE project_id = ?1 AND org_id = ?4) AND ${NO_DEPLOY_RUNNING}`;
  await db.batch([
    // Story 16.8: from here on a row of the project is refused, whoever writes it (stored-data.ts).
    db
      .prepare(`INSERT OR REPLACE INTO studio_deletions (kind, id, at) SELECT 'project', ?1, ?5 WHERE ${owned}`)
      .bind(project, sandboxSince, envSince, orgId, deletedAt),
    db
      .prepare(
        `INSERT INTO studio_project_purges (project_id, org_id, requested_at)
         SELECT ?1, ?4, ?5 WHERE ${owned}
         ON CONFLICT(project_id) DO UPDATE SET org_id = excluded.org_id, requested_at = excluded.requested_at`,
      )
      .bind(project, sandboxSince, envSince, orgId, deletedAt),
    db.prepare(`DELETE FROM studio_mcp_tokens WHERE project_id = ?1 AND ${owned}`).bind(project, sandboxSince, envSince, orgId),
    db.prepare(`DELETE FROM studio_project_templates WHERE project_id = ?1 AND ${owned}`).bind(project, sandboxSince, envSince, orgId),
    db.prepare(`DELETE FROM projects WHERE project_id = ?1 AND org_id = ?4 AND ${NO_DEPLOY_RUNNING}`).bind(project, sandboxSince, envSince, orgId),
  ]);
  const left = await db.prepare("SELECT org_id FROM projects WHERE project_id = ? LIMIT 1").bind(project).first<{ org_id: string }>();
  if (left) return { deleted: false, reason: left.org_id === orgId ? "DEPLOY_RUNNING" : "PROJECT_NOT_FOUND" };
  const pending = await purgeDeletedProjects(env, [project], orgId, options);
  // As org delete does: a Studio may run without its daily clean-up, so a few earlier purges that failed are retried here.
  await retryPendingProjectPurges(env, options, 3).catch((error: unknown) => {
    console.error("retry of pending project purges failed:", error instanceof Error ? error.message : error);
  });
  return { deleted: true, pendingPurge: pending.length > 0 };
}
