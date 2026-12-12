import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  StudioApiError,
  createConnectedProject,
  deleteConnectedProject,
  fetchConnectedProjectOverview,
  fetchConnectedProjects,
  saveAnalyticsToken,
  updateConnectedProjectSecrets,
} from "../api.ts";
import type { CloudflareTokenMetadataSummary, ConnectedProjectSummary, ConnectedProjectWindow } from "../api.ts";

// Story 11.19 (AD-7; story 2.14 behaviour): the organization's connected apps as server state, under
// `['o', orgId, 'connected']`, and one app's overview (status, traffic, timeline) under
// `['o', orgId, 'connected', id, 'overview', window]`, refetched at most once a minute while the page is visible.
//
// The writes that carry a secret (connecting an app with its status key, saving an analytics token, replacing a key)
// do not go through react-query: a mutation keeps its variables in the client's mutation cache, and a secret must live
// only in the sheet that holds it. They are plain requests with their own pending and error state; on success the
// lists that changed load again. Only their answers, which hold hints and references, never the secret, are kept.

/** No auto-polling faster than this; the owner refreshes by hand. */
const OVERVIEW_REFETCH_MS = 60_000;

function connectedKey(orgId: string) {
  return ["o", orgId, "connected"] as const;
}

function overviewKey(orgId: string, id: string, window: ConnectedProjectWindow) {
  return ["o", orgId, "connected", id, "overview", window] as const;
}

/** The Cloudflare tokens list (data/cloudflare-tokens.ts). */
function cloudflareTokensKey(orgId: string) {
  return ["o", orgId, "cloudflare-tokens"] as const;
}

/** A failure without a code (the request never reached Studio) becomes REQUEST_FAILED, so copy words it (AD-10). */
function coded(error: unknown, fallback: string): StudioApiError {
  if (error instanceof StudioApiError) return error;
  return new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : fallback);
}

export function useConnectedApps(orgId: string | null) {
  return useQuery({
    queryKey: connectedKey(orgId ?? ""),
    queryFn: async () => {
      try {
        return await fetchConnectedProjects(orgId ?? "");
      } catch (error) {
        throw coded(error, "Failed to load connected apps");
      }
    },
    enabled: Boolean(orgId),
    retry: false,
  });
}

/** One app's overview in a window; only for those who may see it (`can('manage_connections')`). */
export function useConnectedOverview(orgId: string | null, id: string | null, window: ConnectedProjectWindow, enabled: boolean) {
  return useQuery({
    queryKey: overviewKey(orgId ?? "", id ?? "", window),
    queryFn: async () => {
      try {
        return await fetchConnectedProjectOverview(orgId ?? "", id ?? "", window);
      } catch (error) {
        throw coded(error, "Failed to load the overview");
      }
    },
    enabled: enabled && Boolean(orgId) && Boolean(id),
    retry: false,
    refetchInterval: OVERVIEW_REFETCH_MS,
    refetchIntervalInBackground: false,
  });
}

/** Removes an app (no secret in the request); the list loads again. */
export function useRemoveConnectedApp(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      try {
        await deleteConnectedProject(orgId ?? "", id);
      } catch (error) {
        throw coded(error, "Failed to remove the app");
      }
    },
    onSettled: () => {
      if (orgId) void client.invalidateQueries({ queryKey: connectedKey(orgId), exact: true });
    },
  });
}

/** A request that carries a secret: pending and error live in the sheet's component, never in the query client. */
function useSecretRequest<Input, Output>(run: (input: Input) => Promise<Output>, fallback: string) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<StudioApiError | null>(null);
  const send = async (input: Input): Promise<Output | null> => {
    setPending(true);
    setError(null);
    try {
      return await run(input);
    } catch (caught) {
      setError(coded(caught, fallback));
      return null;
    } finally {
      setPending(false);
    }
  };
  return { send, pending, error, clearError: () => setError(null) };
}

/** Connects an app with its status key; the list loads again. */
export function useConnectApp(orgId: string) {
  const client = useQueryClient();
  return useSecretRequest(async (body: { name: string; baseUrl: string; statusKey: string; tokenRef: string; dataset: string }) => {
    const app = await createConnectedProject(orgId, body);
    await client.invalidateQueries({ queryKey: connectedKey(orgId), exact: true });
    return app;
  }, "Failed to connect the app");
}

/** Saves a least-privilege analytics token (the plain token route: no verify-and-save, no deploy environment). */
export function useSaveAnalyticsToken(orgId: string) {
  const client = useQueryClient();
  return useSecretRequest(async (body: { accountId: string; accountName?: string; token: string }): Promise<CloudflareTokenMetadataSummary> => {
    const saved = await saveAnalyticsToken(orgId, body);
    await client.invalidateQueries({ queryKey: cloudflareTokensKey(orgId) });
    return saved;
  }, "Failed to save the token");
}

/** Replaces an app's status key and/or its token in place; the list and that app's overview load again. */
export function useReplaceAppSecrets(orgId: string, id: string) {
  const client = useQueryClient();
  return useSecretRequest(async (body: { statusKey?: string; tokenRef?: string }): Promise<ConnectedProjectSummary> => {
    const updated = await updateConnectedProjectSecrets(orgId, id, body);
    await Promise.all([
      client.invalidateQueries({ queryKey: connectedKey(orgId), exact: true }),
      client.invalidateQueries({ queryKey: ["o", orgId, "connected", id, "overview"] }),
    ]);
    return updated;
  }, "Failed to replace the key or token");
}
