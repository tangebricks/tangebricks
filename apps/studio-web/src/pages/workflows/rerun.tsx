import { ArrowCounterClockwiseIcon, PaperPlaneTiltIcon } from "@phosphor-icons/react";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { errorText } from "../../copy/errors.ts";
import { REPLAY_COPY } from "../../copy/workflows.ts";
import { useCan } from "../../data/permissions.ts";
import { invalidateRuns } from "../../data/runs.ts";
import { useStudioStore } from "../../store.ts";
import type { WorkflowDefinition } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { reachesOutside, rerunDisabledReason } from "./test-run.ts";

// Story 9.8 review (HIGH 1, MEDIUM 4): Rerun from a step of a replayed run, shared by the replay banner and the
// inspector's Test tab. A rerun runs the workflow as it is now (the current draft) from that step, always in preview:
// from a production view it is disabled with the reason. A step that is no longer in the workflow can't be rerun from.
// When a step from there on really sends (an HTTP request, an app operation, a write: 9.7's reachesOutside), an inline
// confirm names those steps first; with none, the rerun starts at once. A test run is never rerun (story 9.2).

/** The steps from `stepId` on (it and everything after it), in the workflow as it is now. */
function stepsFrom(workflow: WorkflowDefinition, stepId: string): string[] {
  const seen = new Set<string>([stepId]);
  const queue = [stepId];
  while (queue.length > 0) {
    const id = queue.shift()!;
    for (const edge of workflow.edges) {
      if (edge.source === id && !seen.has(edge.target)) {
        seen.add(edge.target);
        queue.push(edge.target);
      }
    }
  }
  return workflow.nodes.filter((n) => seen.has(n.id)).map((n) => n.id);
}

export interface RerunFromStepProps {
  /** The step to rerun from (an id in the replayed run's workflow), or null when none is selected. */
  stepId: string | null;
  testId: string;
  errorTestId: string;
  /** `inline` shows a disabled reason beside the button (the inspector); the banner keeps it in the tooltip. */
  reasonPlacement?: "tooltip" | "inline";
}

/** Rerun from a step of the replayed run: why it can't run now, the steps that would really send, and how to start it. */
export interface RerunFromStepState {
  /** Null when no run is replayed. */
  replay: ReturnType<typeof useStudioStore.getState>["activeReplayRun"];
  /** The run and step this rerun is for (`<runId>:<stepId>`), so a confirm or a problem belongs to one rerun. */
  key: string;
  reason: string | null;
  /** The steps from the picked one on that really send, in the workflow as it is now. */
  sending: string[];
  label: string;
  currentName: (id: string) => string;
  /** Starts the rerun; answers null when it started, else the alert's sentence and Details (AD-10). */
  start: () => Promise<{ text: string; details?: string } | null>;
}

export function useRerunFromStep(stepId: string | null): RerunFromStepState {
  const replay = useStudioStore((s) => s.activeReplayRun);
  const current = useStudioStore((s) => s.projectState?.workflows.find((w) => w.id === s.activeReplayRun?.run.workflowId) ?? null);
  const environment = useStudioStore((s) => s.view.environment);
  const isRunningWorkflow = useStudioStore((s) => s.isRunningWorkflow);
  const catalog = useStudioStore((s) => s.catalog);
  const integrations = useStudioStore((s) => s.projectState?.integrations);
  const project = useStudioStore((s) => s.activeProjectId);
  const rerunFromNode = useStudioStore((s) => s.rerunFromNode);
  const runGate = useCan("run_tests");
  // Without a query client (a unit test rendering the page alone) there is no runs list to refresh.
  const queryClient = useContext(QueryClientContext) ?? null;

  const run = replay?.run ?? null;
  const key = `${run?.runId ?? ""}:${stepId ?? ""}`;
  const historicalName = (id: string) => replay?.historicalWorkflow?.nodes.find((n) => n.id === id)?.label || id;
  const currentName = (id: string) => current?.nodes.find((n) => n.id === id)?.label || id;
  const exists = Boolean(stepId && current?.nodes.some((n) => n.id === stepId));
  // Owner decision 2026-12-08: the role first, then a production page (reruns use preview), then the replay and step.
  const reason = !runGate.allowed
    ? (runGate.reason ?? "")
    : environment === "production"
      ? REPLAY_COPY.rerunPreviewOnly
      : !run
        ? REPLAY_COPY.rerunNoReplay
        : (rerunDisabledReason(runGate, run.triggerType === "test" || run.triggerType === "rehearsal", isRunningWorkflow) ??
          (!stepId ? REPLAY_COPY.rerunPick : !exists ? REPLAY_COPY.rerunMissingStep(historicalName(stepId)) : null));
  const sending =
    stepId && current && exists
      ? stepsFrom(current, stepId).filter((id) => reachesOutside(current.nodes.find((n) => n.id === id)!.type, catalog, integrations))
      : [];

  const start = async () => {
    if (!run || !stepId || reason) return null;
    const res = await rerunFromNode(run.runId, stepId, true, sending, current ? { nodes: current.nodes, edges: current.edges } : undefined);
    if (res.ok) {
      invalidateRuns(queryClient, project);
      return null;
    }
    return res.code ? { text: errorText(res.code), details: `${res.code}: ${res.error}` } : { text: res.error };
  };

  return {
    replay,
    key,
    reason,
    sending,
    label: stepId ? REPLAY_COPY.rerun(historicalName(stepId)) : REPLAY_COPY.rerunNoStep,
    currentName,
    start,
  };
}

export function RerunFromStep({ stepId, testId, errorTestId, reasonPlacement = "tooltip" }: RerunFromStepProps) {
  const rerun = useRerunFromStep(stepId);
  const { replay, key, reason, sending, currentName } = rerun;
  const isRunningWorkflow = useStudioStore((s) => s.isRunningWorkflow);
  const currentRevision = useStudioStore((s) => s.currentRevision);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ key: string; text: string; details?: string } | null>(null);
  if (!replay) return null;
  const run = replay.run;

  const start = async () => {
    setConfirming(null);
    setProblem(null);
    const failed = await rerun.start();
    if (failed) setProblem({ key, ...failed });
  };

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Button
        size="dense"
        icon={ArrowCounterClockwiseIcon}
        data-testid={testId}
        className="self-start"
        disabled={reason !== null}
        disabledReason={reason ?? ""}
        reasonPlacement={reasonPlacement}
        loading={isRunningWorkflow && reason === null}
        tooltip={REPLAY_COPY.rerunCurrentVersion}
        onClick={() => (sending.length > 0 ? setConfirming(key) : void start())}
      >
        {rerun.label}
      </Button>
      {reason === null && (replay.isHistoricalRevision || run.revision !== currentRevision) ? (
        <p data-testid={`${testId}-note`} className="type-caption text-text-secondary">
          {REPLAY_COPY.rerunCurrentVersion}
        </p>
      ) : null}
      {confirming === key && reason === null ? (
        <div data-testid={`${testId}-confirm`}>
          <Callout variant="warn" title={REPLAY_COPY.confirmTitle(sending.length)}>
            <div className="flex min-w-0 flex-col gap-2">
              <p>{REPLAY_COPY.confirmBody}</p>
              <ul className="flex flex-col gap-1">
                {sending.map((id) => (
                  <li key={id} data-testid={`${testId}-confirm-step`} className="type-body text-text-primary">
                    {currentName(id)}
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap gap-2">
                <Button size="dense" icon={PaperPlaneTiltIcon} data-testid={`${testId}-confirm-send`} onClick={() => void start()}>
                  {REPLAY_COPY.confirm}
                </Button>
                <Button size="dense" variant="ghost" onClick={() => setConfirming(null)}>
                  {REPLAY_COPY.cancel}
                </Button>
              </div>
            </div>
          </Callout>
        </div>
      ) : null}
      {problem?.key === key ? (
        <div data-testid={errorTestId}>
          <ErrorState
            sentence={problem.text}
            {...(problem.details ? { details: problem.details } : {})}
            onRetry={() => (sending.length > 0 ? setConfirming(key) : void start())}
          />
        </div>
      ) : null}
    </div>
  );
}
