import { keepPreviousData, useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MutationState } from "@tanstack/react-query";
import { DeployPlanError, StudioApiError, executeEnvironmentDeploy, fetchEnvironmentDeployPlan, promoteEnvironmentDeployment } from "../api.ts";
import type { DeployExecutionResponse, DeployPlanPayload, ShownPlanPayload } from "../api.ts";
import { changedWithoutRecord } from "../copy/errors.ts";
import { ENVIRONMENTS_UPDATED_EVENT } from "./environments.ts";
import { environmentUpgradesKey } from "./upgrades.ts";

// Story 11.3 (AD-7; EXPERIENCE.md Deploys, deploy plan sheet): an environment's deploy plan as server state, `POST
// /api/projects/:project/environments/:env/plan` (a read: a plain plan stores nothing), under `['p', projectId,
// 'deploy-plan', envName]`. The sheet loads it each time it opens and after a fix (a secret added, the sign-in
// switched), never on a timer. The deploy is a mutation: Preview deploys, Production promotes (the legacy plan's
// behaviour: it reuses Preview's build when it can). A refused deploy comes back as the server's answer, not thrown, so
// the sheet can show the plan it carried and ask for an unacknowledged upgrade's acknowledgement.
// Story 11.4: the plan is asked with the acknowledgements given so far (a new key, so an answer to an older plan never
// shows), and the deploy carries its whole request (acknowledgements, the destructive confirm, and the build the plan
// showed), so a sheet opened while it runs follows only a deploy of the same build, and a refusal is sent again as it was.

export type PlanEnvironment = "preview" | "production";

/**
 * `['p', projectId, 'deploy-plan', envName, acks]`; without acknowledgements, `['p', projectId, 'deploy-plan', envName,
 * '']`; without an environment, the prefix all share.
 */
export function deployPlanKey(projectId: string, envName?: PlanEnvironment, acknowledgeUpgrades: readonly string[] = []) {
  return envName === undefined
    ? (["p", projectId, "deploy-plan"] as const)
    : (["p", projectId, "deploy-plan", envName, [...acknowledgeUpgrades].sort().join(",")] as const);
}

/** A plan refusal keeps its code (and an upgrade refusal its details); one without a code becomes REQUEST_FAILED (AD-10). */
async function loadPlan(
  projectId: string,
  envName: PlanEnvironment,
  orgId: string | undefined,
  acknowledgeUpgrades: readonly string[],
): Promise<DeployPlanPayload> {
  let plan: DeployPlanPayload;
  try {
    plan = await fetchEnvironmentDeployPlan(projectId, envName, {
      ...(orgId ? { orgId } : {}),
      ...(acknowledgeUpgrades.length > 0 ? { acknowledgeUpgrades: [...acknowledgeUpgrades] } : {}),
    });
  } catch (error) {
    if (error instanceof DeployPlanError && error.code) throw error;
    if (error instanceof StudioApiError) throw error;
    throw new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : "Failed to load the deploy plan");
  }
  // An answer that isn't a plan (an older or a broken server) is an error, never a plan with parts missing.
  if (!plan || typeof plan !== "object" || !plan.worker || !plan.d1 || !Array.isArray(plan.blockers) || !Array.isArray(plan.secrets)) {
    throw new StudioApiError(0, "REQUEST_FAILED", "The deploy plan answer was incomplete");
  }
  return plan;
}

/** The plan of `envName` with the acknowledgements given so far, loaded fresh whenever a sheet mounts it. */
export function useDeployPlan(
  projectId: string | null,
  envName: PlanEnvironment,
  options: { orgId?: string | null; enabled?: boolean; acknowledgeUpgrades?: readonly string[] } = {},
) {
  const acks = options.acknowledgeUpgrades ?? [];
  return useQuery({
    queryKey: deployPlanKey(projectId ?? "", envName, acks),
    queryFn: () => loadPlan(projectId ?? "", envName, options.orgId ?? undefined, acks),
    enabled: Boolean(projectId) && options.enabled !== false,
    // After an acknowledgement (a new key) the last plan stays on screen until the new one lands; the sheet's Deploy
    // waits while it fetches.
    placeholderData: keepPreviousData,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    retry: false,
  });
}

/**
 * `['p', projectId, 'deploy', envName]`: the deploy (or promote) of one environment in this tab. A sheet closed while it
 * runs leaves it running; a sheet opened again finds it here, shows its progress and starts no second one.
 */
function deployMutationKey(projectId: string, envName: PlanEnvironment) {
  return ["p", projectId, "deploy", envName] as const;
}

/** Whether a deploy of `envName` started in this tab is still running (from this sheet or one closed since). */
export function useDeployInFlight(projectId: string | null, envName: PlanEnvironment): boolean {
  return useIsMutating({ mutationKey: deployMutationKey(projectId ?? "", envName) }) > 0;
}

/** What one deploy sends, kept with it so a sheet opened later can tell which deploy it is and send it again. */
export interface DeployRequest {
  /** The build the plan showed (its next build hash): a sheet follows only a deploy of the build it shows. */
  buildHash: string | null;
  revision: number | null;
  /** What the plan showed, as it came: the server refuses to ship anything else. */
  shown?: ShownPlanPayload | undefined;
  acknowledgeUpgrades?: readonly string[];
  /** The destructive migrations confirmed (every one the plan named), or none. */
  confirmedMigrationNames?: readonly string[];
  /** The timed jobs that start, by id (every one the plan or the refusal named), or none. */
  confirmTimedJobs?: readonly string[];
}

/**
 * The latest deploy of `envName` in this tab, whatever sheet started it: a sheet opened while one runs follows it to its
 * answer (its own mutation observer never sees that one's result).
 */
export function useLatestDeploy(
  projectId: string | null,
  envName: PlanEnvironment,
): MutationState<DeployExecutionResponse, StudioApiError, DeployRequest> | null {
  const states = useMutationState({
    filters: { mutationKey: deployMutationKey(projectId ?? "", envName) },
    select: (mutation) => mutation.state as MutationState<DeployExecutionResponse, StudioApiError, DeployRequest>,
  });
  return states.at(-1) ?? null;
}

/**
 * Deploys (Preview) or promotes (Production) `envName`. On success the deploy-state hooks load again, through the shell's
 * event; that runs even when the sheet that started it has closed.
 */
export function useDeployEnvironment(projectId: string | null, envName: PlanEnvironment, orgId?: string | null) {
  const client = useQueryClient();
  return useMutation<DeployExecutionResponse, StudioApiError, DeployRequest>({
    mutationKey: deployMutationKey(projectId ?? "", envName),
    mutationFn: async (request) => {
      const acks = request.acknowledgeUpgrades ?? [];
      const confirmed = request.confirmedMigrationNames ?? [];
      const body = {
        ...(orgId ? { orgId } : {}),
        ...(request.shown ? { shown: request.shown } : {}),
        ...(acks.length > 0 ? { acknowledgeUpgrades: [...acks] } : {}),
        ...(confirmed.length > 0 ? { confirmDestructive: true, confirmedMigrationNames: [...confirmed] } : {}),
        ...(request.confirmTimedJobs?.length ? { confirmTimedJobs: [...request.confirmTimedJobs] } : {}),
      };
      try {
        return envName === "production"
          ? await promoteEnvironmentDeployment(projectId ?? "", envName, body)
          : await executeEnvironmentDeploy(projectId ?? "", envName, body);
      } catch (error) {
        if (error instanceof StudioApiError) throw error;
        throw new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : "The deploy request didn't reach Studio");
      }
    },
    onSuccess: (result) => {
      if (!result.ok && !changedWithoutRecord(result.error.code)) return;
      window.dispatchEvent(new CustomEvent(ENVIRONMENTS_UPDATED_EVENT));
      if (!projectId) return;
      void client.invalidateQueries({ queryKey: deployPlanKey(projectId) });
      // What is left to upgrade changed with what is live.
      void client.invalidateQueries({ queryKey: environmentUpgradesKey(projectId) });
    },
  });
}
