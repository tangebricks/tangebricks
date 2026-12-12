import { ArrowSquareOutIcon, XIcon } from "@phosphor-icons/react";
import { errorText } from "../../copy/errors.ts";
import { absoluteTime } from "../../copy/time.ts";
import { REPLAY_COPY, RUNS_COPY } from "../../copy/workflows.ts";
import { useStudioStore } from "../../store.ts";
import { Button } from "../../ui/button.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Tag } from "../../ui/tag.tsx";
import type { Status } from "../../ui/tag.tsx";
import { RerunFromStep } from "./rerun.tsx";

// Story 9.8 (R8; EXPERIENCE.md Workflows; the epic's 2026-12-07 decisions): the banner over a replayed run. It says
// which run this is (its status, when, its revision, the step that failed), that the canvas is how the workflow was then
// when it has changed since, and offers Rerun from the selected step (not for a test run, AD-13 `run_tests`), Open in
// Monitor (the run's full logs: Monitor's Logs tab filtered to the run, story 11.8) and Exit replay.
// While the run loads it says so; a run that can't be shown says why (AD-10), with Try again and Exit.

const STATUS: Record<string, Status> = { failed: "danger", succeeded: "ok", running: "info", queued: "neutral" };

/** When the run started, for the banner's heading (copy/time.ts), or "an unknown time". */
function startedAt(iso: string): string {
  return absoluteTime(iso) ?? "an unknown time";
}

export interface ReplayBannerProps {
  /** After Exit replay: focus goes back to the header's Runs button. */
  onExit?: () => void;
}

export function ReplayBanner({ onExit }: ReplayBannerProps = {}) {
  const replay = useStudioStore((s) => s.activeReplayRun);
  const loading = useStudioStore((s) => s.replayLoading);
  const problem = useStudioStore((s) => s.replayProblem);
  const currentRevision = useStudioStore((s) => s.currentRevision);
  const selection = useStudioStore((s) => s.selection);
  const exitRunReplay = useStudioStore((s) => s.exitRunReplay);
  const startRunReplay = useStudioStore((s) => s.startRunReplay);
  const openRunInMonitor = useStudioStore((s) => s.openRunInMonitor);

  const exit = (
    <Button
      variant="ghost"
      size="dense"
      icon={XIcon}
      data-testid="exit-run-replay-button"
      onClick={() => {
        exitRunReplay();
        onExit?.();
      }}
    >
      {REPLAY_COPY.exit}
    </Button>
  );

  if (!replay && problem) {
    return (
      <div data-testid="run-replay-problem" className="flex min-w-0 flex-col gap-2">
        <p className="type-label text-text-primary">{REPLAY_COPY.problemTitle}</p>
        <ErrorState
          sentence={errorText(problem.code)}
          retryLabel={REPLAY_COPY.retry}
          onRetry={() => void startRunReplay(problem.runId, undefined, null, { replace: true })}
          {...(problem.code ? { details: `${problem.code}: ${problem.message}` } : problem.message ? { details: problem.message } : {})}
        />
        <span className="self-start">{exit}</span>
      </div>
    );
  }

  if (!replay) {
    if (!loading) return null;
    return (
      <section aria-label={REPLAY_COPY.label} data-testid="run-replay-loading" className="flex min-w-0 items-center gap-3 rounded-md px-3 py-2 elev-2">
        <span role="status" className="flex-1 type-body text-text-secondary">
          {REPLAY_COPY.loading}
        </span>
        {exit}
      </section>
    );
  }

  const run = replay.run;
  const workflow = replay.historicalWorkflow;
  const stepName = (id: string) => workflow?.nodes.find((n) => n.id === id)?.label || id;
  const historical = replay.isHistoricalRevision || run.revision !== currentRevision;
  const step =
    selection?.kind === "node" && selection.workflowId === run.workflowId && workflow?.nodes.some((n) => n.id === selection.id) ? selection.id : null;

  return (
    <section
      aria-label={REPLAY_COPY.label}
      data-testid="run-replay-banner"
      data-run={run.runId}
      className="flex min-w-0 flex-col gap-2 rounded-md px-3 py-2 elev-2"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <span data-testid="run-replay-status-badge" data-status={run.status} className="inline-flex shrink-0">
          <Tag status={STATUS[run.status] ?? "neutral"}>{RUNS_COPY.status[run.status] ?? run.status}</Tag>
        </span>
        <span className="min-w-0 type-body text-text-primary">{REPLAY_COPY.heading(startedAt(run.startedAt))}</span>
        <span className="type-mono text-text-secondary">{run.runId}</span>
        <span className="type-caption text-text-secondary tabular-nums">{REPLAY_COPY.revision(run.revision)}</span>
        {run.status === "failed" && run.failedNodeId ? (
          <span data-testid="run-replay-failed-step" className="type-caption text-text-secondary">
            {REPLAY_COPY.failedAt(stepName(run.failedNodeId))}
          </span>
        ) : null}
        <span className="flex-1" />
        <RerunFromStep stepId={step} testId="replay-banner-rerun" errorTestId="replay-banner-rerun-error" />
        <Button
          variant="ghost"
          size="dense"
          icon={ArrowSquareOutIcon}
          data-testid="replay-open-in-monitor"
          tooltip={REPLAY_COPY.openInMonitorHelp}
          onClick={() => openRunInMonitor({ runId: run.runId, workflowId: run.workflowId })}
        >
          {REPLAY_COPY.openInMonitor}
        </Button>
        {exit}
      </div>
      {historical ? (
        <p data-testid="run-replay-historical-rev-badge" className="type-caption text-text-secondary">
          {REPLAY_COPY.historical(run.revision, currentRevision)}
        </p>
      ) : null}
    </section>
  );
}
