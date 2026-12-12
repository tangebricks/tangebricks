import { useQuery } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { StudioApiError, fetchProjectEnvironments } from "../api.ts";
import { deploymentsKey } from "./deployments.ts";
import { environmentUpgradesKey } from "./upgrades.ts";

// Story 8.8 (AD-7): a project's deploy environments as server state: `GET /api/projects/:project/environments` (preview
// and production with the revision each one runs, the running sandbox's summary, and whether a Cloudflare account is
// connected), cached once per project under `['p', projectId, 'environments']`. One source for the page and the shell:
// Overview reads it with `useEnvironments`, and the shell's top bar loads it through `fetchEnvironments`, which joins a
// load in flight and fills the same cache (review fix 7: one request, not two). No polling: a finished deploy's
// WebSocket frame, a reconnect, and the shell's `studio:environments-updated` event (a promote, a move to your own
// Cloudflare account, a rollback, a sandbox deploy: actions that send no deploy frame) invalidate it.

/** The event the shell and Connections send after a deploy action that changed what an environment runs. */
export const ENVIRONMENTS_UPDATED_EVENT = "studio:environments-updated";

export type EnvironmentsPayload = Awaited<ReturnType<typeof fetchProjectEnvironments>>;

/** How long a loaded environments answer counts as fresh for a page that mounts (invalidation still refreshes it). */
export const ENVIRONMENTS_FRESH_MS = 30_000;

/** `['p', projectId, 'environments']`. */
export function environmentsKey(projectId: string) {
  return ["p", projectId, "environments"] as const;
}

/** Loads the environments; a failure without a code becomes REQUEST_FAILED, so the copy module words it (AD-10). */
async function loadEnvironments(projectId: string, orgId: string | undefined): Promise<EnvironmentsPayload> {
  try {
    const res = await fetchProjectEnvironments(projectId, orgId);
    return { ...res, environments: res.environments ?? [] };
  } catch (error) {
    if (error instanceof StudioApiError) throw error;
    throw new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : "Failed to load the environments");
  }
}

/** The project's environments payload, as the server lists it. */
export function useEnvironments(projectId: string | null, orgId?: string | null) {
  return useQuery({
    queryKey: environmentsKey(projectId ?? ""),
    // Not given react-query's abort signal, unlike the page's other reads (AD-7): the shell awaits this same query through
    // fetchEnvironments for the top bar's revision and upgrades, and a refetch that cancels an aborted request rejects
    // that await, so the top bar would lose them (story 11.1 CI: the env menu showed "Preview" and no upgrades).
    queryFn: () => loadEnvironments(projectId ?? "", orgId ?? undefined),
    enabled: Boolean(projectId),
    // The shell's top bar has just loaded it (and loads it again on every revision): a page that mounts after it reads
    // that answer rather than asking again. Deploy frames and the environments-updated event still refresh it at once.
    staleTime: ENVIRONMENTS_FRESH_MS,
  });
}

/**
 * Loads the environments for a caller outside React Query's hooks (the shell's top bar): through the cache when there is
 * a client (a load in flight is joined, and the answer reaches every `useEnvironments`), straight from the API without.
 */
export function fetchEnvironments(client: QueryClient | null | undefined, projectId: string, orgId?: string | null): Promise<EnvironmentsPayload> {
  if (!client) return loadEnvironments(projectId, orgId ?? undefined);
  return client.fetchQuery({ queryKey: environmentsKey(projectId), queryFn: () => loadEnvironments(projectId, orgId ?? undefined), staleTime: 0 });
}

/**
 * Deploy frames that end a deploy (or start one), and frames with no event at all: a deploy's progress steps change no
 * environment, so they refresh nothing.
 */
export function isDeployOutcomeFrame(frame: { type?: unknown; event?: unknown }): boolean {
  if (frame.type !== "deploy") return false;
  return frame.event !== "step" && frame.event !== "step_started";
}

/**
 * The project WebSocket's frame handler calls this with each frame (useLiveProjectSync). A deploy that finished, failed
 * or started refreshes the environments; a reconnect (`connected`) refreshes them once, joining a load in flight.
 */
export function invalidateEnvironmentsOnFrame(client: QueryClient | null | undefined, projectId: string, frame: unknown): void {
  if (!client || !projectId || typeof frame !== "object" || frame === null) return;
  const typed = frame as { type?: unknown; event?: unknown };
  if (isDeployOutcomeFrame(typed)) {
    void client.invalidateQueries({ queryKey: environmentsKey(projectId) });
    // Story 10.5: what an environment runs changed, so the upgrades waiting there did too.
    void client.invalidateQueries({ queryKey: environmentUpgradesKey(projectId) });
    // Story 11.1: and the deploy history gained a row.
    void client.invalidateQueries({ queryKey: deploymentsKey(projectId) });
  } else if (typed.type === "connected" && client.getQueryData(environmentsKey(projectId)) !== undefined) {
    void client.invalidateQueries({ queryKey: environmentsKey(projectId) }, { cancelRefetch: false });
    void client.invalidateQueries({ queryKey: environmentUpgradesKey(projectId) }, { cancelRefetch: false });
    void client.invalidateQueries({ queryKey: deploymentsKey(projectId) }, { cancelRefetch: false });
  }
}
