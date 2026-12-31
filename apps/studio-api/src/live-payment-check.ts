// Story 14.40: one check for every route that saves a connection's credentials.
import type { D1Like } from "@tangebricks/sdk";
import { SANDBOX_DEPLOY_RUNNING_MS } from "./sandbox-deploy-guard.ts";
import { isLivePaymentCredential } from "../../../packages/deploy/src/target.ts";

/** Every text in a credential, field names included, each checked by itself: a key is recognised by how its own text begins. */
export function textsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.entries(value).flatMap(([field, inner]) => [field, ...textsIn(inner)]) : [];
}

/**
 * Why these credentials can't be saved: a live payment key, while the project has an active sandbox or one is being deployed
 * (that deploy may have checked the stored keys already), or for a connection saved for the sandbox. Null when they can.
 */
export async function livePaymentRefusal(
  db: D1Like,
  project: string,
  write: { ref: string; app: string; label: string; envScope: string; credentials: Record<string, unknown> },
  value = "",
): Promise<{ error: { code: "SANDBOX_LIVE_PAYMENTS_BLOCKED"; message: string } } | null> {
  if (write.envScope !== "sandbox") {
    const active = await db
      .prepare(
        `SELECT sandbox_id FROM studio_sandboxes WHERE project_id = ?1 AND status = 'active'
         UNION ALL SELECT sandbox_id FROM sandbox_deploys
         WHERE project_id = ?1 AND status = 'running' AND deploy_id LIKE 'sbxdep\\_%' ESCAPE '\\' AND started_at > ?2 LIMIT 1`,
      )
      .bind(project, new Date(Date.now() - SANDBOX_DEPLOY_RUNNING_MS).toISOString())
      .first<{ sandbox_id: string }>();
    if (!active) return null;
  }
  const name = `${write.ref}:${write.app}:${write.label}`;
  const check = [value, ...textsIn(write.credentials)].map((text) => isLivePaymentCredential(name, text)).find((found) => found.blocked);
  if (!check) return null;
  return {
    error: {
      code: "SANDBOX_LIVE_PAYMENTS_BLOCKED",
      message: check.reason ?? "Live payment credentials (sk_live_*, Cashfree production keys) are blocked in hosted sandboxes.",
    },
  };
}
