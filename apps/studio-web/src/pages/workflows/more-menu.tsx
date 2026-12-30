import {
  ArrowDownIcon,
  ArrowUpIcon,
  ArrowCounterClockwiseIcon,
  ArrowsLeftRightIcon,
  ClipboardTextIcon,
  CopyIcon,
  DotsThreeIcon,
  PaperPlaneTiltIcon,
  PencilSimpleIcon,
  PlayIcon,
  TrashIcon,
  TreeStructureIcon,
  XIcon,
} from "@phosphor-icons/react";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useState } from "react";
import type { ReactNode } from "react";
import { errorText } from "../../copy/errors.ts";
import { MORE_COPY, REPLAY_COPY } from "../../copy/workflows.ts";
import { useCan } from "../../data/permissions.ts";
import { invalidateRuns } from "../../data/runs.ts";
import { canvasLock, canvasLockReason, useStudioStore } from "../../store.ts";
import type { WorkflowDefinition } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import { Menu } from "../../ui/menu.tsx";
import type { MenuProps } from "../../ui/menu.tsx";
import { useCanvasActions } from "./canvas-actions.ts";
import { outcomeProblem } from "./more-outcome.ts";
import type { CommitOutcome } from "./more-outcome.ts";
import { useRerunFromStep } from "./rerun.tsx";
import { DEFAULT_SAMPLE, reachesOutside, readJson } from "./test-run.ts";

// Story 9.9 (R9; EXPERIENCE.md Workflows "More (⋯) holds rename, delete, auto-layout, copy/paste, compare on canvas, and
// pinned data"; epic decision 2026-12-07: rerun from step too; owner decision 2026-12-08: 'Run for real in preview').
// Every item asks its permission (AD-13) and, when it can't run, stays in the list disabled with the reason. A write is
// one commitOps batch on the revision the menu saw (a stale base refreshes the state and is refused), so one Ctrl+Z
// undoes it through the inverse stored with its revision. Replay, compare and a suggested change's preview are read-only
// in the store (canvasLock), and every write here says so before it is tried. Deleting a workflow, and a real run or a
// rerun whose steps really send, ask first in an inline confirm under More. One alert under More shows a failure in the
// copy module's words (AD-10); after an action, focus returns to More. Story 9.10: Move step up and Move step down.

// Story 9.9 review: the steps a confirm names are worked out at render, from the workflow on the canvas, so a confirm never
// names another workflow's steps (the page also keys More on the workflow, so a switch closes it).
type Panel = { kind: "delete" } | { kind: "run-real" } | { kind: "rerun" };

export interface WorkflowMoreProps {
  workflow: WorkflowDefinition;
  /** The project's workflows (the one opened after a delete is the first one left). */
  workflows: WorkflowDefinition[];
  /** Opens the bar's name field (the header's rename). */
  startRename: () => void;
  /** Why the workflow can't be renamed now, if it can't. */
  renameDisabledReason: string | null;
  /** Opens the workflow left after a delete (null when none is left). */
  onDeleted: (nextWorkflowId: string | null) => void;
}

export function WorkflowMore({ workflow, workflows, startRename, renameDisabledReason, onDeleted }: WorkflowMoreProps) {
  const edit = useCan("edit_blueprint");
  const runTests = useCan("run_tests");
  const lock = useStudioStore((s) => canvasLock(s));
  const comparing = useStudioStore((s) => s.canvasVisualDiff);
  const currentRevision = useStudioStore((s) => s.currentRevision);
  const isMutating = useStudioStore((s) => s.isMutating);
  const commitOps = useStudioStore((s) => s.commitOps);
  const startCanvasVisualDiff = useStudioStore((s) => s.startCanvasVisualDiff);
  const clearCanvasVisualDiff = useStudioStore((s) => s.clearCanvasVisualDiff);
  const usePinnedData = useStudioStore((s) => s.usePinnedData);
  const setUsePinnedData = useStudioStore((s) => s.setUsePinnedData);
  const selection = useStudioStore((s) => s.selection);
  const environment = useStudioStore((s) => s.view.environment);
  const isRunningWorkflow = useStudioStore((s) => s.isRunningWorkflow);
  const executeWorkflowTestRun = useStudioStore((s) => s.executeWorkflowTestRun);
  const payload = useStudioStore((s) => s.testPayloadByWorkflow[workflow.id]) ?? DEFAULT_SAMPLE;
  const catalog = useStudioStore((s) => s.catalog);
  const integrations = useStudioStore((s) => s.projectState?.integrations);
  const project = useStudioStore((s) => s.activeProjectId);
  const queryClient = useContext(QueryClientContext) ?? null;
  const canvas = useCanvasActions();
  const replayedStep = selection?.kind === "node" && selection.workflowId === workflow.id ? selection.id : null;
  const rerun = useRerunFromStep(replayedStep);

  const [panel, setPanel] = useState<Panel | null>(null);
  // The page's one alert lives in the store, so the canvas's keyboard changes (a stale Ctrl+V, a refused Ctrl+Z) use it too.
  const problem = useStudioStore((s) => s.canvasAlert);
  const setProblem = useStudioStore((s) => s.setCanvasAlert);
  // Back to More; after the last workflow is deleted there is no header, so focus goes to the empty state's action.
  const focusMore = () =>
    requestAnimationFrame(() =>
      (
        document.querySelector<HTMLElement>('[data-testid="workflow-more-button"]') ??
        document.querySelector<HTMLElement>('[data-testid="workflows-empty"] button')
      )?.focus(),
    );
  // A confirm takes focus on its Cancel once the menu has closed (the menu hands focus back to More first).
  const openPanel = (next: Panel) => {
    setPanel(next);
    setTimeout(() => requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-testid="more-confirm-cancel"]')?.focus()), 0);
  };

  /** Runs an action: clears the last problem, shows a new one in the alert, and puts focus back on More. */
  const act = async (action: () => Promise<{ text: string; details?: string } | null>) => {
    setPanel(null);
    setProblem(null);
    const failed = await action();
    if (failed) setProblem(failed);
    focusMore();
  };
  const fromOutcome = (outcome: CommitOutcome | null) => (outcome ? outcomeProblem(outcome) : null);

  const name = (id: string) => workflow.nodes.find((n) => n.id === id)?.label || id;
  const lockReason = lock ? canvasLockReason(lock) : null;
  const busy = isMutating ? MORE_COPY.busy : null;
  /** Why a write to the blueprint can't run now: the role, a replay or compare, or a change still saving. */
  const writeReason = !edit.allowed ? (edit.reason ?? "") : (lockReason ?? busy);

  // Items: each one's reason, then the item.
  const autoLayoutReason = writeReason ?? (workflow.nodes.length === 0 ? MORE_COPY.noSteps : null);
  const copyReason = !edit.allowed ? (edit.reason ?? "") : !canvas || canvas.copyCount === 0 ? MORE_COPY.copyNothing : null;
  const pasteReason = writeReason ?? (!canvas || canvas.clipboardCount === 0 ? MORE_COPY.pasteNothing : null);
  // Story 9.10 (R11; WCAG 2.5.7): step order has menu actions.
  const moveReason = (direction: "up" | "down") => writeReason ?? (canvas ? canvas.moveReason[direction] : MORE_COPY.moveNothing);
  const compareReason =
    lock === "replay"
      ? MORE_COPY.compareDuringReplay
      : lock === "proposal"
        ? MORE_COPY.compareDuringProposal
        : !comparing && currentRevision < 2
          ? MORE_COPY.compareNothing
          : null;
  const pinnedReason = !runTests.allowed ? (runTests.reason ?? "") : null;
  const parsed = readJson(payload);
  const runRealReason = !runTests.allowed
    ? (runTests.reason ?? "")
    : lock === "replay"
      ? MORE_COPY.runRealDuringReplay
      : lock
        ? MORE_COPY.runRealDuringCompare
        : environment === "production"
          ? MORE_COPY.runRealProduction
          : workflow.nodes.length === 0
            ? MORE_COPY.runRealNoSteps
            : isRunningWorkflow
              ? MORE_COPY.runRealBusy
              : !parsed.ok
                ? MORE_COPY.runRealFixJson
                : null;
  const deleteReason = !edit.allowed ? (edit.reason ?? "") : lock === "replay" ? MORE_COPY.deleteDuringReplay : lock ? MORE_COPY.deleteDuringCompare : busy;

  const runRealSending = workflow.nodes.filter((n) => reachesOutside(n.type, catalog, integrations)).map((n) => n.id);

  const runReal = async () => {
    if (runRealReason || !parsed.ok) return null;
    // Owner decision 2026-12-08: a real run from the canvas always runs in preview, never on production data.
    // Story 9.9 review: pinned data never stands in for a step in a real run, so the confirm's list of senders is true.
    const res = await executeWorkflowTestRun(workflow.id, {
      triggerPayload: parsed.value,
      mode: "run",
      env: "preview",
      usePinnedOutputs: false,
      listedWorkflow: { nodes: workflow.nodes, edges: workflow.edges },
      ...(runRealSending.length > 0 ? { connectionSteps: runRealSending } : {}),
    });
    if (!res.ok) return res.code ? { text: errorText(res.code), details: `${res.code}: ${res.error}` } : { text: res.error };
    invalidateRuns(queryClient, project);
    return null;
  };

  const deleteWorkflow = async () => {
    if (deleteReason) return null;
    const res = await commitOps(
      [{ opId: `remove-wf-${workflow.id}-${Date.now()}`, type: "remove_workflow", workflowId: workflow.id }],
      MORE_COPY.deleteSummary(workflow.name),
      {
        baseRevision: currentRevision,
        onStale: "refresh",
      },
    );
    if (!res.ok) return outcomeProblem(res);
    onDeleted(workflows.find((w) => w.id !== workflow.id)?.id ?? null);
    return null;
  };

  const items: MenuProps["items"] = [
    {
      label: MORE_COPY.rename,
      icon: PencilSimpleIcon,
      testId: "more-rename",
      onSelect: startRename,
      ...(renameDisabledReason ? { disabledReason: renameDisabledReason } : {}),
    },
    {
      label: MORE_COPY.autoLayout,
      icon: TreeStructureIcon,
      testId: "more-autolayout",
      onSelect: () => void act(async () => fromOutcome((await canvas?.autoLayout()) ?? null)),
      ...(autoLayoutReason !== null ? { disabledReason: autoLayoutReason } : {}),
    },
    {
      label: MORE_COPY.copy,
      icon: CopyIcon,
      testId: "more-copy",
      ...(canvas && canvas.clipboardCount > 0 ? { description: MORE_COPY.pasteCount(canvas.clipboardCount) } : {}),
      onSelect: () => {
        canvas?.copy();
        setProblem(null);
        focusMore();
      },
      ...(copyReason !== null ? { disabledReason: copyReason } : {}),
    },
    {
      label: MORE_COPY.paste,
      icon: ClipboardTextIcon,
      testId: "more-paste",
      onSelect: () => void act(async () => fromOutcome((await canvas?.paste()) ?? null)),
      ...(pasteReason !== null ? { disabledReason: pasteReason } : {}),
    },
    ...(["up", "down"] as const).map((direction) => {
      const reason = moveReason(direction);
      return {
        label: direction === "up" ? MORE_COPY.moveUp : MORE_COPY.moveDown,
        icon: direction === "up" ? ArrowUpIcon : ArrowDownIcon,
        testId: `more-move-${direction}`,
        description: MORE_COPY.moveHelp,
        onSelect: () => void act(async () => fromOutcome((await canvas?.move(direction)) ?? null)),
        ...(reason !== null ? { disabledReason: reason } : {}),
      };
    }),
    { separator: true, key: "view" },
    {
      label: comparing && lock !== "proposal" ? MORE_COPY.compareExit : MORE_COPY.compare,
      icon: ArrowsLeftRightIcon,
      testId: "more-compare",
      onSelect: () => {
        setProblem(null);
        if (comparing) clearCanvasVisualDiff();
        else void startCanvasVisualDiff(Math.max(0, currentRevision - 1), currentRevision);
        focusMore();
      },
      ...(compareReason !== null ? { disabledReason: compareReason } : {}),
    },
    {
      label: MORE_COPY.pinned,
      testId: "more-pinned",
      description: usePinnedData ? MORE_COPY.pinnedOn : MORE_COPY.pinnedOff,
      checked: usePinnedData,
      onSelect: () => setUsePinnedData(!usePinnedData),
      ...(pinnedReason !== null ? { disabledReason: pinnedReason } : {}),
    },
    { separator: true, key: "runs" },
    {
      label: rerun.replay ? rerun.label : MORE_COPY.rerun,
      icon: ArrowCounterClockwiseIcon,
      testId: "more-rerun",
      onSelect: () => (rerun.sending.length > 0 ? openPanel({ kind: "rerun" }) : void act(rerun.start)),
      ...(rerun.reason !== null ? { disabledReason: rerun.reason } : {}),
    },
    {
      label: MORE_COPY.runReal,
      icon: PlayIcon,
      testId: "more-run-real",
      description: MORE_COPY.runRealHelp,
      onSelect: () => {
        if (runRealSending.length > 0) openPanel({ kind: "run-real" });
        else void act(runReal);
      },
      ...(runRealReason !== null ? { disabledReason: runRealReason } : {}),
    },
    { separator: true, key: "delete" },
    {
      label: MORE_COPY.delete,
      icon: TrashIcon,
      testId: "more-delete",
      danger: true,
      onSelect: () => openPanel({ kind: "delete" }),
      ...(deleteReason !== null ? { disabledReason: deleteReason } : {}),
    },
  ];

  const cancel = () => {
    setPanel(null);
    focusMore();
  };

  const confirm = ((): { title: string; body: ReactNode } | null => {
    if (!panel) return null;
    if (panel.kind === "delete") {
      const title = MORE_COPY.deleteConfirmTitle(workflow.name);
      return {
        title,
        body: (
          <Callout variant="danger" title={title}>
            <div className="flex min-w-0 flex-col gap-2">
              <p>{MORE_COPY.deleteConfirmBody(workflow.nodes.length)}</p>
              <ConfirmButtons
                confirmLabel={MORE_COPY.deleteConfirm}
                danger
                disabledReason={deleteReason}
                onConfirm={() => void act(deleteWorkflow)}
                onCancel={cancel}
              />
            </div>
          </Callout>
        ),
      };
    }
    const isRerun = panel.kind === "rerun";
    const sending = isRerun ? rerun.sending : runRealSending;
    const title = isRerun ? REPLAY_COPY.confirmTitle(sending.length) : MORE_COPY.runRealConfirmTitle(sending.length);
    return {
      title,
      body: (
        <Callout variant="warn" title={title}>
          <div className="flex min-w-0 flex-col gap-2">
            <p>{isRerun ? REPLAY_COPY.confirmBody : MORE_COPY.runRealConfirmBody}</p>
            <ul className="flex flex-col gap-1">
              {sending.map((id) => (
                <li key={id} data-testid="more-confirm-step" className="type-body text-text-primary">
                  {isRerun ? rerun.currentName(id) : name(id)}
                </li>
              ))}
            </ul>
            <ConfirmButtons
              confirmLabel={isRerun ? REPLAY_COPY.confirm : MORE_COPY.runRealConfirm}
              disabledReason={isRerun ? rerun.reason : runRealReason}
              onConfirm={() => void act(isRerun ? rerun.start : runReal)}
              onCancel={cancel}
            />
          </div>
        </Callout>
      ),
    };
  })();

  return (
    <span className="relative flex">
      <Menu
        align="end"
        trigger={<Button variant="ghost" size="dense" iconOnly icon={DotsThreeIcon} aria-label={MORE_COPY.button} data-testid="workflow-more-button" />}
        items={items}
      />
      {confirm || problem ? (
        <div className="absolute top-full right-0 z-20 mt-2 flex w-inspector-min max-w-full flex-col gap-2 rounded-md p-2 elev-3">
          {confirm ? (
            <div role="group" aria-label={confirm.title} data-testid="more-confirm" data-kind={panel?.kind}>
              {confirm.body}
            </div>
          ) : null}
          {problem ? (
            <div role="alert" data-testid="more-error" className="flex min-w-0 items-start gap-2">
              <Callout variant="danger" title={MORE_COPY.errorTitle} className="min-w-0 flex-1" {...(problem.details ? { details: problem.details } : {})}>
                {problem.text}
              </Callout>
              <Button
                variant="ghost"
                size="dense"
                iconOnly
                icon={XIcon}
                aria-label={MORE_COPY.dismiss}
                data-testid="more-error-dismiss"
                onClick={() => {
                  setProblem(null);
                  focusMore();
                }}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </span>
  );
}

function ConfirmButtons({
  confirmLabel,
  danger = false,
  disabledReason,
  onConfirm,
  onCancel,
}: {
  confirmLabel: string;
  danger?: boolean;
  disabledReason: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      <Button
        size="dense"
        variant={danger ? "danger" : "secondary"}
        icon={danger ? TrashIcon : PaperPlaneTiltIcon}
        data-testid="more-confirm-go"
        disabled={disabledReason !== null}
        disabledReason={disabledReason ?? ""}
        onClick={onConfirm}
      >
        {confirmLabel}
      </Button>
      <Button size="dense" variant="ghost" data-testid="more-confirm-cancel" onClick={onCancel}>
        {MORE_COPY.cancel}
      </Button>
    </div>
  );
}
