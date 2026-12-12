import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { StudioApiError, fetchEnvironmentLogs } from "../api.ts";
import type { StructuredLogEntryPayload } from "../api.ts";
import type { MonitorLogsFilters } from "../navigation.ts";

// Story 11.8 (AD-7; EXPERIENCE.md Monitor): an environment's stored logs as server state, for Monitor's Logs tab:
// `GET /api/projects/:project/environments/:env/logs` with the tab's filters (the server filters and scrubs secrets to
// [REDACTED]). Cached under `['p', projectId, 'logs', env, ...filters]`. No polling: a log frame on the project's
// socket marks the project's logs stale (`invalidateLogsOnFrame`), and what is on screen loads again.

/** How many lines one load asks for (the newest). */
const LOGS_LIMIT = 200;

/** `['p', projectId, 'logs']`: every cached logs list of the project. */
function logsKey(projectId: string) {
  return ["p", projectId, "logs"] as const;
}

function filteredLogsKey(projectId: string, env: "preview" | "production", filters: MonitorLogsFilters) {
  return [
    ...logsKey(projectId),
    env,
    filters.level,
    filters.workspaceId,
    filters.brickId,
    filters.workflowId,
    filters.runId,
    filters.nodeId,
    filters.q,
  ] as const;
}

/** One load: the newest lines the filters pick, newest first, and whether older ones were left out. */
export interface LogsPage {
  logs: StructuredLogEntryPayload[];
  hasMore: boolean;
}

/** The lines the filters pick, as the server sends them; idle without a project or when `enabled` is false. */
export function useLogs(
  projectId: string,
  env: "preview" | "production",
  filters: MonitorLogsFilters,
  options: { orgId?: string | null; enabled?: boolean } = {},
) {
  return useQuery<LogsPage>({
    queryKey: filteredLogsKey(projectId, env, filters),
    queryFn: async ({ signal }) => {
      try {
        const res = await fetchEnvironmentLogs(
          projectId,
          env,
          {
            ...(options.orgId ? { orgId: options.orgId } : {}),
            ...(filters.level ? { level: filters.level } : {}),
            ...(filters.workspaceId.trim() ? { workspaceId: filters.workspaceId.trim() } : {}),
            ...(filters.brickId.trim() ? { brickId: filters.brickId.trim() } : {}),
            ...(filters.workflowId.trim() ? { workflowId: filters.workflowId.trim() } : {}),
            ...(filters.runId.trim() ? { runId: filters.runId.trim() } : {}),
            ...(filters.nodeId.trim() ? { nodeId: filters.nodeId.trim() } : {}),
            ...(filters.q.trim() ? { q: filters.q.trim() } : {}),
            limit: LOGS_LIMIT,
          },
          signal,
        );
        return { logs: Array.isArray(res.logs) ? res.logs : [], hasMore: res.hasMore === true };
      } catch (error) {
        if (error instanceof StudioApiError || signal.aborted) throw error;
        throw new StudioApiError(0, "REQUEST_FAILED", error instanceof Error ? error.message : "Failed to load the logs");
      }
    },
    enabled: Boolean(projectId) && options.enabled !== false,
    retry: false,
    // A filter change keeps the last lines on screen until the new ones land; another environment or project never
    // shows this one's lines under its name.
    placeholderData: (previous, previousQuery) =>
      previousQuery && previousQuery.queryKey[1] === projectId && previousQuery.queryKey[3] === env ? keepPreviousData(previous) : undefined,
  });
}

/** Per client, the logs keys that load once more when the load in flight settles. */
const trailingLoads = new WeakMap<QueryClient, Set<string>>();

/**
 * A log frame on the project's socket: the project's logs (that environment's, when the frame names it) are stale. A
 * load already under way is joined, not restarted, so a burst of lines costs one or two loads, not one each. A frame
 * that lands during a load may name a line that load missed, so it loads once more when that load settles (once, however
 * many frames land meanwhile).
 */
export function invalidateLogsOnFrame(
  client: QueryClient | null | undefined,
  projectId: string | null | undefined,
  frame: { project?: string; envName?: "preview" | "production" },
): void {
  if (!client || !projectId) return;
  if (frame.project && frame.project !== projectId) return;
  const queryKey = frame.envName ? [...logsKey(projectId), frame.envName] : [...logsKey(projectId)];
  const loading = client.isFetching({ queryKey }) > 0;
  const joined = client.invalidateQueries({ queryKey }, { cancelRefetch: false });
  if (!loading) return void joined;
  const tag = JSON.stringify(queryKey);
  const pending = trailingLoads.get(client) ?? new Set<string>();
  trailingLoads.set(client, pending);
  if (pending.has(tag)) return void joined;
  pending.add(tag);
  void joined
    .catch(() => undefined)
    .then(() => {
      pending.delete(tag);
      return client.invalidateQueries({ queryKey }, { cancelRefetch: false });
    });
}
