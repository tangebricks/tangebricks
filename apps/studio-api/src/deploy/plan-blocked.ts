import type { ProvisionerPlanResult } from "../../../../packages/deploy/src/target.ts";

/** The answer to a deploy or promotion whose plan has a blocker, and what the audit log says of it; null when it has none. */
export function planBlocked(plan: ProvisionerPlanResult, envName: string) {
  const first = plan.blockers[0];
  if (!first) return null;
  const { code, message, remediation } = first;
  const { blockers } = plan;
  return { audit: { envName, code, blockers }, answer: { ok: false, error: { code, message, remediation, blockers }, plan } };
}
