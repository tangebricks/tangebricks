// Story 13.4 (honest statuses): a rollback returns an environment to a deploy that worked. The caller names the target
// (Studio's Deploys page, or an MCP agent's `rollbackTo`), so the route checks it here: a target whose recorded status
// is not a success (failed, cancelled, timed out, still running, or a word Studio does not know) is refused before
// anything is planned, and "the live deploy" a rollback starts from is the newest one that succeeded.

/** The only deployment status a rollback may return to, and the only one that can be live. */
export const SUCCEEDED_DEPLOYMENT_STATUS = "succeeded";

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
