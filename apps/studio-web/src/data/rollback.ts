import { keepPreviousData, useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MutationState } from "@tanstack/react-query";
import { StudioApiError, rollbackProjectEnvironment } from "../api.ts";
import type { RollbackExecutionResponse } from "../api.ts";
import { deploymentsKey } from "./deployments.ts";
import { changedWithoutRecord } from "../copy/errors.ts";
import { ENVIRONMENTS_UPDATED_EVENT } from "./environments.ts";

// Story 11.5 (AD-7; EXPERIENCE.md Deploys, rollback sheet): a rollback's dry run as server state, `POST /api/projects/
// :project/environments/:env/rollback` with `dryRun: true` (it changes nothing), under `['p', projectId,
// 'rollback-dry-run', envName, targetDeployId, acknowledgements]`. The sheet loads it each time it opens, and again
// after an acknowledgement (a new key, so an answer to an older dry run never shows). A refusal comes back as the
// server's answer, not thrown: it carries the plan and the data review the sheet still shows. The rollback itself is a
// mutation keyed per environment, so a sheet closed while it runs and opened again finds it and starts no second one.

export type RollbackEnvironment = "preview" | "production";

export type RollbackAnswer = RollbackExecutionResponse;

/** `['p', projectId, 'rollback-dry-run', envName, target, acks]`. */
function dryRunKey(projectId: string, envName: RollbackEnvironment, targetDeployId: string, acknowledgeUpgrades: readonly string[]) {
  return ["p", projectId, "rollback-dry-run", envName, targetDeployId, acknowledgeUpgrades.join(",")] as const;
}

/** A request that never reached an answer becomes REQUEST_FAILED, so the copy module words it (AD-10). */
function asStudioError(error: unknown, fallback: string): StudioApiError {
  if (error instanceof StudioApiError) return error;
  return new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : fallback);
}

/** The dry run of rolling `envName` back to `targetDeployId`, with the acknowledgements given so far. */
export function useRollbackDryRun(
  projectId: string | null,
  envName: RollbackEnvironment,
  targetDeployId: string | null,
  options: { orgId?: string | null; acknowledgeUpgrades?: readonly string[]; enabled?: boolean } = {},
) {
  const acks = options.acknowledgeUpgrades ?? [];
  return useQuery<RollbackAnswer>({
    queryKey: dryRunKey(projectId ?? "", envName, targetDeployId ?? "", acks),
    queryFn: async () => {
      try {
        return await rollbackProjectEnvironment(projectId ?? "", envName, {
          targetDeploymentId: targetDeployId ?? "",
          dryRun: true,
          ...(options.orgId ? { orgId: options.orgId } : {}),
          ...(acks.length > 0 ? { acknowledgeUpgrades: [...acks] } : {}),
        });
      } catch (error) {
        throw asStudioError(error, "Failed to load the rollback's dry run");
      }
    },
    enabled: Boolean(projectId) && Boolean(targetDeployId) && options.enabled !== false,
    // After an acknowledgement (a new key) the last answer stays on screen until the new one lands; the sheet treats
    // the confirm as waiting while it fetches.
    placeholderData: keepPreviousData,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    retry: false,
  });
}

/** `['p', projectId, 'rollback', envName]`: the rollback of one environment in this tab. */
function rollbackMutationKey(projectId: string, envName: RollbackEnvironment) {
  return ["p", projectId, "rollback", envName] as const;
}

/** Whether a rollback of `envName` started in this tab is still running (from this sheet or one closed since). */
export function useRollbackInFlight(projectId: string | null, envName: RollbackEnvironment): boolean {
  return useIsMutating({ mutationKey: rollbackMutationKey(projectId ?? "", envName) }) > 0;
}

/**
 * The latest rollback of `envName` in this tab, whatever sheet started it: a sheet opened while one runs follows it to
 * its answer (its own mutation observer never sees that one's result).
 */
export function useLatestRollback(
  projectId: string | null,
  envName: RollbackEnvironment,
): MutationState<RollbackAnswer, StudioApiError, RollbackRequest> | null {
  const states = useMutationState({
    filters: { mutationKey: rollbackMutationKey(projectId ?? "", envName) },
    select: (mutation) => mutation.state as MutationState<RollbackAnswer, StudioApiError, RollbackRequest>,
  });
  return states.at(-1) ?? null;
}

export interface RollbackRequest {
  targetDeployId: string;
  /** The target as people know it ("v1 (r1)"), so a sheet opened on another target can name the one running. */
  targetLabel?: string;
  /** The deploy the dry run showed as live: a newer one live now is refused (409 ROLLBACK_LIVE_CHANGED). */
  expectedCurrentDeploymentId?: string | null;
  /** The typed environment name: sent as the data-loss confirmation, and asks for the data restore. */
  restoreDataConfirmation?: string;
  acknowledgeUpgrades?: readonly string[];
  /** The timed jobs that start, by id. */
  confirmTimedJobs?: readonly string[];
}

/**
 * Rolls `envName` back. On success the deploy-state hooks load again, through the shell's event (the cards) and the
 * deployments prefix (the history); that runs even when the sheet that started it has closed.
 */
export function useRollbackEnvironment(projectId: string | null, envName: RollbackEnvironment, orgId?: string | null) {
  const client = useQueryClient();
  return useMutation<RollbackAnswer, StudioApiError, RollbackRequest>({
    mutationKey: rollbackMutationKey(projectId ?? "", envName),
    mutationFn: async (request) => {
      try {
        return await rollbackProjectEnvironment(projectId ?? "", envName, {
          targetDeploymentId: request.targetDeployId,
          ...(request.restoreDataConfirmation !== undefined ? { restoreData: true, confirmDataLoss: request.restoreDataConfirmation } : {}),
          ...(orgId ? { orgId } : {}),
          ...(request.acknowledgeUpgrades && request.acknowledgeUpgrades.length > 0 ? { acknowledgeUpgrades: [...request.acknowledgeUpgrades] } : {}),
          ...(request.confirmTimedJobs?.length ? { confirmTimedJobs: [...request.confirmTimedJobs] } : {}),
          ...(request.expectedCurrentDeploymentId !== undefined ? { expectedCurrentDeploymentId: request.expectedCurrentDeploymentId } : {}),
        });
      } catch (error) {
        throw asStudioError(error, "The rollback request didn't reach Studio");
      }
    },
    onSuccess: (result) => {
      if (!projectId) return;
      // Another deploy went live since the dry run: the dry runs of this environment are stale and load again.
      if (!result.ok && result.error.code === "ROLLBACK_LIVE_CHANGED") {
        void client.invalidateQueries({ queryKey: ["p", projectId, "rollback-dry-run", envName] });
        return;
      }
      // A rollback, or one whose code went back while its data restore failed or is unknown: what is live changed.
      if (!result.ok && result.error.codeRolledBack !== true && !changedWithoutRecord(result.error.code)) return;
      window.dispatchEvent(new CustomEvent(ENVIRONMENTS_UPDATED_EVENT));
      void client.invalidateQueries({ queryKey: deploymentsKey(projectId) });
    },
  });
}
