import { ClockIcon, FlowArrowIcon, HandTapIcon, LightningIcon, ListBulletsIcon, PlusIcon, QueueIcon, WebhooksLogoIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { useContext, useMemo, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { WorkflowCanvasView } from "../../components/WorkflowCanvasView.tsx";
import { WORKFLOW_PAGE_COPY } from "../../copy/workflow-page.ts";
import { REPLAY_COPY, RUNS_COPY, TRIGGER_CHOOSER_COPY, TRIGGER_KINDS, WORKFLOWS_COPY, WORKFLOW_TEST_COPY, triggerTagText } from "../../copy/workflows.ts";
import type { TriggerKind } from "../../copy/workflows.ts";
import { useCan } from "../../data/permissions.ts";
import { useEnvironments } from "../../data/environments.ts";
import { replayLocked, useStudioStore } from "../../store.ts";
import { DEFAULT_CATALOG, getPaletteCatalogItems, isTriggerNodeType } from "../../types.ts";
import type { BlueprintState, PaletteNodeItem, WorkflowDefinition, WorkflowNode } from "../../types.ts";
import { Button } from "../../ui/button.tsx";
import { TriggerChooser } from "../../ui/canvas/trigger-chooser.tsx";
import type { TriggerChooserProps } from "../../ui/canvas/trigger-chooser.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { InspectorLayout } from "../../ui/inspector.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { WorkflowHeader } from "./header.tsx";
import { WorkflowMore } from "./more-menu.tsx";
import { useWorkflowInspector } from "./inspector.tsx";
import { ReplayBanner } from "./replay-banner.tsx";
import { RunsDrawer } from "./runs-drawer.tsx";
import { triggerEventChoices, triggerStepOf, workflowTriggerKind } from "./step-face.ts";
import { WorkflowTest } from "./test-run-popover.tsx";

// Story 9.1 (EXPERIENCE.md Workflows; AD-1, AD-2, AD-13; the epic's tracer): the Workflows page on the new shell.
// `/p/$project/workflows/$workflowId` shows that workflow on the canvas, with the floating header (switcher, trigger
// tag, save state, a viewer's lock) and the redesigned step cards; the selected step is `?step=`, mirrored by the store.
// The page owns its states: loading, no workflows (teaching, with New workflow), and a workflow the URL names that does
// not exist. The canvas itself is still the legacy WorkflowCanvasView, mounted here until the stories that replace its
// pieces (palette, inspector, runs drawer, test panel, toolbar) land; it draws the steps with ui/canvas.
// Story 9.8 (R8; AD-2): Runs in the header opens the runs drawer under the canvas (`?drawer=runs`); a picked run is
// replayed on the canvas, read-only, under the replay banner (`?run=`), so a reload or Back keeps both.
// Story 9.9 (R9): More in the header (more-menu.tsx) holds the canvas tools the legacy toolbar had.
// Story 13.3 (audit P0-6): the page has its h1 (PageHeader) in every state, and one New workflow: the empty state's
// action, or the switcher's item once a workflow exists.

/** The page's h1 and its one line for a newcomer. */
const header = <PageHeader title={WORKFLOW_PAGE_COPY.title} description={WORKFLOW_PAGE_COPY.description} />;

/** The same header over a workflow with steps: once the project is deployed, it says what a trigger does there. */
function CanvasHeader() {
  const projectId = useStudioStore((s) => s.activeProjectId);
  const orgId = useStudioStore((s) => s.activeOrgId);
  const deployed = useEnvironments(projectId, orgId).data?.environments.some((e) => typeof e.deployedRev === "number");
  return deployed ? <PageHeader title={WORKFLOW_PAGE_COPY.title} description={WORKFLOW_PAGE_COPY.descriptionDeployed} /> : header;
}

/** The workflows the canvas can show: the project's, or while comparing, the compared state's plus the removed ones. */
function canvasWorkflows(projectState: BlueprintState | null, diff: { fromState: BlueprintState; toState: BlueprintState } | null): WorkflowDefinition[] {
  if (!diff) return projectState?.workflows ?? [];
  const to = diff.toState.workflows ?? [];
  const toIds = new Set(to.map((w) => w.id));
  return [...to, ...(diff.fromState.workflows ?? []).filter((w) => !toIds.has(w.id))];
}

const TRIGGER_ICONS: Record<TriggerKind, Icon> = {
  manual: HandTapIcon,
  webhook: WebhooksLogoIcon,
  schedule: ClockIcon,
  queue: QueueIcon,
  event: LightningIcon,
};

/** The trigger step each kind starts with: a catalog step (its palette defaults), or a built-in one (manual, queue). */
const TRIGGER_STEP_TYPES: Record<Exclude<TriggerKind, "event">, string> = {
  manual: "trigger.manual",
  webhook: "core.webhook",
  schedule: "core.schedule",
  queue: "trigger.queue",
};

/** A step id no step of the workflow has: `trigger`, else `trigger-2`, `trigger-3`... */
function freshStepId(workflow: WorkflowDefinition): string {
  const taken = new Set(workflow.nodes.map((n) => n.id));
  if (!taken.has("trigger")) return "trigger";
  let n = 2;
  while (taken.has(`trigger-${n}`)) n += 1;
  return `trigger-${n}`;
}

/**
 * Story 9.5 (R2; AD-S2): the one op that sets how `workflow` starts. The trigger step keeps the current one's id (so its
 * edges, layout and pins stay) or is a new step at the top left; an event step is the brick's declared trigger.
 */
function setTriggerOp(
  workflow: WorkflowDefinition,
  kind: TriggerKind,
  options: {
    existing: WorkflowNode | null;
    event?: { type: string; name: string; data: PaletteNodeItem["defaultData"] };
    palette: readonly PaletteNodeItem[];
    opId: string;
  },
) {
  const { existing, event, palette, opId } = options;
  const type = kind === "event" ? (event?.type ?? "") : TRIGGER_STEP_TYPES[kind];
  const item = palette.find((p) => p.type === type);
  const label =
    kind === "event"
      ? (event?.name ?? type)
      : kind === "manual" || kind === "queue"
        ? TRIGGER_CHOOSER_COPY.stepLabel[kind]
        : (item?.label ?? triggerTagText(kind));
  const data = kind === "event" ? (event?.data ?? {}) : (item?.defaultData ?? {});
  const step: WorkflowNode = {
    id: existing?.id ?? freshStepId(workflow),
    type,
    label,
    data: structuredClone(data),
    ...(existing ? {} : { position: { x: 48, y: 48 } }),
  };
  return {
    opId,
    type: "set_workflow_trigger" as const,
    workflowId: workflow.id,
    trigger: kind === "event" ? { kind, event: type } : { kind },
    step,
  };
}

export type WorkflowsPageState =
  | { kind: "loading" }
  | { kind: "missing"; first: WorkflowDefinition }
  | { kind: "canvas"; workflows: WorkflowDefinition[]; current: WorkflowDefinition | null };

/** What the page shows for the URL's workflow id, the store's state and a replayed run's workflow. */
export function workflowsPageState(input: {
  loaded: boolean;
  workflows: WorkflowDefinition[];
  workflowId: string | null;
  activeWorkflowId: string | null;
  replayed: WorkflowDefinition | null;
}): WorkflowsPageState {
  const { loaded, workflows, workflowId, activeWorkflowId, replayed } = input;
  if (!loaded) return { kind: "loading" };
  if (replayed) return { kind: "canvas", workflows, current: replayed };
  if (workflowId) {
    const named = workflows.find((wf) => wf.id === workflowId);
    if (named) return { kind: "canvas", workflows, current: named };
    // A project with no workflows shows its empty state whatever the URL names.
    const first = workflows[0];
    return first ? { kind: "missing", first } : { kind: "canvas", workflows, current: null };
  }
  const current = workflows.find((wf) => wf.id === activeWorkflowId) ?? workflows[0] ?? null;
  return { kind: "canvas", workflows, current };
}

export function WorkflowsPage({ workflowId }: { workflowId: string | null }) {
  const projectState = useStudioStore((s) => s.projectState);
  const canvasVisualDiff = useStudioStore((s) => s.canvasVisualDiff);
  const activeWorkflowId = useStudioStore((s) => s.activeWorkflowId);
  const replayed = useStudioStore((s) => s.activeReplayRun?.historicalWorkflow ?? null);
  const syncStatus = useStudioStore((s) => s.syncStatus);
  const setActiveWorkflowId = useStudioStore((s) => s.setActiveWorkflowId);
  const selectItem = useStudioStore((s) => s.selectItem);
  const edit = useCan("edit_blueprint");
  const runTests = useCan("run_tests");
  // Story 9.8 review: a replay is read-only from the moment the URL names it (loading, failed or shown).
  // The page also renders without a query client (as StudioShell does); then the plain header stays.
  const queryClient = useContext(QueryClientContext) ?? null;
  const replaying = useStudioStore((s) => replayLocked(s));
  const runsOpen = useStudioStore((s) => s.runHistoryDrawerOpen && s.view.drawerTab === "runs");
  const replayShown = useStudioStore((s) => Boolean(s.activeReplayRun || s.replayLoading || s.replayProblem));
  const setWorkflowDrawer = useStudioStore((s) => s.setWorkflowDrawer);
  // Closing the runs drawer or exiting a replay puts focus back on Runs (the control that opened them).
  const runsButton = useRef<HTMLButtonElement>(null);
  const focusRuns = () => requestAnimationFrame(() => runsButton.current?.focus());
  // The runs drawer's empty state opens the header's Test popover (the workflow it was opened for).
  const [testOpenFor, setTestOpenFor] = useState<string | null>(null);
  const catalog = useStudioStore((s) => s.catalog);
  const commitOps = useStudioStore((s) => s.commitOps);
  const isMutating = useStudioStore((s) => s.isMutating);
  const enabledBricks = projectState?.bricks;
  const integrations = projectState?.integrations;
  const palette = useMemo(
    () =>
      getPaletteCatalogItems(
        catalog ?? DEFAULT_CATALOG,
        (enabledBricks ?? []).map((b) => b.id),
        integrations,
      ),
    [catalog, enabledBricks, integrations],
  );

  const workflows = useMemo(() => canvasWorkflows(projectState, canvasVisualDiff), [projectState, canvasVisualDiff]);
  const state = workflowsPageState({ loaded: projectState !== null, workflows, workflowId, activeWorkflowId, replayed });
  // Story 9.3: the inspector for the workflow on the canvas (a step's Settings and Test, or the workflow's details).
  const { inspector, guard, showStepTest } = useWorkflowInspector(state.kind === "canvas" ? state.current : null);

  // Story 9.7 (R6; AD-13): the header's Test runs the whole workflow as a test. Not for a viewer, during a replay or
  // while comparing, and not before the workflow has a step, each with the reason.
  const testDisabledReason = (workflow: WorkflowDefinition): string | null =>
    !runTests.allowed
      ? (runTests.reason ?? "")
      : replaying
        ? WORKFLOW_TEST_COPY.duringReplay
        : canvasVisualDiff
          ? WORKFLOW_TEST_COPY.duringCompare
          : workflow.nodes.length === 0
            ? WORKFLOW_TEST_COPY.noSteps
            : null;

  const open = (id: string) => {
    setActiveWorkflowId(id);
    selectItem({ kind: "workflow", id });
  };

  // Story 9.4 (R10; AD-S2): a rename is one rename_workflow op, so one revision and one undo; the id is kept, so the
  // URL, steps, runs and pins stay with the workflow. Not for a viewer, during a replay or while comparing.
  const renameDisabledReason = !edit.allowed
    ? edit.reason
    : replaying
      ? WORKFLOWS_COPY.renameDuringReplay
      : canvasVisualDiff
        ? WORKFLOWS_COPY.renameDuringCompare
        : null;
  const rename = (workflowId: string, name: string) => {
    if (renameDisabledReason) return;
    void commitOps([{ opId: `rename-wf-${workflowId}-${Date.now()}`, type: "rename_workflow", workflowId, name }], WORKFLOWS_COPY.renameSummary(name));
  };

  // Story 9.5: a new workflow is one add_workflow op; it opens on its 'Choose a trigger' card.
  const newWorkflowDisabledReason = !edit.allowed
    ? edit.reason
    : replaying
      ? WORKFLOWS_COPY.newWorkflowDuringReplay
      : canvasVisualDiff
        ? WORKFLOWS_COPY.newWorkflowDuringCompare
        : null;
  const createWorkflow = async () => {
    if (newWorkflowDisabledReason || isMutating) return;
    const all = projectState?.workflows ?? [];
    let n = all.length + 1;
    while (all.some((wf) => wf.id === `wf-workflow-${n}`)) n += 1;
    const id = `wf-workflow-${n}`;
    const name = WORKFLOWS_COPY.newWorkflowName(n);
    const res = await commitOps(
      [{ opId: `add-wf-${id}-${Date.now()}`, type: "add_workflow", workflow: { id, name, trigger: { kind: "manual" }, nodes: [], edges: [] } }],
      WORKFLOWS_COPY.newWorkflowSummary(name),
    );
    if (res.ok) open(id);
  };

  // Story 9.5 (R2; AD-S2, AD-13): picking a trigger is one set_workflow_trigger op, so one revision and one undo.
  const current = state.kind === "canvas" ? state.current : null;
  const isTrigger = (type: string) => isTriggerNodeType(type, catalog, integrations);
  const triggerDisabledReason = !edit.allowed
    ? edit.reason
    : replaying
      ? TRIGGER_CHOOSER_COPY.duringReplay
      : canvasVisualDiff
        ? TRIGGER_CHOOSER_COPY.duringCompare
        : null;
  const events = triggerEventChoices(palette);
  const triggerChooser = (workflow: WorkflowDefinition): Omit<TriggerChooserProps, "testId"> => {
    const existing = triggerStepOf(workflow, isTrigger);
    return {
      label: TRIGGER_CHOOSER_COPY.label,
      kinds: TRIGGER_KINDS.map((kind) => ({
        id: kind,
        ...TRIGGER_CHOOSER_COPY.kinds[kind],
        icon: TRIGGER_ICONS[kind],
        ...(kind === "event" ? { choices: events.map((e) => ({ id: e.type, name: e.name, source: e.brick })) } : {}),
      })),
      current: existing ? workflowTriggerKind(workflow, isTrigger) : null,
      currentWord: TRIGGER_CHOOSER_COPY.current,
      choicesHeading: TRIGGER_CHOOSER_COPY.eventsHeading,
      choicesLabel: TRIGGER_CHOOSER_COPY.eventsLabel,
      choicesEmpty: TRIGGER_CHOOSER_COPY.eventsEmpty,
      back: TRIGGER_CHOOSER_COPY.back,
      disabledReason: triggerDisabledReason,
      onPick: (kind, choice) => {
        if (triggerDisabledReason || isMutating || !TRIGGER_KINDS.includes(kind as TriggerKind)) return;
        const event = kind === "event" ? events.find((e) => e.type === choice) : undefined;
        if (kind === "event" && !event) return;
        const op = setTriggerOp(workflow, kind as TriggerKind, { existing, event, palette, opId: `set-trigger-${workflow.id}-${Date.now()}` });
        // Picking the trigger the workflow already has changes nothing (and keeps that step's settings).
        if (existing?.type === op.step.type) return;
        void commitOps([op], TRIGGER_CHOOSER_COPY.summary(triggerTagText(kind)));
      },
    };
  };

  if (state.kind === "loading") {
    return (
      <div data-testid="workflows-page" data-state="loading" className="flex min-w-0 flex-col gap-4">
        {header}
        <Loading label={WORKFLOWS_COPY.loading}>
          <Skeleton shape="control" className="w-full" />
          <Skeleton shape="row" className="w-1/2" />
          <Skeleton shape="row" className="w-1/3" />
          <Skeleton shape="row" className="w-1/2" />
        </Loading>
      </div>
    );
  }

  if (state.kind === "missing") {
    const first = state.first;
    return (
      <div data-testid="workflows-page" data-state="missing" className="flex min-w-0 flex-col gap-4">
        {header}
        <div className="rounded-md elev-1">
          <EmptyState
            title={WORKFLOWS_COPY.missingTitle}
            body={WORKFLOWS_COPY.missingBody(first.name)}
            action={{ label: WORKFLOWS_COPY.missingAction(first.name), icon: FlowArrowIcon, onClick: () => open(first.id) }}
          />
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="workflows-page"
      data-state={current ? "canvas" : "empty"}
      data-workflow={current?.id ?? ""}
      className="flex h-full min-h-0 min-w-0 flex-col"
    >
      <InspectorLayout storageKey="workflows" className="h-full min-h-0" inspector={inspector}>
        <div data-testid="workflows-content" className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto pr-2">
          {/* A workflow without steps shows the trigger chooser, which says it already. */}
          {queryClient && (current?.nodes.length ?? 0) > 0 ? <CanvasHeader /> : header}
          <WorkflowCanvasView
            bar={
              current ? (
                <WorkflowHeader
                  workflows={state.workflows}
                  current={current}
                  triggerKind={workflowTriggerKind(current, (type) => isTriggerNodeType(type, catalog, projectState?.integrations))}
                  syncStatus={syncStatus}
                  readOnlyReason={edit.allowed ? (replaying ? REPLAY_COPY.readOnly : null) : edit.reason}
                  onSelect={open}
                  onRename={rename}
                  renameDisabledReason={renameDisabledReason}
                  renameBusyReason={isMutating ? WORKFLOWS_COPY.renameBusy : null}
                  onNewWorkflow={() => void createWorkflow()}
                  newWorkflowDisabledReason={newWorkflowDisabledReason}
                  triggerChooser={triggerDisabledReason ? null : triggerChooser(current)}
                  runs={
                    <Button
                      variant="ghost"
                      size="dense"
                      icon={ListBulletsIcon}
                      ref={runsButton}
                      data-testid="workflow-runs-button"
                      aria-expanded={runsOpen}
                      onClick={() => setWorkflowDrawer(runsOpen ? null : "runs")}
                    >
                      {RUNS_COPY.button}
                    </Button>
                  }
                  more={({ startRename }) => (
                    <WorkflowMore
                      key={current.id}
                      workflow={current}
                      workflows={projectState?.workflows ?? []}
                      startRename={startRename}
                      renameDisabledReason={renameDisabledReason}
                      onDeleted={(nextId) => {
                        if (nextId) open(nextId);
                        else {
                          setActiveWorkflowId(null);
                          selectItem(null);
                        }
                      }}
                    />
                  )}
                  test={
                    <WorkflowTest
                      key={current.id}
                      workflow={current}
                      disabledReason={testDisabledReason(current)}
                      onShowStep={showStepTest}
                      open={testOpenFor === current.id}
                      onOpenChange={(next) => setTestOpenFor(next ? current.id : null)}
                    />
                  }
                />
              ) : null
            }
            renderEmpty={() => (
              <div data-testid="workflows-empty" className="rounded-md elev-1">
                <EmptyState
                  title={WORKFLOWS_COPY.emptyTitle}
                  body={WORKFLOWS_COPY.emptyBody}
                  action={{
                    label: WORKFLOWS_COPY.emptyAction,
                    icon: PlusIcon,
                    onClick: () => void createWorkflow(),
                    ...(newWorkflowDisabledReason ? { disabledReason: newWorkflowDisabledReason } : {}),
                  }}
                />
              </div>
            )}
            banner={replayShown ? <ReplayBanner onExit={focusRuns} /> : null}
            emptyCanvas={
              current && !replayed && !canvasVisualDiff ? (
                <section
                  aria-labelledby="choose-a-trigger-title"
                  data-testid="choose-a-trigger"
                  className="flex w-inspector-min max-w-full flex-col gap-3 rounded-md p-4 elev-2"
                >
                  <div className="flex flex-col gap-1">
                    <h2 id="choose-a-trigger-title" className="type-h2 text-text-primary">
                      {TRIGGER_CHOOSER_COPY.title}
                    </h2>
                    <p className="type-body text-text-secondary">{TRIGGER_CHOOSER_COPY.body}</p>
                  </div>
                  <TriggerChooser {...triggerChooser(current)} testId="trigger-chooser" />
                </section>
              ) : null
            }
          />
          {current && runsOpen ? (
            <RunsDrawer workflow={current} testDisabledReason={testDisabledReason(current)} onTest={() => setTestOpenFor(current.id)} onClose={focusRuns} />
          ) : null}
        </div>
      </InspectorLayout>
      {guard}
    </div>
  );
}
