// Story 14.45: the names an app's own settings have, which Studio fills in at every deploy (deploy/real-upload.ts). A secret of
// the project can't have one of them. Only these names, never their PX_ prefix: bricks have secrets of their own with it.
import type { ProvisionerPlanResult } from "../../../packages/deploy/src/target.ts";

export const RESERVED_SECRET_NAMES: ReadonlySet<string> = new Set([
  "POC_ACCESS_KEY",
  "PX_TELEMETRY_SECRET",
  "PX_TELEMETRY_WEBHOOK_SECRET",
  "PX_ENVIRONMENT",
  "PX_PROJECT_ID",
  "PX_APP_BASE_URL",
  "GRAPH_RUNNER",
  "DB",
  "ASSETS",
]);

const isReserved = (name: unknown): name is string => typeof name === "string" && RESERVED_SECRET_NAMES.has(name.trim());

/** The 422 answer to a change that gives a secret one of those names; null when none does. Taking one away is always allowed. */
export function reservedNameRefusal(names: Iterable<unknown>) {
  const name = [...names].find(isReserved);
  if (name === undefined) return null;
  const message = `"${name}" is a name Studio sets in every app itself, so a secret can't be saved under it. Use another name.`;
  const issue = { code: "SECRET_NAME_RESERVED", path: "secretName", message, suggestedFix: "Save the secret under another name" };
  return { ok: false as const, status: 422 as const, error: { code: "VALIDATION_FAILED" as const, message, issues: [issue] } };
}

/** The names a list of blueprint operations binds secrets under. */
export const namesBoundBy = (ops: readonly unknown[]): unknown[] =>
  ops.flatMap((op) => {
    const { type, secretName, ref } = (op ?? {}) as { type?: unknown; secretName?: unknown; ref?: unknown };
    return type === "bind_secret_ref" && ref !== null ? [secretName] : [];
  });

/** A project that has such a secret from before is told so by its plan, which stops a deploy before anything is written. */
export function planWithReservedNames(
  plan: ProvisionerPlanResult,
  refs: ReadonlyArray<{ secretName: string; ref: string; targetId: string }>,
): ProvisionerPlanResult {
  const reserved = refs.filter((r) => isReserved(r.secretName));
  if (reserved.length === 0) return plan;
  const which = reserved.map((r) => `${r.secretName} (${r.ref}, used by ${r.targetId})`).join(", ");
  const blocker = {
    code: "SECRET_NAME_RESERVED",
    message: `This project has secrets under names Studio sets in every app itself: ${which}. Nothing is deployed until they are removed.`,
    remediation: "Delete the secret in Connections, which also takes it off what uses it. Then save its value under another name if the app needs it.",
  };
  return { ...plan, blockers: [blocker, ...plan.blockers] };
}
