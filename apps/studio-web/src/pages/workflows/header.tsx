import { FlowArrowIcon, LightningIcon, PencilSimpleIcon, PlusIcon } from "@phosphor-icons/react";
import { useState } from "react";
import type { ReactNode } from "react";
import { TRIGGER_CHOOSER_COPY, WORKFLOWS_COPY, triggerTagText } from "../../copy/workflows.ts";
import type { SyncStatus, WorkflowDefinition } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { CanvasBar, CanvasBarDivider, CanvasBarFact, CanvasNameField, CanvasReadOnly, CanvasSaveStatus, CanvasSwitcher } from "../../ui/canvas/canvas-bar.tsx";
import type { CanvasSaveState } from "../../ui/canvas/canvas-bar.tsx";
import { TriggerChooser } from "../../ui/canvas/trigger-chooser.tsx";
import type { TriggerChooserProps } from "../../ui/canvas/trigger-chooser.tsx";
import { Popover } from "../../ui/popover.tsx";

// Story 9.1 (EXPERIENCE.md Workflows, State Patterns; AD-13): the Workflows page's floating header. The workflow
// switcher, the trigger tag, the save state (Saved, Saving, Offline) and, for a viewer, the lock and the reason. Story
// 9.9: More (the page passes it in, more-menu.tsx), between Runs and Test; its Rename opens the bar's name field. Story 9.8: Runs (the page passes it
// in; it opens the runs drawer). Story 9.7: Test (the page passes it in, test-run-popover.tsx) closes the bar as its
// primary action.
// Story 9.4 (R10; AD-S2, AD-13): the switcher's menu holds Rename workflow; the name is edited in the bar and saved as
// one rename_workflow op (the page sends it). Unavailable to a viewer, during a replay or while comparing, with the reason.
// Story 9.5 (R2): the switcher's menu holds New workflow, and the trigger tag opens 'Change the trigger' (the same
// chooser as an empty workflow's card); a pick is one set_workflow_trigger op. For a viewer, during a replay or while
// comparing, the tag is a plain fact.

const SAVE_STATE: Record<SyncStatus, CanvasSaveState> = { Saved: "saved", Saving: "saving", Offline: "offline" };

export interface WorkflowHeaderProps {
  workflows: WorkflowDefinition[];
  current: WorkflowDefinition;
  /** The trigger kind the tag shows (workflowTriggerKind: the trigger step first, then the workflow record). */
  triggerKind: string;
  syncStatus: SyncStatus;
  /** Why this person can't change the workflow (a viewer), if they can't. */
  readOnlyReason: string | null;
  onSelect: (workflowId: string) => void;
  /** Renames the current workflow (a trimmed, changed, non-empty name). */
  onRename: (workflowId: string, name: string) => void;
  /** Why the workflow can't be renamed now (a viewer, a replay, compare), if it can't. */
  renameDisabledReason: string | null;
  /** Why a typed name can't be saved yet (another change is still saving): the field stays open and says so. */
  renameBusyReason: string | null;
  /** Starts a new workflow (story 9.5). */
  onNewWorkflow: () => void;
  /** Why a new workflow can't be started now (a viewer, a replay, compare), if it can't. */
  newWorkflowDisabledReason: string | null;
  /** The trigger chooser the tag opens, or null when the trigger can't be changed here (the tag is then a fact). */
  triggerChooser: Omit<TriggerChooserProps, "testId"> | null;
  /** Story 9.8: the header's Runs, before Test. */
  runs?: ReactNode;
  /** Story 9.9: the header's More, after Runs; `startRename` opens the bar's name field (focus returns to More after). */
  more?: (actions: { startRename: () => void }) => ReactNode;
  /** Story 9.7: the header's Test (primary), last in the bar. */
  test?: ReactNode;
}

/** The longest workflow name the blueprint takes. */
const WORKFLOW_NAME_MAX = 120;

export function WorkflowHeader({
  workflows,
  current,
  triggerKind,
  syncStatus,
  readOnlyReason,
  onSelect,
  onRename,
  renameDisabledReason,
  renameBusyReason,
  onNewWorkflow,
  newWorkflowDisabledReason,
  triggerChooser,
  runs,
  more,
  test,
}: WorkflowHeaderProps) {
  const [changingTrigger, setChangingTrigger] = useState(false);
  const items = workflows.some((wf) => wf.id === current.id) ? workflows : [current, ...workflows];
  const [renaming, setRenaming] = useState<string | null>(null);
  // Where the rename started (the switcher's menu or More), so Enter or Esc puts focus back there.
  const [renameFrom, setRenameFrom] = useState<"workflow-switcher" | "workflow-more-button">("workflow-switcher");
  const editing = renaming === current.id && !renameDisabledReason;

  const [busyShown, setBusyShown] = useState(false);

  const finishRename = (next: string | null, how: "enter" | "escape" | "blur"): boolean => {
    const name = next?.trim() ?? "";
    const changed = Boolean(name) && name !== current.name;
    // Story 9.4 review: a name typed while another change saves is kept, with the reason, until it can be sent.
    if (changed && renameBusyReason) {
      setBusyShown(true);
      return false;
    }
    setRenaming(null);
    setBusyShown(false);
    if (changed) onRename(current.id, name);
    // Back on the switcher after Enter or Esc, so the keyboard keeps its place; leaving the field moved focus on purpose.
    if (how !== "blur") requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-testid="${renameFrom}"]`)?.focus());
    return true;
  };

  return (
    <CanvasBar label={WORKFLOWS_COPY.barLabel} testId="workflow-bar" className="w-full">
      {editing ? (
        <CanvasNameField
          name={current.name}
          label={WORKFLOWS_COPY.renameField}
          maxLength={WORKFLOW_NAME_MAX}
          onDone={finishRename}
          message={busyShown ? renameBusyReason : null}
          testId="workflow-name-field"
        />
      ) : (
        <CanvasSwitcher
          heading={WORKFLOWS_COPY.switcherHeading}
          prefix={WORKFLOWS_COPY.switcherPrefix}
          icon={FlowArrowIcon}
          items={items.map((wf) => ({ id: wf.id, name: wf.name }))}
          current={current.id}
          onSelect={onSelect}
          actions={[
            {
              label: WORKFLOWS_COPY.newWorkflow,
              icon: PlusIcon,
              testId: "workflow-new",
              onSelect: onNewWorkflow,
              ...(newWorkflowDisabledReason ? { disabledReason: newWorkflowDisabledReason } : {}),
            },
            {
              label: WORKFLOWS_COPY.rename,
              icon: PencilSimpleIcon,
              testId: "workflow-rename",
              onSelect: () => {
                setRenameFrom("workflow-switcher");
                setRenaming(current.id);
              },
              ...(renameDisabledReason ? { disabledReason: renameDisabledReason } : {}),
            },
          ]}
          testId="workflow-switcher"
        />
      )}
      {triggerChooser ? (
        <Popover
          title={TRIGGER_CHOOSER_COPY.changeTitle}
          description={TRIGGER_CHOOSER_COPY.changeBody}
          open={changingTrigger}
          onOpenChange={setChangingTrigger}
          trigger={
            <Button
              variant="ghost"
              size="dense"
              icon={LightningIcon}
              data-testid="workflow-trigger-tag"
              aria-label={TRIGGER_CHOOSER_COPY.changeLabel(triggerTagText(triggerKind))}
              className="shrink-0"
            >
              {triggerTagText(triggerKind)}
            </Button>
          }
        >
          <TriggerChooser
            {...triggerChooser}
            onPick={(kind, choice) => {
              setChangingTrigger(false);
              triggerChooser.onPick(kind, choice);
            }}
            testId="trigger-change"
          />
        </Popover>
      ) : (
        <CanvasBarFact icon={LightningIcon} testId="workflow-trigger-tag">
          {triggerTagText(triggerKind)}
        </CanvasBarFact>
      )}
      <span className="flex-1" />
      {readOnlyReason ? (
        <>
          <CanvasReadOnly reason={readOnlyReason} testId="workflow-read-only" />
          <CanvasBarDivider />
        </>
      ) : null}
      <span className="pr-1.5">
        <CanvasSaveStatus state={SAVE_STATE[syncStatus]} testId="workflow-save-state" />
      </span>
      {runs ? <span className="shrink-0">{runs}</span> : null}
      {more ? (
        <span className="shrink-0">
          {more({
            startRename: () => {
              if (renameDisabledReason) return;
              setRenameFrom("workflow-more-button");
              setRenaming(current.id);
            },
          })}
        </span>
      ) : null}
      {test ? <span className="shrink-0 pr-0.5">{test}</span> : null}
    </CanvasBar>
  );
}
