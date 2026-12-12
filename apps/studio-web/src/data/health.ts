import { useQuery } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { StudioApiError, fetchEnvironmentHealth } from "../api.ts";
import type { EnvironmentHealthPayload } from "../api.ts";
import { ENVIRONMENTS_FRESH_MS } from "./environments.ts";

// Story 11.6 (AD-7): an environment's health summary as server state: `GET /api/projects/:project/environments/:env/
// health?window=` (requests, server errors, latency, workflow runs, queues, the database, and whether Cloudflare's
// analytics are in the numbers). One module for the resource: the Deploys cards read the last 24 hours (story 11.1), the
// Monitor page's health cards the window in its URL. The key sits under the environments key, so whatever refreshes the
// environments (a deploy frame, a reconnect, the environments-updated event) refreshes their health too. No polling.

/** The environments with a health summary (the sandbox has none of its own). */
export type HealthEnvironment = "preview" | "production";

/** The windows Studio reads a summary over. */
export type HealthWindow = "24h" | "7d";

/** `['p', projectId, 'environments', envName, 'health', window]`. */
function environmentHealthKey(projectId: string, envName: HealthEnvironment, window: HealthWindow) {
  return ["p", projectId, "environments", envName, "health", window] as const;
}

/** Story 11.7: marks every health summary of the project stale (a run ended, so its run counts changed). */
export function invalidateEnvironmentHealth(client: QueryClient, projectId: string): void {
  void client.invalidateQueries({
    predicate: (query) => {
      const key = query.queryKey;
      return key[0] === "p" && key[1] === projectId && key[2] === "environments" && key[4] === "health";
    },
  });
}

/**
 * One environment's health over `window`, when `enabled` (an environment that runs nothing has no health to ask for).
 * The request is aborted when nothing reads it any more; a failure without a code becomes REQUEST_FAILED (AD-10).
 */
export function useEnvironmentHealth(
  projectId: string | null,
  envName: HealthEnvironment,
  window: HealthWindow,
  options: { orgId?: string | null; enabled?: boolean } = {},
) {
  return useQuery<EnvironmentHealthPayload>({
    queryKey: environmentHealthKey(projectId ?? "", envName, window),
    queryFn: async ({ signal }) => {
      try {
        return await fetchEnvironmentHealth(projectId ?? "", envName, window, options.orgId ?? undefined, signal);
      } catch (error) {
        if (error instanceof StudioApiError || signal.aborted) throw error;
        throw new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : "Failed to load the environment's health");
      }
    },
    enabled: Boolean(projectId) && options.enabled !== false,
    staleTime: ENVIRONMENTS_FRESH_MS,
    retry: false,
  });
}
