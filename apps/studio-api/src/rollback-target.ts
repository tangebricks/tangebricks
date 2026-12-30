// Story 13.4 (honest statuses): a rollback returns an environment to a deploy that worked. The caller names the target
// (Studio's Deploys page, or an MCP agent's `rollbackTo`), so the route checks it here: a target whose recorded status
// is not a success (failed, cancelled, timed out, still running, or a word Studio does not know) is refused before
// anything is planned, and "the live deploy" a rollback starts from is the newest one that succeeded.

// No runtime imports: Studio's web tests read DEPLOY_AUDIT_STATUSES from here.
import type { D1Like } from "@tangebricks/sdk";
import type { StudioAuditLogInput } from "./auth.ts";

/** The only deployment status a rollback may return to, and the only one that can be live. */
export const SUCCEEDED_DEPLOYMENT_STATUS = "succeeded";

/**
 * Every status the audit log records for an `environment.deploy`, `environment.promote` or `environment.rollback`, the
 * entries Studio's History shows as deploys. Studio's status table (studio-web pages/_shared/status-map.ts) has a row for
 * each, and its test checks this list against the statuses index.ts writes, so a new one cannot read as "unknown".
 */
export const DEPLOY_AUDIT_STATUSES = [SUCCEEDED_DEPLOYMENT_STATUS, "failed", "forbidden", "validation_failed"] as const;

/** The refusal for a rollback target that did not succeed, or null when it may be rolled back to. */
export function rollbackTargetRefusal(target: { deploy_id: string; env_name: string; status: string }): {
  code: "ROLLBACK_TARGET_NOT_SUCCEEDED";
  message: string;
  remediation: string;
} | null {
  if (target.status === SUCCEEDED_DEPLOYMENT_STATUS) return null;
  return {
    code: "ROLLBACK_TARGET_NOT_SUCCEEDED",
    message: `Deployment "${target.deploy_id}" of ${target.env_name} did not succeed (its status is "${target.status || "unknown"}"), so there is nothing to go back to; nothing was changed.`,
    remediation: `Roll ${target.env_name} back to one of its deployments that succeeded (GET .../environments/${target.env_name}/deployments).`,
  };
}

/**
 * Refuses a rollback target that did not succeed, recording the refusal in the audit log as `validation_failed`, as every
 * other refused rollback is; null when the target may be rolled back to.
 */
export async function refuseRollbackTargetIfNotSucceeded(
  target: { deploy_id: string; env_name: string; status: string },
  audit: { orgId: string; projectId: string; actorType: "human" | "agent"; actorId: string },
  record: (entry: StudioAuditLogInput) => Promise<void>,
): Promise<ReturnType<typeof rollbackTargetRefusal>> {
  const refusal = rollbackTargetRefusal(target);
  if (!refusal) return null;
  await record({
    ...audit,
    action: "environment.rollback",
    status: "validation_failed",
    targetRef: `${audit.projectId}:${target.env_name}`,
    details: { envName: target.env_name, targetDeploymentId: target.deploy_id, code: refusal.code },
  });
  return refusal;
}

/**
 * Right before a rollback changes the code: why it stops, or null while the deployment it was reviewed against is still
 * the live one. A deploy that landed since would otherwise be undone without anyone having seen it in the review.
 */
export async function liveDeploymentChanged(
  db: D1Like,
  at: { project: string; orgId: string; envName: string },
  reviewed: string | null,
): Promise<string | null> {
  const live = await db
    .prepare(
      `SELECT deploy_id FROM deployments
       WHERE project_id = ? AND env_name = ? AND org_id = ? AND status = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .bind(at.project, at.envName, at.orgId, SUCCEEDED_DEPLOYMENT_STATUS)
    .first<{ deploy_id: string }>();
  if ((live?.deploy_id ?? null) === reviewed) return null;
  return `A newer deployment of ${at.envName} (${live?.deploy_id ?? "none"}) went live while this rollback was starting. Nothing was changed; review the rollback again.`;
}
