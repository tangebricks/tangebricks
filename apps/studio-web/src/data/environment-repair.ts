import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { StudioApiError, fetchEnvironmentRepair, repairEnvironments } from "../api.ts";
import type { EnvironmentRepairReview } from "../api.ts";
import { ENVIRONMENTS_UPDATED_EVENT, environmentsKey } from "./environments.ts";

// Story 14.30 (AD-7): the repair of saved deploy settings that are recorded under another organization. `GET
// /api/projects/:project/environment-repair` says what it removes and what stays; POST does it, for exactly the
// environments that answer named. The review is asked for each time it opens, so a person never confirms an old one.

function asApiError(error: unknown, fallback: string): unknown {
  if (error instanceof StudioApiError) return error;
  return new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : fallback);
}

/** What the repair would remove, while `open`. */
export function useEnvironmentRepair(projectId: string | null, open: boolean) {
  return useQuery({
    queryKey: ["p", projectId ?? "", "environment-repair"],
    queryFn: async ({ signal }): Promise<EnvironmentRepairReview> => {
      try {
        return await fetchEnvironmentRepair(projectId ?? "", signal);
      } catch (error) {
        throw asApiError(error, "Failed to load what the repair removes");
      }
    },
    enabled: Boolean(projectId) && open,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
}

/** Removes the reviewed settings. The review loads again when it is refused, and the environments either way. */
export function useRepairEnvironments(projectId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (review: EnvironmentRepairReview) => {
      try {
        return await repairEnvironments(projectId ?? "", review.environments);
      } catch (error) {
        throw asApiError(error, "The settings weren't removed");
      }
    },
    onError: () => void client.invalidateQueries({ queryKey: ["p", projectId ?? "", "environment-repair"] }),
    onSettled: () => {
      if (projectId) void client.invalidateQueries({ queryKey: environmentsKey(projectId) });
      window.dispatchEvent(new CustomEvent(ENVIRONMENTS_UPDATED_EVENT));
    },
  });
}
