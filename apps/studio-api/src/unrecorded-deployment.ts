import { HTTPException } from "hono/http-exception";
import type { D1Like } from "@tangebricks/sdk";
import { recordStudioAuditLog } from "./auth.ts";

/**
 * A deploy or rollback that changed the app, but whose environment is no longer the project's (removed, or the project
 * deleted, meanwhile): `write`, the update of its record, changed no row. Its answer is then a 409 that says so, not a
 * success, and no history row is written for it. The audit log keeps what is running.
 */
export async function refuseUnrecordedDeployment(
  db: D1Like,
  write: { meta?: { changes?: number } },
  deployment: {
    orgId: string;
    project: string;
    envName: string;
    author: { type: "human" | "agent"; id: string };
    deployId: string;
    action: string;
    applied: { url: string; versionId: string };
  },
): Promise<void> {
  if (write.meta?.changes !== 0) return;
  const { orgId, project, envName, author, deployId, action, applied } = deployment;
  const error = {
    code: "DEPLOYMENT_NOT_RECORDED",
    message: `The app was changed on Cloudflare (${applied.url}), but Studio has no ${envName} environment for "${project}" any more, so it did not record this. Connect Cloudflare again and deploy, or delete the app in Cloudflare.`,
    deployId,
    workerUrl: applied.url,
  };
  await recordStudioAuditLog(db, {
    orgId,
    projectId: project,
    actorType: author.type,
    actorId: author.id,
    action,
    status: "failed",
    targetRef: `${project}:${envName}`,
    details: { code: error.code, deployId, workerUrl: applied.url, versionId: applied.versionId },
  }).catch(() => {});
  throw new HTTPException(409, { res: Response.json({ ok: false, error }, { status: 409 }) });
}
