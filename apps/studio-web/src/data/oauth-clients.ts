import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { StudioApiError, connectionsError, studioFetch } from "../api.ts";

// Story 14.41: the organization's OAuth clients as server state: which apps have one, and the callback address to register
// for each. No answer holds a secret, and a client id comes only to an owner or admin.

export interface OAuthClientApp {
  app: string;
  configured: boolean;
  callbackUrl: string;
  clientId?: string;
}
export interface OAuthClients {
  canManage: boolean;
  apps: OAuthClientApp[];
}

const oauthClientsKey = (orgId: string) => ["o", orgId, "oauth-clients"] as const;

async function request<T>(orgId: string, path: string, init: RequestInit, fallback: string): Promise<T> {
  let res: Response;
  try {
    res = await studioFetch(`/api/orgs/${encodeURIComponent(orgId)}/oauth-clients${path}`, { credentials: "include", ...init });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new StudioApiError(0, "REQUEST_FAILED", fallback);
  }
  if (!res.ok) throw await connectionsError(res, fallback);
  return (await res.json()) as T;
}

export function useOAuthClients(orgId: string | null) {
  return useQuery({
    queryKey: oauthClientsKey(orgId ?? ""),
    queryFn: ({ signal }) => request<OAuthClients>(orgId ?? "", "", { signal }, "Failed to load the apps"),
    enabled: Boolean(orgId),
  });
}

export function useSaveOAuthClient(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    // The secret is not kept in the cache once the request has ended.
    gcTime: 0,
    mutationFn: ({ app, clientId, clientSecret }: { app: string; clientId: string; clientSecret: string }) =>
      request<unknown>(
        orgId ?? "",
        `/${encodeURIComponent(app)}`,
        { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId, clientSecret }) },
        "The client wasn't saved",
      ),
    onSettled: () => client.invalidateQueries({ queryKey: oauthClientsKey(orgId ?? "") }),
  });
}

export function useDeleteOAuthClient(orgId: string | null) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (app: string) => request<unknown>(orgId ?? "", `/${encodeURIComponent(app)}`, { method: "DELETE" }, "The client wasn't deleted"),
    onSettled: () => client.invalidateQueries({ queryKey: oauthClientsKey(orgId ?? "") }),
  });
}
