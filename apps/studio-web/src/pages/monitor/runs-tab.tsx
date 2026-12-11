import { FlowArrowIcon, FunnelSimpleXIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import type { RunHistoryItem } from "../../api.ts";
import { describeError } from "../../copy/errors.ts";
import { MONITOR_COPY } from "../../copy/monitor.ts";
import { RUNS_COPY } from "../../copy/workflows.ts";
import { useRuns } from "../../data/runs.ts";
import { RUN_SINCE_FILTERS, RUN_STATUS_FILTERS, RUN_TRIGGER_FILTERS } from "../../navigation.ts";
import type { RunSinceFilter, RunStatusFilter, RunTriggerFilter, StudioView } from "../../navigation.ts";
import { useStudioStore } from "../../store.ts";
import { Field } from "../../ui/field.tsx";
import { Select } from "../../ui/select.tsx";
import { Table } from "../../ui/table.tsx";
import type { TableColumn } from "../../ui/table.tsx";
import { Tag } from "../../ui/tag.tsx";
import { absoluteTime, relativeAge } from "../../copy/time.ts";
import { runFace, triggerWord } from "../_shared/run-words.ts";
import { ReplayLink, workflowName } from "./runs-face.tsx";
import type { MonitorLinkContext } from "./runs-face.tsx";

// Story 11.7 (EXPERIENCE.md Monitor; AD-2, AD-7; epic R7): Monitor's Runs tab. The project's runs from the runs hook
// (src/data/runs.ts, every workflow's unless one is picked; the runs API keeps no environment on a run yet, so they are
// Preview's and Production's, and the tab says so), in the ui Table, newest first, filtered by status, workflow,
// trigger and time; the filters are the URL's `status`, `workflow`, `trigger` and `since` (a filter change replaces
// the history entry). Each run links to its replay on the canvas (`/p/$project/workflows/$workflowId?run=`), and a
// row click opens it too. When the server holds more than its first page, the table says it shows the latest ones.

const ANY = "any";

const STATUS_OPTIONS = [{ value: ANY, label: MONITOR_COPY.runs.anyStatus }, ...RUN_STATUS_FILTERS.map((s) => ({ value: s, label: RUNS_COPY.status[s] }))];
const TRIGGER_OPTIONS = [{ value: ANY, label: MONITOR_COPY.runs.anyTrigger }, ...RUN_TRIGGER_FILTERS.map((t) => ({ value: t, label: triggerWord(t) }))];
const SINCE_OPTIONS = [
  { value: ANY, label: MONITOR_COPY.runs.anyTime },
  ...RUN_SINCE_FILTERS.filter((s) => s !== "14d").map((s) => ({ value: s, label: RUNS_COPY.since[s] })),
];

export function RunsTab({ context }: { context: MonitorLinkContext }) {
  const { project, env, carried, workflows } = context;
  const status = useStudioStore((s) => s.view.monitorRunsStatus);
  const workflow = useStudioStore((s) => s.view.monitorRunsWorkflow);
  const trigger = useStudioStore((s) => s.view.monitorRunsTrigger);
  const since = useStudioStore((s) => s.view.monitorRunsSince);
  const setView = useStudioStore((s) => s.setView);
  const navigate = useNavigate();

  const query = useRuns(project, { workflowId: workflow, env, status, trigger, since });
  const runs = query.data?.runs ?? [];
  const more = query.data?.hasMore === true;
  const failure = query.isError ? describeError(query.error) : null;
  const filtered = Boolean(status || workflow || trigger || since);

  // A filter is how the list is viewed: it replaces the history entry (AD-2).
  const setFilter = (patch: Partial<StudioView>) => setView(patch, { replace: true });
  const workflowOptions = [
    { value: ANY, label: MONITOR_COPY.runs.anyWorkflow },
    ...workflows.map((w) => ({ value: w.id, label: w.name || w.id })),
    // A workflow named by the URL that the project no longer has still shows as the picked one, by no id (story 13.4).
    ...(workflow && !workflows.some((w) => w.id === workflow) ? [{ value: workflow, label: MONITOR_COPY.runs.unknownWorkflow }] : []),
  ];
  const openRun = (run: RunHistoryItem) =>
    void navigate({ to: "/p/$project/workflows/$workflowId", params: { project, workflowId: run.workflowId }, search: { ...carried, run: run.runId } });

  const columns: TableColumn<RunHistoryItem>[] = [
    {
      id: "status",
      header: MONITOR_COPY.runs.columns.status,
      value: (run) => runFace(run.status).word,
      cell: (run) => {
        const face = runFace(run.status);
        return <Tag status={face.status}>{face.word}</Tag>;
      },
    },
    { id: "workflow", header: MONITOR_COPY.runs.columns.workflow, value: (run) => workflowName(workflows, run.workflowId) },
    { id: "trigger", header: MONITOR_COPY.runs.columns.trigger, value: (run) => triggerWord(run.triggerType) },
    {
      id: "when",
      header: MONITOR_COPY.runs.columns.when,
      value: (run) => run.startedAt,
      cell: (run) => <span title={absoluteTime(run.startedAt)}>{relativeAge(run.startedAt, Date.now())}</span>,
    },
    {
      id: "duration",
      header: MONITOR_COPY.runs.columns.duration,
      kind: "number",
      value: (run) => run.durationMs,
      cell: (run) => RUNS_COPY.duration(run.durationMs),
    },
    {
      id: "run",
      header: MONITOR_COPY.runs.columns.run,
      value: (run) => run.startedAt,
      cell: (run) => <ReplayLink context={context} runId={run.runId} workflowId={run.workflowId} when={relativeAge(run.startedAt, Date.now())} />,
    },
  ];

  return (
    <div data-testid="monitor-tab-panel-runs" className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-end gap-3">
        <div data-testid="monitor-runs-filter-status">
          <Field label={MONITOR_COPY.runs.filters.status} className="w-44">
            <Select
              size="dense"
              options={STATUS_OPTIONS}
              value={status || ANY}
              onValueChange={(value) => setFilter({ monitorRunsStatus: value && value !== ANY ? (value as RunStatusFilter) : "" })}
            />
          </Field>
        </div>
        <div data-testid="monitor-runs-filter-workflow">
          <Field label={MONITOR_COPY.runs.filters.workflow} className="w-56">
            <Select
              size="dense"
              options={workflowOptions}
              value={workflow || ANY}
              onValueChange={(value) => setFilter({ monitorRunsWorkflow: value && value !== ANY ? value : "" })}
            />
          </Field>
        </div>
        <div data-testid="monitor-runs-filter-trigger">
          <Field label={MONITOR_COPY.runs.filters.trigger} className="w-44">
            <Select
              size="dense"
              options={TRIGGER_OPTIONS}
              value={trigger || ANY}
              onValueChange={(value) => setFilter({ monitorRunsTrigger: value && value !== ANY ? (value as RunTriggerFilter) : "" })}
            />
          </Field>
        </div>
        <div data-testid="monitor-runs-filter-since">
          <Field label={MONITOR_COPY.runs.filters.since} className="w-44">
            <Select
              size="dense"
              options={SINCE_OPTIONS}
              value={since || ANY}
              onValueChange={(value) => setFilter({ monitorRunsSince: value && value !== ANY ? (value as RunSinceFilter) : "" })}
            />
          </Field>
        </div>
      </div>
      <p data-testid="monitor-runs-project-wide" className="type-caption text-text-secondary">
        {MONITOR_COPY.projectWide}
      </p>
      <div data-testid="monitor-runs" data-state={query.isPending ? "loading" : failure ? "error" : runs.length === 0 ? "empty" : "ready"}>
        <Table
          label={MONITOR_COPY.runs.label}
          columns={columns}
          rows={runs}
          rowId={(run) => run.runId}
          rowLabel={(run) => MONITOR_COPY.runs.runLabel(workflowName(workflows, run.workflowId), relativeAge(run.startedAt, Date.now()))}
          onRowClick={openRun}
          more={more}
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
                  title: MONITOR_COPY.runs.emptyFilteredTitle,
                  body: MONITOR_COPY.runs.emptyFilteredBody,
                  action: {
                    label: MONITOR_COPY.runs.clearFilters,
                    icon: FunnelSimpleXIcon,
                    onClick: () => setFilter({ monitorRunsStatus: "", monitorRunsWorkflow: "", monitorRunsTrigger: "", monitorRunsSince: "" }),
                  },
                }
              : {
                  title: MONITOR_COPY.runs.emptyTitle,
                  body: MONITOR_COPY.runs.emptyBody,
                  action: {
                    label: MONITOR_COPY.runs.openWorkflows,
                    icon: FlowArrowIcon,
                    onClick: () => void navigate({ to: "/p/$project/workflows", params: { project }, search: carried }),
                  },
                }
          }
        />
      </div>
      {more ? (
        <p data-testid="monitor-runs-latest" className="type-caption text-text-secondary tabular-nums">
          {MONITOR_COPY.latest(runs.length)}
        </p>
      ) : null}
    </div>
  );
}
