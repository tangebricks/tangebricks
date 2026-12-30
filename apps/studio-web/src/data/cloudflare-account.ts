import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import {
  DEFAULT_CLOUDFLARE_TEMPLATE_URL,
  StudioApiError,
  disconnectCloudflareToken,
  fetchCloudflareTokenTemplate,
  postCloudflareFunnelEvent,
  recheckCloudflareToken,
  verifyAndSaveCloudflareToken,
} from "../api.ts";
import { ENVIRONMENTS_UPDATED_EVENT, environmentsKey } from "./environments.ts";

// Story 11.10 (AD-7): the Connections page's Cloudflare account actions. The account itself is the environments answer's
// `activeToken` (`useEnvironments`); a re-check or a disconnect refreshes that answer and sends the shell's
// environments-updated event, so the top bar and every deploy-state hook load again too.

/**
 * Story 11.11: the event that opens the Connect Cloudflare sheet on the Connections page (the shell's "Connect my
 * Cloudflare account" choice sends it after going there). The page asks the role helper before it opens anything.
 */
export const OPEN_CONNECT_CLOUDFLARE_EVENT = "studio:open-cf-wizard";

// Story 13.2: the request also waits, for its project, for a Connections page that mounts after it (the deploy sheet's
// Connect Cloudflare goes there first). It holds until the sheet it opened is closed, so a page whose effects run twice
// (React's StrictMode) still opens the sheet; one no page took within 10 s is dropped, so a later visit to Connections
// doesn't open the sheet by surprise.
const CONNECT_REQUEST_MS = 10_000;
let connectRequest: { at: number; project: string | null; returnTo: string | null } | null = null;

/** `returnTo`: the page the person was on, where a sign-in at Cloudflare brings them back to (story 16.6). */
export function openConnectCloudflare(project: string | null = null, returnTo: string | null = null): void {
  connectRequest = { at: Date.now(), project, returnTo };
  window.dispatchEvent(new CustomEvent(OPEN_CONNECT_CLOUDFLARE_EVENT));
}

/** Whether a request to open the Connect Cloudflare sheet for this project is waiting. */
export function connectCloudflareRequested(project: string | null): boolean {
  if (!connectRequest || Date.now() - connectRequest.at >= CONNECT_REQUEST_MS) return false;
  return connectRequest.project === null || connectRequest.project === project;
}

/** Story 16.6: the page the open sheet was asked for from, when it was another page. */
export function connectCloudflareReturnTo(): string | null {
  return connectRequest?.returnTo ?? null;
}

/** The sheet the request opened has closed: the request is done. */
export function clearConnectCloudflareRequest(): void {
  connectRequest = null;
}

/** A failure without a code becomes REQUEST_FAILED, so the copy module words it (AD-10). */
function asApiError(error: unknown, fallback: string): unknown {
  if (error instanceof StudioApiError) return error;
  return new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : fallback);
}

/** What to do once a connection changed: the environments and the shell's deploy state load again. */
export function useCloudflareChanged(projectId: string | null) {
  const client = useQueryClient();
  return useCallback(() => {
    if (projectId) void client.invalidateQueries({ queryKey: environmentsKey(projectId) });
    window.dispatchEvent(new CustomEvent(ENVIRONMENTS_UPDATED_EVENT));
  }, [client, projectId]);
}

/** Asks Cloudflare again whether the saved token still works. */
export function useRecheckCloudflareToken(projectId: string | null, orgId: string | null) {
  const refresh = useCloudflareChanged(projectId);
  return useMutation({
    mutationFn: async (tokenRef: string) => {
      try {
        return await recheckCloudflareToken(orgId ?? "", tokenRef);
      } catch (error) {
        throw asApiError(error, "The token wasn't checked");
      }
    },
    onSuccess: refresh,
  });
}

/**
 * Story 11.11: the link that opens Cloudflare's token page with Studio's four permissions chosen (no account id in it).
 * The built-in link stands in while it loads or when the answer doesn't come.
 */
export function useCloudflareTemplateUrl(orgId: string | null): string {
  const query = useQuery({
    queryKey: ["o", orgId, "cloudflare-template-url"],
    queryFn: () => fetchCloudflareTokenTemplate(orgId ?? ""),
    enabled: Boolean(orgId),
    staleTime: 5 * 60_000,
    retry: false,
  });
  return query.data?.templateUrl ?? DEFAULT_CLOUDFLARE_TEMPLATE_URL;
}

/** Story 11.11: the onboarding funnel's steps the sheet records (never blocking, never the token). */
export function recordCloudflareFunnelStep(orgId: string | null, projectId: string | null, step: "wizard_opened" | "template_link_clicked"): void {
  if (!orgId) return;
  void postCloudflareFunnelEvent(orgId, { step, ...(projectId ? { projectId } : {}) });
}

export type VerifyCloudflareAnswer = Awaited<ReturnType<typeof verifyAndSaveCloudflareToken>>;

/**
 * Story 11.11: the connect sheet's "Check and connect". Not a react-query mutation on purpose: a mutation keeps its
 * variables (here, the token) in the query client's mutation cache, and the token must never sit in a cache. The token
 * is passed straight to the request and kept nowhere; only the answer (which never holds it) is returned. A working token
 * that only lacks a permission is kept pending on the server (`pendingTokenRef`) for the sheet's Re-check.
 */
export function useVerifyCloudflareToken(projectId: string | null, orgId: string | null) {
  const refresh = useCloudflareChanged(projectId);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const verify = useCallback(
    async (input: { token: string; accountId?: string; replaceTokenRef?: string }): Promise<VerifyCloudflareAnswer | { ok: false; thrown: unknown }> => {
      if (busy.current) return { ok: false, thrown: new StudioApiError(0, "REQUEST_FAILED", "A check is already running") };
      busy.current = true;
      setPending(true);
      try {
        const answer = await verifyAndSaveCloudflareToken(orgId ?? "", {
          token: input.token,
          ...(input.accountId ? { accountId: input.accountId } : {}),
          ...(projectId ? { projectId } : {}),
          ...(input.replaceTokenRef ? { replaceTokenRef: input.replaceTokenRef } : {}),
          keepPending: true,
        });
        if (answer.ok) refresh();
        return answer;
      } catch (error) {
        return { ok: false, thrown: asApiError(error, "The token wasn't checked") };
      } finally {
        busy.current = false;
        setPending(false);
      }
    },
    [orgId, projectId, refresh],
  );
  return { verify, pending };
}

/** Story 11.11: the sheet's Re-check of the token it saved pending: Studio checks the stored token, nothing is sent. */
export function useRecheckPendingCloudflareToken(projectId: string | null, orgId: string | null) {
  const refresh = useCloudflareChanged(projectId);
  return useMutation({
    mutationFn: async ({ tokenRef, replaceTokenRef }: { tokenRef: string; replaceTokenRef?: string }) => {
      try {
        return await recheckCloudflareToken(orgId ?? "", tokenRef, {
          ...(projectId ? { projectId } : {}),
          ...(replaceTokenRef ? { replaceTokenRef } : {}),
        });
      } catch (error) {
        throw asApiError(error, "The token wasn't checked");
      }
    },
    onSuccess: (answer) => {
      if (answer.ok) refresh();
    },
  });
}

/** Story 11.11: a pending token the sheet leaves unfinished is deleted (best effort: the next pending save deletes it too). */
export function discardPendingCloudflareToken(orgId: string | null, tokenRef: string): void {
  void disconnectCloudflareToken(orgId ?? "", tokenRef, { onlyIfPending: true }).catch(() => {});
}

/** Deletes Studio's copy of the token; what is deployed keeps running in the account. */
export function useDisconnectCloudflare(projectId: string | null, orgId: string | null) {
  const refresh = useCloudflareChanged(projectId);
  return useMutation({
    mutationFn: async (tokenRef: string) => {
      try {
        return await disconnectCloudflareToken(orgId ?? "", tokenRef);
      } catch (error) {
        throw asApiError(error, "The account wasn't disconnected");
      }
    },
    onSuccess: refresh,
  });
}
