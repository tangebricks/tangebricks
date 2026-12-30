// Issue #218: whether a project has a live production deployment, moved from index.ts.
import type { StudioApiEnv } from "./blueprint-do.ts";
import { listProjectDeployEnvironments } from "./security/token-vault.ts";

/** AD-V8 / AD-S10: true when the project has a live production deployment, so a direct edit would reach production. */
export async function projectHasLiveProduction(env: StudioApiEnv, orgId: string, project: string): Promise<boolean> {
  const environments = await listProjectDeployEnvironments(env.STUDIO_DB, {
    orgId,
    projectId: project,
  });
  return environments.some((e) => e.envName === "production" && e.deployedRev !== null && e.deployedRev !== undefined);
}

/**
 * Story 8.2 (AD-9): whether production is live, for the risk shown on a proposal (display only; the AD-V8 gate calls
 * projectHasLiveProduction itself and is untouched). A failed lookup never fails the request: it is logged and answers
 * null, which a new proposal reads as live (over-marking risk is the safe side) and a read leaves unknown.
 */
export async function liveProductionForDescription(env: StudioApiEnv, orgId: string, project: string): Promise<boolean | null> {
  try {
    return await projectHasLiveProduction(env, orgId, project);
  } catch (error) {
    console.error("live production lookup failed; the proposal risk counts production as live:", error instanceof Error ? error.message : error);
    return null;
  }
}
