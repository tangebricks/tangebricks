// Issue #218: removing sandboxes that are past their end, moved from index.ts.
import type { D1Like } from "@tangebricks/sdk";
import { studioMemorySandboxPlatform } from "./studio-sandbox-platform.ts";
import { recordStudioAuditLog } from "./auth.ts";
import { ensureStudioD1Schema } from "./blueprint-do.ts";
import { stillEndsAt } from "./sandbox-end.ts";
import type { SandboxPlatform } from "../../../packages/deploy/src/sandbox-dispatcher.ts";
import { HostedSandboxTarget } from "../../../packages/deploy/src/target.ts";

export interface PruneExpiredSandboxesResult {
  ok: true;
  evaluatedAt: string;
  prunedCount: number;
  prunedSandboxIds: string[];
  prunedProjects: string[];
}

export async function pruneExpiredSandboxes(
  db: D1Like,
  options?: {
    now?: number | string | Date;
    /** A platform, or the platform of each row's project (Studio: its Durable Objects). Default: the in-memory one. */
    platform?: SandboxPlatform | ((project: string) => SandboxPlatform);
  },
): Promise<PruneExpiredSandboxesResult> {
  await ensureStudioD1Schema(db);
  const nowMs =
    options?.now instanceof Date
      ? options.now.getTime()
      : typeof options?.now === "number"
        ? options.now
        : typeof options?.now === "string"
          ? Date.parse(options.now)
          : Date.now();
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const nowIso = new Date(effectiveNowMs).toISOString();
  const platformOption = options?.platform ?? studioMemorySandboxPlatform;
  const platformFor = (project: string): SandboxPlatform => (typeof platformOption === "function" ? platformOption(project) : platformOption);
  const driverFor = (project: string) => new HostedSandboxTarget({ platform: platformFor(project), now: () => effectiveNowMs });

  const rowsRes = await db
    .prepare(
      `SELECT sandbox_id, project_id, org_id, dispatch_namespace, expires_at
       FROM studio_sandboxes
       WHERE status = 'active'
       ORDER BY created_at ASC`,
    )
    .all<{
      sandbox_id: string;
      project_id: string;
      org_id: string;
      dispatch_namespace: string;
      expires_at: string;
    }>();

  const prunedSandboxIds: string[] = [];
  const prunedProjects: string[] = [];
  const seenSandboxIds = new Set<string>();

  for (const row of rowsRes.results ?? []) {
    const expMs = Date.parse(row.expires_at);
    if (Number.isFinite(expMs) && expMs <= effectiveNowMs) {
      seenSandboxIds.add(row.sandbox_id);
      if (!(await stillEndsAt(db, row))) continue;
      await driverFor(row.project_id).destroy({
        type: "platform-sandbox",
        sandboxId: row.sandbox_id,
        dispatchNamespace: row.dispatch_namespace || "px-sandboxes",
        expiresAt: row.expires_at,
      });
      await db
        .prepare(
          `UPDATE studio_sandboxes
           SET status = 'expired', destroyed_at = ?
           WHERE sandbox_id = ? AND expires_at = ?`,
        )
        .bind(nowIso, row.sandbox_id, row.expires_at)
        .run();
      await recordStudioAuditLog(db, {
        orgId: row.org_id || "org_default",
        projectId: row.project_id,
        actorType: "agent",
        actorId: "system:sandbox-reaper",
        action: "sandbox.expire_reap",
        status: "succeeded",
        targetRef: row.sandbox_id,
        details: {
          sandboxId: row.sandbox_id,
          projectId: row.project_id,
          expiresAt: row.expires_at,
          evaluatedAt: nowIso,
        },
      });
      prunedSandboxIds.push(row.sandbox_id);
      if (!prunedProjects.includes(row.project_id)) {
        prunedProjects.push(row.project_id);
      }
    }
  }

  // Also check any in-memory platform sandboxes that might not have been persisted or were created directly on platform.
  // (A Durable Object platform lists none: each sandbox is its own object, and its DO deletes it a day after expiry.)
  const listed = typeof platformOption === "function" ? [] : await platformOption.listActiveSandboxes();
  for (const worker of listed) {
    if (seenSandboxIds.has(worker.sandboxId)) continue;
    const expMs = Date.parse(worker.expiresAt);
    if (Number.isFinite(expMs) && expMs <= effectiveNowMs) {
      await driverFor(worker.projectId).destroy({
        type: "platform-sandbox",
        sandboxId: worker.sandboxId,
        dispatchNamespace: worker.dispatchNamespace || "px-sandboxes",
        expiresAt: worker.expiresAt,
      });
      await db
        .prepare(
          `UPDATE studio_sandboxes
           SET status = 'expired', destroyed_at = ?
           WHERE sandbox_id = ?`,
        )
        .bind(nowIso, worker.sandboxId)
        .run()
        .catch(() => {});
      prunedSandboxIds.push(worker.sandboxId);
      if (worker.projectId && !prunedProjects.includes(worker.projectId)) {
        prunedProjects.push(worker.projectId);
      }
    }
  }

  return {
    ok: true,
    evaluatedAt: nowIso,
    prunedCount: prunedSandboxIds.length,
    prunedSandboxIds,
    prunedProjects,
  };
}
