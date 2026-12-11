import { ListBulletsIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentHealthPayload, RunHistoryItem } from "../../api.ts";
import { describeError } from "../../copy/errors.ts";
import { MONITOR_COPY } from "../../copy/monitor.ts";
import { useRuns } from "../../data/runs.ts";
import { useStudioStore } from "../../store.ts";
import { Table } from "../../ui/table.tsx";
import type { TableColumn } from "../../ui/table.tsx";
import { absoluteTime, relativeAge } from "../../copy/time.ts";
import { triggerWord } from "../_shared/run-words.ts";
import { FailedRunsLink, ReplayLink, failedRunsSearchIn, workflowName } from "./runs-face.tsx";
import type { MonitorLinkContext } from "./runs-face.tsx";

// Story 11.7 (EXPERIENCE.md Monitor; AD-7; epic R7): Monitor's Failing tab, over Monitor's window. The failing workflows
// come from the health summary the cards read (its top failing workflows, each with its failed count and last failed
// run); the failed runs from the runs hook (status failed, since the window: the project's, from Preview and Production,
// as the runs API keeps no environment on a run yet, which the tab says). Each workflow, and each failed run's
// workflow, links to the Runs tab filtered to that workflow's failed runs; each run id links to its replay.

type FailingWorkflow = NonNullable<EnvironmentHealthPayload["workflows"]["topFailingWorkflows"]>[number];

/** The health summary as the page reads it: absent when the environment has none (not deployed, the sandbox). */
export interface FailingHealth {
  data?: EnvironmentHealthPayload;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  error: unknown;
  refetch: () => void;
}

export function FailingTab({ context, health }: { context: MonitorLinkContext; health: FailingHealth | null }) {
  const { project, env, window: healthWindow, workflows } = context;
  const setView = useStudioStore((s) => s.setView);
  const navigate = useNavigate();
  const windowLabel = MONITOR_COPY.windows[healthWindow];
  const failedRuns = useRuns(project, { workflowId: "", env, status: "failed", trigger: "", since: healthWindow });
  const failedRows = failedRuns.data?.runs ?? [];
  const more = failedRuns.data?.hasMore === true;

  const toRuns = (workflowId: string) => void navigate({ to: "/p/$project/monitor", params: { project }, search: failedRunsSearchIn(context, workflowId) });
  const showAllRuns = { label: MONITOR_COPY.failing.showAllRuns, icon: ListBulletsIcon, onClick: () => setView({ monitorTab: "runs" }) };

  const workflowColumns: TableColumn<FailingWorkflow>[] = [
    {
      id: "workflow",
      header: MONITOR_COPY.failing.columns.workflow,
      value: (w) => workflowName(workflows, w.workflowId),
      cell: (w) => <FailedRunsLink context={context} workflowId={w.workflowId} testId={`monitor-failing-workflow-${w.workflowId}`} />,
    },
    { id: "failed", header: MONITOR_COPY.failing.columns.failed, kind: "number", value: (w) => w.failedCount },
    {
      id: "last",
      header: MONITOR_COPY.failing.columns.last,
      value: (w) => (w.lastFailedRunId ? MONITOR_COPY.runs.replay : ""),
      cell: (w) => (w.lastFailedRunId ? <ReplayLink context={context} runId={w.lastFailedRunId} workflowId={w.workflowId} when="" /> : null),
    },
  ];
  const runColumns: TableColumn<RunHistoryItem>[] = [
    {
      id: "workflow",
      header: MONITOR_COPY.failing.columns.workflow,
      value: (run) => workflowName(workflows, run.workflowId),
      cell: (run) => <FailedRunsLink context={context} workflowId={run.workflowId} />,
    },
    {
      id: "when",
      header: MONITOR_COPY.failing.columns.when,
      value: (run) => run.startedAt,
      cell: (run) => <span title={absoluteTime(run.startedAt)}>{relativeAge(run.startedAt, Date.now())}</span>,
    },
    { id: "trigger", header: MONITOR_COPY.failing.columns.trigger, value: (run) => triggerWord(run.triggerType) },
    {
      id: "run",
      header: MONITOR_COPY.failing.columns.run,
      value: (run) => run.startedAt,
      cell: (run) => <ReplayLink context={context} runId={run.runId} workflowId={run.workflowId} when={relativeAge(run.startedAt, Date.now())} />,
    },
  ];

  const healthFailure = health?.isError ? describeError(health.error) : null;
  const runsFailure = failedRuns.isError ? describeError(failedRuns.error) : null;
  const nothing = { title: MONITOR_COPY.failing.nothingTitle, body: MONITOR_COPY.failing.nothingBody(windowLabel), action: showAllRuns };

  return (
    <div data-testid="monitor-tab-panel-failing" className="flex min-w-0 flex-col gap-6">
      <p data-testid="monitor-failing-project-wide" className="type-caption text-text-secondary">
        {MONITOR_COPY.projectWide}
      </p>
      <section aria-labelledby="monitor-failing-workflows-title" data-testid="monitor-failing-workflows" className="flex min-w-0 flex-col gap-2">
        <h2 id="monitor-failing-workflows-title" className="type-h2 text-text-primary">
          {MONITOR_COPY.failing.workflowsLabel}
        </h2>
        <p className="type-body text-text-secondary">{MONITOR_COPY.failing.workflowsBody(windowLabel)}</p>
        {health ? (
          <Table
            label={MONITOR_COPY.failing.workflowsLabel}
            columns={workflowColumns}
            rows={health.data?.workflows.topFailingWorkflows ?? []}
            rowId={(w) => w.workflowId}
            rowLabel={(w) => workflowName(workflows, w.workflowId)}
            onRowClick={(w) => toRuns(w.workflowId)}
            loading={health.isPending}
            {...(healthFailure
              ? {
                  error: {
                    sentence: healthFailure.text,
                    ...(healthFailure.details ? { details: healthFailure.details } : {}),
                    onRetry: health.refetch,
                    retrying: health.isFetching,
                  },
                }
              : {})}
            empty={nothing}
          />
        ) : (
          <p data-testid="monitor-failing-no-health" className="type-body text-text-secondary">
            {MONITOR_COPY.failing.noHealth}
          </p>
        )}
      </section>
      <section aria-labelledby="monitor-failing-runs-title" data-testid="monitor-failing-runs" className="flex min-w-0 flex-col gap-2">
        <h2 id="monitor-failing-runs-title" className="type-h2 text-text-primary">
          {MONITOR_COPY.failing.runsLabel}
        </h2>
        <p className="type-body text-text-secondary">{MONITOR_COPY.failing.runsBody(windowLabel)}</p>
        <Table
          label={MONITOR_COPY.failing.runsLabel}
          columns={runColumns}
          rows={failedRows}
          more={more}
          rowId={(run) => run.runId}
          rowLabel={(run) => MONITOR_COPY.runs.runLabel(workflowName(workflows, run.workflowId), relativeAge(run.startedAt, Date.now()))}
          onRowClick={(run) => toRuns(run.workflowId)}
          loading={failedRuns.isPending}
          {...(runsFailure
            ? {
                error: {
                  sentence: runsFailure.text,
                  ...(runsFailure.details ? { details: runsFailure.details } : {}),
                  onRetry: () => void failedRuns.refetch(),
                  retrying: failedRuns.isFetching,
                },
              }
            : {})}
          empty={nothing}
        />
        {more ? (
          <p data-testid="monitor-failing-runs-latest" className="type-caption text-text-secondary tabular-nums">
            {MONITOR_COPY.latest(failedRows.length)}
          </p>
        ) : null}
      </section>
    </div>
  );
}
