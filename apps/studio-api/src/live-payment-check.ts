// Story 14.40, 14.15: the one check for live payment keys, for what is saved, what a sandbox gets and what a run gets.
import type { D1Like } from "@tangebricks/sdk";
import { SANDBOX_DEPLOY_RUNNING_MS } from "./sandbox-deploy-guard.ts";
import { normalScope } from "./secret-scope.ts";
import { isLivePaymentCredential } from "../../../packages/deploy/src/target.ts";

/** Every text in a credential, field names included, each checked by itself: a key is recognised by how its own text begins. */
export function textsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.entries(value).flatMap(([field, inner]) => [field, ...textsIn(inner)]) : [];
}

/** What the refusal of a live payment key says when one of these texts is one, else null. `name` says whose they are. */
export function livePaymentKeyIn(name: string, texts: readonly string[]): string | null {
  const found = texts.map((text) => isLivePaymentCredential(name, text)).find((check) => check.blocked);
  return found ? (found.reason ?? "Live payment credentials (sk_live_*, Cashfree production keys) are blocked in hosted sandboxes.") : null;
}

/** What to do about one that is saved, or being saved. */
export const FOR_PRODUCTION_ONLY = "Or save it for production only: then nothing outside production gets it.";

/** The refusal of a run on the sandbox's data or in the test store. */
export const liveKeyInRun = (reason: string): Response =>
  Response.json({ error: { code: "SANDBOX_LIVE_PAYMENTS_BLOCKED", message: `${reason} Nothing was run.` } }, { status: 403 });

/** Why a run can't use the `secrets` and `connections` its request brings: null for a production run, and without a live key. */
export function liveKeyInRequest(targetEnv: string, body: Record<string, unknown>): string | null {
  if (targetEnv === "production") return null;
  for (const given of [body.secrets, body.connections]) {
    if (typeof given !== "object" || given === null) continue;
    for (const [name, value] of Object.entries(given)) {
      const app = (value as { app?: unknown } | null)?.app;
      const label = typeof app === "string" ? `${name}:${app}` : name;
      // The refusal names what it found, so a key that stands in for a name is not one.
      const live = livePaymentKeyIn("the request", [name, label]) ?? livePaymentKeyIn(label, textsIn(value));
      if (live) return live;
    }
  }
  return null;
}

/**
 * Why these credentials can't be saved: a live payment key, while the project has an active sandbox or one is being deployed
 * (that deploy may have checked the stored keys already), or for a connection saved for the sandbox. Null when they can.
 *
 * One saved for production only can always be saved (story 14.15), because nothing else gets it: a sandbox deploy and a run in
 * Studio take secrets by `secretServes` and connections that are not production's. Its environment can change only by saving
 * the ref again, which needs the value, so it comes through here with its new environment (secret-writes.ts).
 */
export async function livePaymentRefusal(
  db: D1Like,
  project: string,
  write: { ref: string; app: string; label: string; envScope: string; credentials: Record<string, unknown> },
  value = "",
): Promise<{ error: { code: "SANDBOX_LIVE_PAYMENTS_BLOCKED"; message: string } } | null> {
  if (normalScope(write.envScope) === "production") return null;
  if (normalScope(write.envScope) !== "sandbox") {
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
  const live = livePaymentKeyIn(`${write.ref}:${write.app}:${write.label}`, [value, ...textsIn(write.credentials)]);
  return live ? { error: { code: "SANDBOX_LIVE_PAYMENTS_BLOCKED", message: `${live} ${FOR_PRODUCTION_ONLY}` } } : null;
}
