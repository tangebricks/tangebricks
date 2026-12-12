import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { StudioApiError, deleteProjectConnection, fetchProjectConnections, reauthorizeProjectConnection, startProjectOAuth } from "../api.ts";
import type { ConnectionReauthorizeResult, OAuthStartResult, ProjectConnectionsPayload } from "../api.ts";
import type { StudioConnectionRequest, StudioSecretMetadata } from "../types.ts";
import { connectionsKey, invalidateConnectionQueries, isAppConnection, useTestSecret } from "./secrets.ts";

// Story 11.10 (AD-7): the project's app connections as server state, for the Connections page: `GET /api/projects/
// :project/connections` (every saved connection and the agents' pending connection requests), cached under
// `['p', projectId, 'connections']`. The page shows the connections an OAuth sign-in made (the typed secrets are
// `src/data/secrets.ts`'s) and the pending requests. A connection shows as connected only when this answer lists it:
// starting a sign-in changes nothing here, and "Check again" loads the list again.

export interface AppConnections {
  connections: StudioSecretMetadata[];
  requests: StudioConnectionRequest[];
}

/** A failure without a code becomes REQUEST_FAILED, so the copy module words it (AD-10). */
function asApiError(error: unknown, fallback: string): unknown {
  if (error instanceof StudioApiError) return error;
  return new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : fallback);
}

/** The OAuth connections and the pending requests. */
export function useAppConnections(projectId: string | null) {
  return useQuery({
    queryKey: connectionsKey(projectId ?? ""),
    queryFn: async ({ signal }): Promise<ProjectConnectionsPayload> => {
      try {
        return await fetchProjectConnections(projectId ?? "", signal);
      } catch (error) {
        if (signal.aborted) throw error;
        throw asApiError(error, "Failed to load the connections");
      }
    },
    select: (payload: ProjectConnectionsPayload): AppConnections => ({
      connections: payload.connections.filter(isAppConnection),
      requests: payload.connectionRequests.filter((request) => request.status === "pending"),
    }),
    enabled: Boolean(projectId),
  });
}

/** Starts an app's OAuth sign-in; the answer is where to sign in. Nothing is connected until the list says so. */
export function useStartOAuth(projectId: string | null, orgId: string | null) {
  return useMutation({
    mutationFn: async ({ app, ref }: { app: string; ref?: string }): Promise<OAuthStartResult> => {
      try {
        return await startProjectOAuth(projectId ?? "", app, { ...(ref ? { ref } : {}), ...(orgId ? { orgId } : {}) });
      } catch (error) {
        throw asApiError(error, "The sign-in didn't start");
      }
    },
  });
}

/** Asks for a new sign-in on an OAuth connection; the answer is where to sign in again. */
export function useReauthorizeConnection(projectId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (ref: string): Promise<ConnectionReauthorizeResult> => {
      try {
        return await reauthorizeProjectConnection(projectId ?? "", ref);
      } catch (error) {
        throw asApiError(error, "The sign-in didn't start");
      }
    },
    onSettled: () => {
      if (projectId) invalidateConnectionQueries(client, projectId);
    },
  });
}

/** Tests an app connection; the same call tests a secret. */
export function useTestConnection(projectId: string | null) {
  return useTestSecret(projectId);
}

/** Deletes an app connection. */
export function useDeleteConnection(projectId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (ref: string) => {
      try {
        return await deleteProjectConnection(projectId ?? "", ref);
      } catch (error) {
        throw asApiError(error, "The connection wasn't deleted");
      }
    },
    onSettled: () => {
      if (projectId) invalidateConnectionQueries(client, projectId);
    },
  });
}
