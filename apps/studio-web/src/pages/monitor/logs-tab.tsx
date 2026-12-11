import { FlowArrowIcon, FunnelSimpleXIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { useMemo } from "react";
import type { StructuredLogEntryPayload } from "../../api.ts";
import { environmentName } from "../../copy/deploys.ts";
import { describeError } from "../../copy/errors.ts";
import { MONITOR_COPY } from "../../copy/monitor.ts";
import { useLogs } from "../../data/logs.ts";
import { DEFAULT_LOGS_FILTERS, LOG_LEVELS } from "../../navigation.ts";
import type { LogLevel, MonitorLogsFilters } from "../../navigation.ts";
import { useStudioStore } from "../../store.ts";
import { Button } from "../../ui/button.tsx";
import { Field } from "../../ui/field.tsx";
import { ChipGroup, FilterChip } from "../../ui/filter-chip.tsx";
import { Input } from "../../ui/input.tsx";
import { LogList } from "../../ui/log-list.tsx";
import type { LogListChip, LogListDetail, LogListItem } from "../../ui/log-list.tsx";
import { Select } from "../../ui/select.tsx";
import type { Status } from "../../ui/tag.tsx";
import { workflowName } from "./runs-face.tsx";
import type { MonitorLinkContext } from "./runs-face.tsx";

// Story 11.8 (EXPERIENCE.md Monitor; AD-2, AD-5, AD-7; epic R7): Monitor's Logs tab, which replaced the Workflows
// canvas's logs drawer. The environment's stored lines from the logs hook (src/data/logs.ts), newest first, filtered by
// level, workflow, run, step, workspace, brick and text; the filters are the URL's `level`, `workflow`, `run`, `node`,
// `ws`, `brick` and `q` (a change replaces the history entry), the environment the page's `env`. Each line shows its
// level as a word; its run and step chips open the run's replay on the canvas (on that step), its brick and workspace
// chips narrow the list to them; Details opens its fields and error stack. The server scrubs secrets to [REDACTED]
// before a line is stored, and the rows show what it sends. A log frame on the socket marks the lines stale: no polling.

const ANY = "any";

const LEVEL_STATUS: Record<LogLevel, Status> = { error: "danger", warn: "warn", info: "info", debug: "neutral" };

/** The line's time as shown: the date and the time to the second (UTC, as stored); in full in the tooltip. */
function lineTime(ts: string): string {
  return ts.replace("T", " ").slice(0, 19);
}

function hasFields(entry: StructuredLogEntryPayload): boolean {
  return Boolean(entry.fields && Object.keys(entry.fields).length > 0);
}

export function LogsTab({ context }: { context: MonitorLinkContext }) {
  const { project, env, carried, workflows } = context;
  const navigate = useNavigate();
  const orgId = useStudioStore((s) => s.activeOrgId);
  const filters = useStudioStore((s) => s.view.monitorLogs);
  const setView = useStudioStore((s) => s.setView);
  const startRunReplay = useStudioStore((s) => s.startRunReplay);

  const query = useLogs(project, env, filters, { orgId });
  // Newest first in the order the server stored them (its `seq`, as it sends them); never re-sorted by a line's own time.
  const lines = useMemo(() => [...(query.data?.logs ?? [])].sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0)), [query.data]);
  const failure = query.isError ? describeError(query.error) : null;
  const filtered = Object.values(filters).some((value) => value !== "");

  // A filter is how the list is viewed: it replaces the history entry (AD-2).
  const setFilter = (patch: Partial<MonitorLogsFilters>) =>
    setView({ monitorLogs: { ...useStudioStore.getState().view.monitorLogs, ...patch } }, { replace: true });
  const workflowOptions = [
    { value: ANY, label: MONITOR_COPY.logs.anyWorkflow },
    ...workflows.map((w) => ({ value: w.id, label: w.name || w.id })),
    ...(filters.workflowId && !workflows.some((w) => w.id === filters.workflowId)
      ? [{ value: filters.workflowId, label: MONITOR_COPY.runs.unknownWorkflow }]
      : []),
  ];

  const items: LogListItem[] = lines.map((entry) => {
    const known = (LOG_LEVELS as readonly string[]).includes(entry.level) ? (entry.level as LogLevel) : null;
    const chips: LogListChip[] = [];
    const runId = entry.runId;
    if (runId) {
      chips.push({
        label: MONITOR_COPY.logs.chips.run(entry.workflowId ? workflowName(workflows, entry.workflowId) : null),
        action: MONITOR_COPY.logs.chips.runAction(entry.workflowId ? workflowName(workflows, entry.workflowId) : null),
        // The run's own replay, on its failed (or last) step; the step chip opens it on the line's step.
        onClick: () => void startRunReplay(runId, env, null),
        testId: `log-chip-run-${entry.logId}`,
      });
    }
    const nodeId = entry.nodeId;
    if (nodeId) {
      chips.push({
        label: MONITOR_COPY.logs.chips.node(nodeId),
        action: runId ? MONITOR_COPY.logs.chips.nodeReplay(nodeId) : MONITOR_COPY.logs.chips.nodeFilter(nodeId),
        onClick: () => (runId ? void startRunReplay(runId, env, nodeId) : setFilter({ nodeId })),
        testId: `log-chip-node-${entry.logId}`,
      });
    }
    const brickId = entry.brickId;
    if (brickId) {
      chips.push({
        label: MONITOR_COPY.logs.chips.brick(brickId),
        action: MONITOR_COPY.logs.chips.brickAction(brickId),
        onClick: () => setFilter({ brickId }),
        testId: `log-chip-brick-${entry.logId}`,
      });
    }
    const workspaceId = entry.workspaceId;
    if (workspaceId) {
      chips.push({
        label: MONITOR_COPY.logs.chips.workspace(workspaceId),
        action: MONITOR_COPY.logs.chips.workspaceAction(workspaceId),
        onClick: () => setFilter({ workspaceId }),
        testId: `log-chip-workspace-${entry.logId}`,
      });
    }
    const details: LogListDetail[] = [];
    if (hasFields(entry))
      details.push({ label: MONITOR_COPY.logs.fields, text: JSON.stringify(entry.fields, null, 2), testId: `log-fields-json-${entry.logId}` });
    if (entry.errorStack) details.push({ label: MONITOR_COPY.logs.errorStack, text: entry.errorStack, testId: `log-error-stack-${entry.logId}` });
    return {
      id: entry.logId,
      time: lineTime(entry.ts),
      timeTitle: entry.ts,
      // A level Studio doesn't know shows its own word, neutral (never as another level).
      level: known
        ? { status: LEVEL_STATUS[known], word: MONITOR_COPY.logs.levels[known], value: known }
        : { status: "neutral", word: entry.level || MONITOR_COPY.logs.unknownLevel, value: entry.level },
      message: entry.message,
      chips,
      details,
    };
  });

  const textFilter = (key: "runId" | "nodeId" | "workspaceId" | "brickId" | "q", label: string, testId: string, mono = true) => (
    <Field label={label} className="w-44">
      <Input size="dense" mono={mono} value={filters[key]} data-testid={testId} onChange={(event) => setFilter({ [key]: event.target.value })} />
    </Field>
  );

  return (
    <div data-testid="monitor-tab-panel-logs" className="flex min-w-0 flex-col gap-3">
      <div data-testid="structured-logs-panel" className="flex min-w-0 flex-col gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <ChipGroup label={MONITOR_COPY.logs.levelLabel}>
            {(["all", ...LOG_LEVELS] as const).map((value) => (
              <FilterChip
                key={value}
                pressed={(filters.level || "all") === value}
                data-testid={`logs-level-pill-${value}`}
                onClick={() => setFilter({ level: value === "all" ? "" : value })}
              >
                {MONITOR_COPY.logs.levels[value]}
              </FilterChip>
            ))}
          </ChipGroup>
          {filtered ? (
            <Button
              variant="ghost"
              size="dense"
              icon={FunnelSimpleXIcon}
              data-testid="logs-clear-filters-button"
              onClick={() => setFilter(DEFAULT_LOGS_FILTERS)}
            >
              {MONITOR_COPY.logs.clearFilters}
            </Button>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-wrap items-end gap-3">
          <div data-testid="logs-filter-workflow">
            <Field label={MONITOR_COPY.logs.filters.workflow} className="w-56">
              <Select
                size="dense"
                options={workflowOptions}
                value={filters.workflowId || ANY}
                onValueChange={(value) => setFilter({ workflowId: value && value !== ANY ? value : "" })}
              />
            </Field>
          </div>
          {textFilter("runId", MONITOR_COPY.logs.filters.run, "logs-filter-run")}
          {textFilter("nodeId", MONITOR_COPY.logs.filters.node, "logs-filter-node")}
          {textFilter("workspaceId", MONITOR_COPY.logs.filters.workspace, "logs-filter-workspace")}
          {textFilter("brickId", MONITOR_COPY.logs.filters.brick, "logs-filter-brick")}
          {textFilter("q", MONITOR_COPY.logs.filters.q, "logs-filter-search", false)}
        </div>
        <p className="type-caption text-text-secondary">{MONITOR_COPY.logs.redaction}</p>
        <div data-testid="monitor-logs" data-state={query.isPending ? "loading" : failure ? "error" : items.length === 0 ? "empty" : "ready"}>
          <LogList
            label={MONITOR_COPY.logs.label(environmentName(env))}
            count={MONITOR_COPY.logs.count}
            items={items}
            showDetails={MONITOR_COPY.logs.showDetails}
            hideDetails={MONITOR_COPY.logs.hideDetails}
            loading={query.isPending}
            {...(failure
              ? {
                  error: {
                    sentence: failure.text,
                    ...(failure.details ? { details: failure.details } : {}),
                    onRetry: () => void query.refetch(),
                    retrying: query.isFetching,
                  },
                }
              : {})}
            empty={
              filtered
                ? {
                    title: MONITOR_COPY.logs.emptyFilteredTitle,
                    body: MONITOR_COPY.logs.emptyFilteredBody,
                    action: { label: MONITOR_COPY.logs.clearFilters, icon: FunnelSimpleXIcon, onClick: () => setFilter(DEFAULT_LOGS_FILTERS) },
                  }
                : {
                    title: MONITOR_COPY.logs.emptyTitle,
                    body: MONITOR_COPY.logs.emptyBody,
                    action: {
                      label: MONITOR_COPY.runs.openWorkflows,
                      icon: FlowArrowIcon,
                      onClick: () => void navigate({ to: "/p/$project/workflows", params: { project }, search: carried }),
                    },
                  }
            }
          />
        </div>
        {query.data?.hasMore ? (
          <p data-testid="monitor-logs-newest" className="type-caption text-text-secondary tabular-nums">
            {MONITOR_COPY.logs.newest(lines.length)}
          </p>
        ) : null}
      </div>
    </div>
  );
}
