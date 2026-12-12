import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { fetchProjectRunDetail, fetchProjectRuns } from "../api.ts";
import type { RunHistoryFilterParams, RunHistoryItem, TelemetryStepStatus, WorkflowRunStepEvent } from "../api.ts";
import type { RunSinceFilter, RunStatusFilter, RunTriggerFilter } from "../navigation.ts";
import { invalidateEnvironmentHealth } from "./health.ts";

// Story 9.8 (AD-7; EXPERIENCE.md Workflows): a workflow's runs as server state, for the Workflows page's runs drawer.
// Cached under `['p', projectId, 'runs', ...]`, one entry per workflow, environment and filter set; the server filters
// (status, trigger, a start time), so an older failed run is found however many runs came after it. No polling: a
// telemetry frame that starts or ends a run invalidates the project's runs (`invalidateRunsOnFrame`), and a rerun
// invalidates them when it answers.

export interface RunsFilters {
  /** One workflow's runs, or "" for every workflow's (story 11.7: Monitor's Runs tab). */
  workflowId: string;
  env: "preview" | "production";
  status: "" | RunStatusFilter;
  trigger: "" | RunTriggerFilter;
  since: "" | RunSinceFilter;
}

/** `['p', projectId, 'runs']`: every cached runs list of the project. */
export function runsKey(projectId: string) {
  return ["p", projectId, "runs"] as const;
}

/** `['p', projectId, 'runs', workflowId, env, status, trigger, since]`; workflowId "" is every workflow. */
function filteredRunsKey(projectId: string, filters: RunsFilters) {
  return [...runsKey(projectId), filters.workflowId, filters.env, filters.status, filters.trigger, filters.since] as const;
}

const SINCE_MS: Record<RunSinceFilter, number> = {
  "1h": 3_600_000,
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "14d": 14 * 86_400_000,
};

/** The request's params; a time window becomes a start time when the request is made, so the cache key has no clock. */
export function runsRequest(filters: RunsFilters, now: number = Date.now()): RunHistoryFilterParams {
  return {
    env: filters.env,
    workflowId: filters.workflowId,
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.trigger ? { trigger: filters.trigger } : {}),
    ...(filters.since ? { from: new Date(now - SINCE_MS[filters.since]).toISOString() } : {}),
  };
}

/** The server's first page of runs (its default size), and whether it holds more than these. */
export interface RunsPage {
  runs: RunHistoryItem[];
  hasMore: boolean;
}

function runsQuery(projectId: string, filters: RunsFilters, enabled: boolean) {
  return {
    queryKey: filteredRunsKey(projectId, filters),
    // A superseded request (a filter changed, the drawer closed) is aborted.
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<RunsPage> => {
      const page = await fetchProjectRuns(projectId, runsRequest(filters), signal);
      return { runs: page.runs ?? [], hasMore: page.hasMore === true };
    },
    enabled: enabled && Boolean(projectId),
    // A filter change keeps the last list on screen until the new one lands.
    placeholderData: keepPreviousData,
  };
}

/**
 * Story 11.7: the runs the filters pick, newest first: one workflow's, or every workflow's when `workflowId` is "" (the
 * server lists the project's runs then), with whether the server holds more than its first page. Idle while there is
 * no project, or `enabled` is false. One key shape with useWorkflowRuns, so Monitor filtered to a workflow and that
 * workflow's drawer share one cache entry.
 */
export function useRuns(projectId: string, filters: RunsFilters, enabled = true) {
  return useQuery(runsQuery(projectId, filters, enabled));
}

/** The workflow's runs, newest first; idle while there is no project or workflow, or `enabled` is false. */
export function useWorkflowRuns(projectId: string, filters: RunsFilters, enabled = true) {
  return useQuery({ ...runsQuery(projectId, filters, enabled && Boolean(filters.workflowId)), select: (page: RunsPage) => page.runs });
}

/** Marks the project's runs stale, so an open drawer loads them again (a rerun answered, a run started or ended). */
export function invalidateRuns(client: QueryClient | null | undefined, projectId: string | null | undefined): void {
  if (!client || !projectId) return;
  void client.invalidateQueries({ queryKey: runsKey(projectId) });
}

/** The run ids seen in telemetry frames, per project: the first frame of a run means a new run. */
const seenRuns = new Map<string, Set<string>>();

/**
 * A telemetry frame changes the runs list when it belongs to a run the page has not seen yet (a new run) or reports
 * that its run ended; the steps in between do not.
 */
export function invalidateRunsOnFrame(
  client: QueryClient | null | undefined,
  projectId: string | null | undefined,
  frame: { runId?: string; runStatus?: string },
): void {
  if (!client || !projectId || !frame.runId) return;
  const seen = seenRuns.get(projectId) ?? new Set<string>();
  seenRuns.set(projectId, seen);
  const isNew = !seen.has(frame.runId);
  seen.add(frame.runId);
  const ended = frame.runStatus === "succeeded" || frame.runStatus === "failed";
  if (isNew || ended) invalidateRuns(client, projectId);
  // Story 11.7: a run's end changes the health's run counts (Monitor's failing workflows), so they stay in step.
  if (ended) invalidateEnvironmentHealth(client, projectId);
}

/** Forgets the runs seen for a project, when the page leaves it (its live connection closes). */
export function forgetSeenRuns(projectId: string | null | undefined): void {
  if (projectId) seenRuns.delete(projectId);
}

/** Each step's status in a run: the last event the run recorded for it. */
export function stepStatuses(events: readonly WorkflowRunStepEvent[]): Record<string, TelemetryStepStatus> {
  const statuses: Record<string, TelemetryStepStatus> = {};
  const ordered = [...events].sort((a, b) => (a.cursor ?? 0) - (b.cursor ?? 0) || (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  for (const event of ordered) statuses[event.nodeId] = event.status;
  return statuses;
}

export interface LastRunSteps {
  /** The workflow's newest run in `env`, or null when it has none (or they could not load). */
  run: RunHistoryItem | null;
  /** Each step's status in that run; null until known. */
  steps: Record<string, TelemetryStepStatus> | null;
  loading: boolean;
  /** The runs, or the newest run's steps, could not load. */
  failed: boolean;
}

/**
 * Story 12.10: the workflow's newest run in `env` and each step's status in it, for the phone's read-only step list.
 * The run list is the runs drawer's (one cache entry); the run's steps are its replay detail, cached under the
 * project's runs key, so the frames that refresh the runs refresh them too. No polling.
 */
export function useLastRunSteps(projectId: string, workflowId: string, env: "preview" | "production"): LastRunSteps {
  const runs = useWorkflowRuns(projectId, { workflowId, env, status: "", trigger: "", since: "" });
  const run = runs.data?.[0] ?? null;
  const detail = useQuery({
    queryKey: [...runsKey(projectId), "steps", run?.runId ?? "", env] as const,
    queryFn: async () => stepStatuses((await fetchProjectRunDetail(projectId, run?.runId ?? "", env)).stepEvents ?? []),
    enabled: Boolean(projectId) && Boolean(run),
  });
  return {
    run,
    steps: detail.data ?? null,
    loading: runs.isPending || (Boolean(run) && detail.isPending),
    failed: runs.isError || detail.isError,
  };
}
