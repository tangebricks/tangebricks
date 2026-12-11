import { FunnelSimpleXIcon, PlayIcon, XIcon } from "@phosphor-icons/react";
import type { RunHistoryItem } from "../../api.ts";
import { describeError } from "../../copy/errors.ts";
import { RUNS_COPY } from "../../copy/workflows.ts";
import { useWorkflowRuns } from "../../data/runs.ts";
import { RUN_SINCE_FILTERS, RUN_STATUS_FILTERS, RUN_TRIGGER_FILTERS } from "../../navigation.ts";
import type { RunSinceFilter, RunStatusFilter, RunTriggerFilter, StudioView } from "../../navigation.ts";
import { useStudioStore } from "../../store.ts";
import type { WorkflowDefinition } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Field } from "../../ui/field.tsx";
import { List } from "../../ui/list-row.tsx";
import type { ListRowItem, ListSelectHow } from "../../ui/list-row.tsx";
import { Select } from "../../ui/select.tsx";
import { relativeAge } from "../../copy/time.ts";
import { runFace, triggerWord } from "../_shared/run-words.ts";

// Story 9.8 (R8; EXPERIENCE.md Workflows; AD-2, AD-7): the Workflows page's runs drawer. Runs in the header opens it
// under the canvas (`?drawer=runs`, a push); it lists this workflow's runs from the server (src/data/runs.ts) with their
// status, when they started and the step that failed, filtered by status, trigger and time (`runStatus`, `runTrigger`,
// `runSince`, replaced). Picking a run replays it on the canvas (`?run=`, a push; Up and Down replace). Not a Sheet: the
// replay needs the canvas and the inspector in view, so the drawer is a panel beside them, not a modal.

const ANY = "any";

/** The drawer's rows: the status in a word, what happened (the failed step by name), the run's facts, and its age. */
export function runRows(runs: RunHistoryItem[], workflow: WorkflowDefinition | null, now: number): ListRowItem[] {
  const stepName = (id: string) => workflow?.nodes.find((n) => n.id === id)?.label || id;
  return runs.map((run) => {
    const title =
      run.status === "failed" && run.failedNodeId
        ? RUNS_COPY.failedAt(stepName(run.failedNodeId))
        : run.status === "running"
          ? RUNS_COPY.running
          : run.status === "queued"
            ? RUNS_COPY.queued
            : RUNS_COPY.steps(run.stepCount ?? 0);
    const tags: NonNullable<ListRowItem["tags"]> = [];
    if (run.triggerType === "test") tags.push({ status: "neutral", word: RUNS_COPY.testRun });
    if (run.retryOfRunId) tags.push({ status: "neutral", word: RUNS_COPY.retry });
    if (run.resolvedByRunId) tags.push({ status: "ok", word: RUNS_COPY.resolved });
    return {
      id: run.runId,
      title,
      secondary: RUNS_COPY.secondary([RUNS_COPY.revision(run.revision), triggerWord(run.triggerType), RUNS_COPY.duration(run.durationMs)]),
      status: runFace(run.status),
      meta: relativeAge(run.startedAt, now),
      ...(tags.length > 0 ? { tags } : {}),
    };
  });
}

const STATUS_OPTIONS = [{ value: ANY, label: RUNS_COPY.filters.any }, ...RUN_STATUS_FILTERS.map((s) => ({ value: s, label: RUNS_COPY.status[s] }))];
const TRIGGER_OPTIONS = [{ value: ANY, label: RUNS_COPY.filters.any }, ...RUN_TRIGGER_FILTERS.map((t) => ({ value: t, label: triggerWord(t) }))];
const SINCE_OPTIONS = [
  { value: ANY, label: RUNS_COPY.filters.anyTime },
  ...RUN_SINCE_FILTERS.filter((s) => s !== "14d").map((s) => ({ value: s, label: RUNS_COPY.since[s] })),
];

export interface RunsDrawerProps {
  workflow: WorkflowDefinition;
  /** Opens the header's Test (the empty state's action). */
  onTest: () => void;
  /** Why the workflow can't be tested now, if it can't (the empty state's action says so). */
  testDisabledReason: string | null;
  /** After Close: focus goes back to the header's Runs button. */
  onClose?: () => void;
}

export function RunsDrawer({ workflow, onTest, testDisabledReason, onClose }: RunsDrawerProps) {
  const project = useStudioStore((s) => s.activeProjectId ?? "");
  const environment = useStudioStore((s) => s.view.environment);
  const status = useStudioStore((s) => s.view.runsStatus);
  const trigger = useStudioStore((s) => s.view.runsTrigger);
  const since = useStudioStore((s) => s.view.runsSince);
  const replayRun = useStudioStore((s) => s.view.replayRun);
  const replayProblem = useStudioStore((s) => s.replayProblem);
  const setView = useStudioStore((s) => s.setView);
  const setWorkflowDrawer = useStudioStore((s) => s.setWorkflowDrawer);
  const startRunReplay = useStudioStore((s) => s.startRunReplay);

  const query = useWorkflowRuns(project, {
    workflowId: workflow.id,
    env: environment === "production" ? "production" : "preview",
    status,
    trigger,
    since,
  });
  const runs = query.data ?? [];
  const failure = query.isError ? describeError(query.error) : null;
  const filtered = Boolean(status || trigger || since);
  const rows = runRows(runs, workflow, Date.now());

  // A filter is how the list is viewed: it replaces the history entry (AD-2).
  const setFilter = (patch: Partial<StudioView>) => setView(patch, { replace: true });
  const pick = (id: string, how: ListSelectHow) => {
    // The run already shown is not reloaded; one that failed to load is tried again.
    if (id === replayRun && replayProblem?.runId !== id) return;
    void startRunReplay(id, undefined, null, how === "move" ? { replace: true } : undefined);
  };

  return (
    <section aria-labelledby="runs-drawer-title" data-testid="runs-drawer" className="flex min-w-0 flex-col gap-3 rounded-md p-4 elev-1">
      <div className="flex min-w-0 items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 id="runs-drawer-title" className="type-h2 text-text-primary">
            {RUNS_COPY.title}
          </h2>
          <p className="type-body text-text-secondary">{RUNS_COPY.body}</p>
        </div>
        <Button
          variant="ghost"
          size="dense"
          icon={XIcon}
          iconOnly
          aria-label={RUNS_COPY.close}
          data-testid="runs-drawer-close"
          onClick={() => {
            setWorkflowDrawer(null);
            onClose?.();
          }}
        />
      </div>
      <div className="flex min-w-0 flex-wrap items-end gap-3">
        <div data-testid="runs-filter-status">
          <Field label={RUNS_COPY.filters.status} className="w-48">
            <Select
              size="dense"
              options={STATUS_OPTIONS}
              value={status || ANY}
              onValueChange={(value) => setFilter({ runsStatus: value && value !== ANY ? (value as RunStatusFilter) : "" })}
            />
          </Field>
        </div>
        <div data-testid="runs-filter-trigger">
          <Field label={RUNS_COPY.filters.trigger} className="w-48">
            <Select
              size="dense"
              options={TRIGGER_OPTIONS}
              value={trigger || ANY}
              onValueChange={(value) => setFilter({ runsTrigger: value && value !== ANY ? (value as RunTriggerFilter) : "" })}
            />
          </Field>
        </div>
        <div data-testid="runs-filter-time">
          <Field label={RUNS_COPY.filters.since} className="w-48">
            <Select
              size="dense"
              options={SINCE_OPTIONS}
              value={since || ANY}
              onValueChange={(value) => setFilter({ runsSince: value && value !== ANY ? (value as RunSinceFilter) : "" })}
            />
          </Field>
        </div>
      </div>
      <List
        label={RUNS_COPY.listLabel(workflow.name)}
        items={rows}
        density="two-line"
        selectedId={replayRun || null}
        onSelect={pick}
        loading={query.isPending && query.fetchStatus !== "idle"}
        error={
          failure
            ? {
                sentence: failure.text,
                ...(failure.details ? { details: failure.details } : {}),
                onRetry: () => void query.refetch(),
                retrying: query.isFetching,
              }
            : undefined
        }
        empty={
          filtered
            ? {
                title: RUNS_COPY.emptyFilteredTitle,
                body: RUNS_COPY.emptyFilteredBody,
                action: {
                  label: RUNS_COPY.clearFilters,
                  icon: FunnelSimpleXIcon,
                  onClick: () => setFilter({ runsStatus: "", runsTrigger: "", runsSince: "" }),
                },
              }
            : {
                title: RUNS_COPY.emptyTitle,
                body: RUNS_COPY.emptyBody,
                action: { label: RUNS_COPY.test, icon: PlayIcon, onClick: onTest, ...(testDisabledReason ? { disabledReason: testDisabledReason } : {}) },
              }
        }
      />
    </section>
  );
}
