import { useQuery } from "@tanstack/react-query";
import { StudioApiError, fetchEnvironmentDeployments } from "../api.ts";
import type { EnvironmentDeploymentRecordPayload } from "../api.ts";

// Story 11.1 (AD-7): an environment's deploy history as server state: `GET /api/projects/:project/environments/:env/
// deployments` (newest first), cached per project and environment under `['p', projectId, 'deployments', envName]`.
// The Deploys page's history table reads it. No polling: a deploy outcome frame, a reconnect and the shell's
// environments-updated event (a promote, a rollback) invalidate the project's whole prefix.

export type DeploymentsEnvironment = "preview" | "production";

/** `['p', projectId, 'deployments', envName]`; without an environment, the prefix both share (what a deploy invalidates). */
export function deploymentsKey(projectId: string, envName?: DeploymentsEnvironment) {
  return envName === undefined ? (["p", projectId, "deployments"] as const) : (["p", projectId, "deployments", envName] as const);
}

/** Loads the history; a failure without a code becomes REQUEST_FAILED, so the copy module words it (AD-10). */
async function loadDeployments(
  projectId: string,
  envName: DeploymentsEnvironment,
  orgId: string | undefined,
  signal: AbortSignal,
): Promise<EnvironmentDeploymentRecordPayload[]> {
  try {
    return await fetchEnvironmentDeployments(projectId, envName, orgId, signal);
  } catch (error) {
    if (error instanceof StudioApiError || signal.aborted) throw error;
    throw new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : "Failed to load the deploy history");
  }
}

/** One environment's deploy history, when `enabled`; the request is aborted when nothing reads it any more. */
export function useDeployments(projectId: string | null, envName: DeploymentsEnvironment, options: { orgId?: string | null; enabled?: boolean } = {}) {
  return useQuery({
    queryKey: deploymentsKey(projectId ?? "", envName),
    queryFn: ({ signal }) => loadDeployments(projectId ?? "", envName, options.orgId ?? undefined, signal),
    enabled: Boolean(projectId) && options.enabled !== false,
  });
}
