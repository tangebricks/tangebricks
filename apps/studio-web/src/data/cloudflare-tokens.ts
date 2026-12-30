import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { StudioApiError, fetchOrgCloudflareTokens, recheckCloudflareToken } from "../api.ts";
import type { CloudflareTokenMetadataSummary } from "../api.ts";

// Story 11.3 (AD-7; epic decision 2026-12-09, 'Token permissions 4/4' is replaced): the organization's saved Cloudflare
// deploy tokens as server state, `GET /api/orgs/:orgId/cloudflare-tokens`, under `['o', orgId, 'cloudflare-tokens']`.
// The deploy plan sheet's token line reads each token's last real check (`lastVerifiedAt`, `status`) from here, and
// Re-check asks Cloudflare again (`POST .../:tokenRef/recheck`), then reloads the list. Nothing is polled.

/** `['o', orgId, 'cloudflare-tokens']`. */
function cloudflareTokensKey(orgId: string) {
  return ["o", orgId, "cloudflare-tokens"] as const;
}

/** A failure without a code becomes REQUEST_FAILED, so the copy module words it (AD-10). */
function coded(error: unknown, fallback: string): unknown {
  if (error instanceof StudioApiError) return error;
  return new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : fallback);
}

type CloudflareConnections = Awaited<ReturnType<typeof fetchOrgCloudflareTokens>>;
const tokensOf = (data: CloudflareConnections): CloudflareTokenMetadataSummary[] => data.tokens;
const signInOf = (data: CloudflareConnections): boolean => data.signIn;

/** The organization's saved deploy tokens, when `enabled`. */
export function useCloudflareTokens(orgId: string | null | undefined, enabled = true) {
  return useCloudflareConnections(orgId, enabled, tokensOf);
}

/** Story 16.6: whether this Studio offers to connect Cloudflare by signing in there. */
export function useCloudflareSignInOffered(orgId: string | null | undefined, enabled = true) {
  return useCloudflareConnections(orgId, enabled, signInOf);
}

function useCloudflareConnections<T>(orgId: string | null | undefined, enabled: boolean, select: (data: CloudflareConnections) => T) {
  return useQuery({
    queryKey: cloudflareTokensKey(orgId ?? ""),
    select,
    queryFn: async (): Promise<CloudflareConnections> => {
      try {
        return await fetchOrgCloudflareTokens(orgId ?? "");
      } catch (error) {
        throw coded(error, "Failed to load the Cloudflare tokens");
      }
    },
    enabled: Boolean(orgId) && enabled,
    retry: false,
  });
}

/** Re-checks one token with Cloudflare; the list loads again either way (a failed check changes the token's status). */
export function useRecheckCloudflareToken(orgId: string | null | undefined) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (tokenRef: string) => {
      try {
        return await recheckCloudflareToken(orgId ?? "", tokenRef);
      } catch (error) {
        throw coded(error, "Failed to re-check the Cloudflare token");
      }
    },
    onSettled: () => {
      if (orgId) void client.invalidateQueries({ queryKey: cloudflareTokensKey(orgId) });
    },
  });
}
