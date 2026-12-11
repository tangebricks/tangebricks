import { Background, BackgroundVariant, ReactFlow, ReactFlowProvider, useReactFlow, useViewport } from "@xyflow/react";
import type { Connection, Edge } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FocusEvent, ReactNode } from "react";
import { useCan } from "../data/permissions.ts";
import { sealNewSecret } from "../data/secrets.ts";
import { CANVAS_DOCK_COPY, CONNECT_COPY, WIRE_COPY } from "../copy/canvas.ts";
import { CANVAS_EDIT_COPY, COMPARE_COPY, MORE_COPY, STEP_PICKER_COPY, stepOutputLabel } from "../copy/workflows.ts";
import { describeError, errorText } from "../copy/errors.ts";
import { paletteIndex, stepFace, stepIcon } from "../pages/workflows/step-face.ts";
import {
  addStepOps,
  appOfStep,
  appSavedKey,
  bindStepKeyOp,
  firstPickable,
  newStepId,
  newStepPosition,
  stepPickerGroups,
} from "../pages/workflows/step-picker.ts";
import { stepSecretHandle, stepSecretName } from "../pages/workflows/step-settings.ts";
import { stepRunMark } from "../pages/workflows/test-run.ts";
import { CanvasDock, CanvasMinimap, ZoomCluster } from "../ui/canvas/canvas-dock.tsx";
import { ConnectDialog } from "../ui/canvas/connect-dialog.tsx";
import type { ConnectNotice, ConnectTarget } from "../ui/canvas/connect-dialog.tsx";
import { STEP_NODE_TYPES } from "../ui/canvas/step-node.tsx";
import { WIRE_EDGE_TYPES } from "../ui/canvas/wire-edge.tsx";
import type { WireEdgeData } from "../ui/canvas/wire-edge.tsx";
import { StepPicker } from "../ui/canvas/step-picker.tsx";
import type { StepPickerGroup } from "../ui/canvas/step-picker.tsx";
import { Button } from "../ui/button.tsx";
import { Field } from "../ui/field.tsx";
import { Input } from "../ui/input.tsx";
import { dismissToast, toast } from "../ui/toast.tsx";
import type { StepNodeData, StepNodeType } from "../ui/canvas/step-node.tsx";
import { canvasLock, canvasLockReason, replayLocked as replayLockedOf, useStudioStore } from "../store.ts";
import { CanvasActionsContext } from "../pages/workflows/canvas-actions.ts";
import type { CanvasActions } from "../pages/workflows/canvas-actions.ts";
import { outcomeProblem } from "../pages/workflows/more-outcome.ts";
import type { CommitOutcome } from "../pages/workflows/more-outcome.ts";
import { clearOverlaps, moveNeighbour, readingOrder, swappedLayout } from "../pages/workflows/step-order.ts";
import { Tag } from "../ui/tag.tsx";
import type { NodeLiveTelemetryState } from "../store.ts";
import { TurnOnSheet } from "../pages/_shared/turn-on-sheet.tsx";
import {
  DEFAULT_CATALOG,
  computeStudioValidationIssues,
  getCatalogNodeDefinition,
  getEffectiveNodePorts,
  getPaletteCatalogItems,
  isTriggerNodeType,
  validateWorkflowConnection,
} from "../types.ts";
import type { BlueprintState, PaletteNodeItem, WorkflowConnectionCheckResult, WorkflowDefinition, WorkflowEdge, WorkflowNode } from "../types.ts";
import { authorDisplayName, isAgentAuthor, useProjectPeople } from "../data/people.ts";

// Ensure ResizeObserver and DOMMatrixReadOnly exist in jsdom test environments for @xyflow/react
if (typeof globalThis.ResizeObserver === "undefined") {
  class PolyfillResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = PolyfillResizeObserver;
}

/**
 * Story 9.3: the open Inspector narrows the canvas, and on a narrow canvas the minimap (200 x 150) sits over steps, so
 * they can't be seen or clicked. Below this width the minimap hides; the zoom controls stay. Unmeasured (0) shows it.
 */
export const MINIMAP_MIN_CANVAS_WIDTH = 960;

export function showsMinimap(canvasWidth: number): boolean {
  return canvasWidth === 0 || canvasWidth >= MINIMAP_MIN_CANVAS_WIDTH;
}

/** The element's width, kept current as it resizes (0 until measured). */
function useElementWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [el, setEl] = useState<T | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width;
      if (typeof next === "number") setWidth(Math.round(next));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  return [setEl, width];
}

function computeEdgeItemCount(
  upstreamTelemetry: NodeLiveTelemetryState | undefined,
  sourceHandle = "out",
  downstreamTelemetry?: NodeLiveTelemetryState,
): { count: number; label: string } | null {
  if (!upstreamTelemetry || upstreamTelemetry.status !== "succeeded") {
    return null;
  }
  if (downstreamTelemetry && downstreamTelemetry.status === "skipped") {
    return null;
  }
  let parsed: unknown = {};
  try {
    parsed = JSON.parse(upstreamTelemetry.outputPreview || "{}");
  } catch {
    parsed = {};
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    if (sourceHandle !== "out") {
      const outObj = rec.out as Record<string, unknown> | undefined;
      if (outObj && typeof outObj.branch === "string" && outObj.branch !== sourceHandle) {
        return null;
      }
      if (sourceHandle in rec && rec[sourceHandle] === null) {
        return null;
      }
    }
    const portVal = sourceHandle in rec ? rec[sourceHandle] : "out" in rec ? rec.out : rec;
    const count = Array.isArray(portVal) ? portVal.length : portVal === null || portVal === undefined ? 0 : 1;
    if (count === 0 && sourceHandle !== "out") {
      return null;
    }
    return {
      count,
      label: count === 1 ? "1 item" : `${count} items`,
    };
  }
  const count = Array.isArray(parsed) ? parsed.length : 1;
  return {
    count,
    label: count === 1 ? "1 item" : `${count} items`,
  };
}

/** The first line of a run's error, for the step card. */
function firstLine(text: string): string {
  const end = text.search(/\r?\n/);
  return end === -1 ? text : text.slice(0, end);
}

export function computeDeterministicDagLayout(
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
  existingLayout?: Record<string, { x: number; y: number }>,
): Record<string, { x: number; y: number }> {
  const result: Record<string, { x: number; y: number }> = {};
  const nodeIds = new Set(nodes.map((n) => n.id));
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();

  for (const n of nodes) {
    inDegree.set(n.id, 0);
    outgoing.set(n.id, []);
  }

  for (const e of edges) {
    if (!nodeIds.has(e.source) || !nodeIds.has(e.target)) continue;
    outgoing.get(e.source)!.push(e.target);
    inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1);
  }

  const levelMap = new Map<string, number>();
  const queue: string[] = [];

  for (const n of nodes) {
    if ((inDegree.get(n.id) ?? 0) === 0) {
      levelMap.set(n.id, 0);
      queue.push(n.id);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const curr = queue[head++]!;
    const currLevel = levelMap.get(curr) ?? 0;
    for (const next of outgoing.get(curr) ?? []) {
      const candidate = Math.min(nodes.length, currLevel + 1);
      if ((levelMap.get(next) ?? -1) < candidate) {
        levelMap.set(next, candidate);
      }
      const rem = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, rem);
      if (rem === 0) {
        queue.push(next);
      }
    }
  }

  const byLevel = new Map<number, string[]>();
  for (const n of nodes) {
    const lvl = levelMap.get(n.id) ?? 0;
    const group = byLevel.get(lvl) ?? [];
    group.push(n.id);
    byLevel.set(lvl, group);
  }

  for (const [lvl, ids] of byLevel.entries()) {
    ids.forEach((id, idx) => {
      const nodeObj = nodes.find((n) => n.id === id);
      const saved = existingLayout?.[id] ?? nodeObj?.position;
      if (saved && typeof saved.x === "number" && Number.isFinite(saved.x) && typeof saved.y === "number" && Number.isFinite(saved.y)) {
        result[id] = { x: saved.x, y: saved.y };
      } else {
        // Story 9.1: ports are on the top and bottom of a step, so levels run top to bottom.
        result[id] = {
          x: idx * 300 + 48,
          y: lvl * 200 + 48,
        };
      }
    });
  }

  return result;
}

export function createSynthetic200NodeBlueprint(): BlueprintState {
  const nodes: WorkflowNode[] = [];
  const edges: WorkflowEdge[] = [];
  const layout: Record<string, { x: number; y: number }> = {};

  // 20 layers x 10 nodes = 200 nodes, 240 directed edges
  for (let i = 0; i < 200; i += 1) {
    const layer = Math.floor(i / 10);
    const row = i % 10;
    const id = `node-${i + 1}`;
    const type = i === 0 ? "trigger.manual" : i % 3 === 0 ? "transform.pick" : i % 2 === 0 ? "credit-wallet.debit" : "in-app-notifications.send";
    nodes.push({
      id,
      type,
      label: `Step ${i + 1}`,
      data: { stepIndex: i + 1, layer },
    });
    layout[id] = {
      x: layer * 320 + 48,
      y: row * 190 + 48,
    };
  }

  let edgeCount = 0;
  // 190 primary horizontal chain edges (connect each node in layer L to same row in layer L+1)
  for (let layer = 0; layer < 19; layer += 1) {
    for (let row = 0; row < 10; row += 1) {
      const srcIdx = layer * 10 + row + 1;
      const dstIdx = (layer + 1) * 10 + row + 1;
      edges.push({
        id: `e-${++edgeCount}`,
        source: `node-${srcIdx}`,
        target: `node-${dstIdx}`,
        sourceHandle: "out",
        targetHandle: "in",
      });
    }
  }
  // 50 cross-row diagonal edges across the first 10 layers -> total 240 edges
  for (let layer = 0; layer < 10; layer += 1) {
    for (let row = 0; row < 5; row += 1) {
      const srcIdx = layer * 10 + row + 1;
      const dstIdx = (layer + 1) * 10 + ((row + 1) % 10) + 1;
      edges.push({
        id: `e-${++edgeCount}`,
        source: `node-${srcIdx}`,
        target: `node-${dstIdx}`,
        sourceHandle: "out",
        targetHandle: "in",
      });
    }
  }

  return {
    schemaVersion: 2,
    project: "synthetic-200-benchmark",
    identity: "core-auth",
    bricks: [
      { id: "core-auth", config: {} },
      { id: "multi-workspace", config: {} },
      { id: "credit-wallet", config: {} },
      { id: "in-app-notifications", config: {} },
    ],
    entities: [],
    workflows: [
      {
        id: "wf-200-nodes",
        name: "200-Node Benchmark DAG",
        trigger: { kind: "manual" },
        nodes,
        edges,
      },
    ],
    secretRefs: [],
    metadata: {
      layout,
      viewport: { x: 0, y: 0, zoom: 0.75 },
    },
  };
}

/** Story 9.10: how far a focused step stays from the canvas's edges, the floating header and the dock. */
const REVEAL_GAP = 12;
/** The '+' under a step's outputs sits below its card; a revealed step keeps it in view too. */
const ADD_STEP_ROOM = 48;

/**
 * Story 9.10 (R11): where the canvas's keyboard shortcuts (F, C, Delete, Ctrl+C, Ctrl+V) apply: the canvas (its steps,
 * its header) or nowhere in particular (the page's body). Never while typing, and never inside the inspector, the step
 * picker, a popover, a menu or a dialog: there the keys belong to that layer.
 */
function isCanvasShortcutTarget(target: EventTarget | null, canvas: Element | null): boolean {
  if (!(target instanceof Element)) return true;
  if (target === document.body || target === document.documentElement) return true;
  if (target instanceof HTMLElement && target.isContentEditable) return false;
  if (
    target.closest(
      'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role=textbox], [role=combobox], [role=searchbox], [role=listbox], [role=menu], [role=dialog], [data-slot=inspector], [data-slot=step-picker], [data-slot=popover], [data-slot=dialog], [data-slot=sheet], [data-slot=menu]',
    )
  )
    return false;
  return canvas !== null && canvas.contains(target);
}

/**
 * Story 9.10: the delete toast's Undo (ui/toast; component-specs 13 "Step deleted · Undo"). It undoes through the store
 * (the inverse stored with the revision), and only while that delete is still the latest change to undo; once another
 * change is on top, the toast goes.
 */
function DeleteUndo({ revision, dismiss }: { revision: number; dismiss: () => void }) {
  const latest = useStudioStore((s) => s.undoStack[s.undoStack.length - 1]?.revision ?? null);
  const undoLastBatch = useStudioStore((s) => s.undoLastBatch);
  const setCanvasAlert = useStudioStore((s) => s.setCanvasAlert);
  const isMutating = useStudioStore((s) => s.isMutating);
  const current = latest === revision;
  useEffect(() => {
    if (!current) dismiss();
  }, [current, dismiss]);
  if (!current) return null;
  return (
    <Button
      variant="secondary"
      size="dense"
      data-testid="canvas-undo-toast-button"
      disabled={isMutating}
      disabledReason={CANVAS_EDIT_COPY.undoBusy}
      onClick={() => {
        dismiss();
        void undoLastBatch().then((res) => {
          if (!res.ok) setCanvasAlert(outcomeProblem(res));
        });
      }}
    >
      {CANVAS_EDIT_COPY.undo}
    </Button>
  );
}

/** Story 9.10: a write the 'Connect to…' dialog made that didn't land (`stale`: the workflow changed elsewhere). */
interface ConnectProblem {
  stale: boolean;
  text: string;
}

/**
 * Story 9.10: why a step can't take a wire from `from`, in the steps' names (CONNECT_COPY), never the check's own
 * wording (ids and port ids).
 */
function connectReason(check: WorkflowConnectionCheckResult, from: string, to: string): string {
  switch (check.problem) {
    case "self":
      return CONNECT_COPY.cantSelf;
    case "trigger":
      return CONNECT_COPY.cantTrigger(to);
    case "no-port":
      return CONNECT_COPY.cantPort(to);
    case "type":
      return check.sourcePort && check.targetPort
        ? CONNECT_COPY.cantType(to, check.sourcePort.dataType, check.targetPort.dataType)
        : CONNECT_COPY.cantOther(to);
    case "duplicate":
      return CONNECT_COPY.cantDuplicate(from, to);
    case "cycle":
      return CONNECT_COPY.cantCycle(from, to);
    default:
      return CONNECT_COPY.cantOther(to);
  }
}

/**
 * Story 9.10: the dock's zoom cluster (the zoom level, and zoom in and out within the canvas's limits). Its own child of
 * React Flow, so a pan or a zoom re-renders the cluster only, never the whole canvas.
 */
function DockZoom({ onFit }: { onFit: () => void }) {
  const { zoom } = useViewport();
  const reactFlow = useReactFlow();
  return (
    <ZoomCluster
      zoom={zoom}
      onZoomIn={() => void reactFlow.zoomIn()}
      onZoomOut={() => void reactFlow.zoomOut()}
      onFit={onFit}
      zoomInDisabledReason={zoom >= MAX_ZOOM - 0.001 ? CANVAS_DOCK_COPY.zoomInMax : null}
      zoomOutDisabledReason={zoom <= MIN_ZOOM + 0.001 ? CANVAS_DOCK_COPY.zoomOutMin : null}
    />
  );
}

interface InnerCanvasProps {
  workflow: WorkflowDefinition;
  layout?: Record<string, { x: number; y: number }>;
  isViewer: boolean;
  paletteItems: PaletteNodeItem[];
  /** Story 9.1: the page's floating header, over the top of the canvas. */
  overlay?: ReactNode;
  /** Story 9.5: what an empty workflow's canvas shows in its middle ('Choose a trigger'). */
  emptyCanvas?: ReactNode;
  /** Story 9.8: the replay banner, above the canvas while a run is replayed. */
  banner?: ReactNode;
  /** Story 9.10: why this person can't change the workflow (a viewer), said when a write shortcut is pressed. */
  readOnlyReason?: string | null;
}

/** Story 9.10: the canvas's zoom limits (the dock's zoom in and out stop there, with the reason). */
const MIN_ZOOM = 0.15;
const MAX_ZOOM = 2;

/** The fit a workflow opens at: Fit view's padding, at once (no glide from the default viewport). */
const INITIAL_FIT = { padding: "6.5%" } as const;

function InnerWorkflowCanvas({ workflow, layout, isViewer: viewerRole, paletteItems, overlay, emptyCanvas, banner, readOnlyReason = null }: InnerCanvasProps) {
  // Story 9.8 review: while the URL names a replayed run (loading, failed or shown) the canvas is read-only for real:
  // every guard below that stops a viewer stops a replay too (paste, Auto-Layout, wires, undo, Delete), and commitOps
  // refuses as well.
  // Story 9.9 (owner decision 2026-12-08): comparing versions and previewing a suggested change are read-only too.
  const replayLocked = useStudioStore((s) => replayLockedOf(s));
  const lock = useStudioStore((s) => canvasLock(s));
  const locked = lock !== null;
  // Story 9.9 review: the page's one alert (under More), for keyboard changes the canvas refuses or that fail.
  const setCanvasAlert = useStudioStore((s) => s.setCanvasAlert);
  const isViewer = viewerRole || locked;
  const [measureCanvas, canvasWidth] = useElementWidth<HTMLDivElement>();
  // Story 9.10: the canvas's own element (where its shortcuts apply, and where a focused step is kept in view).
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useCallback(
    (el: HTMLDivElement | null) => {
      containerRef.current = el;
      measureCanvas(el);
    },
    [measureCanvas],
  );
  const catalog = useStudioStore((s) => s.catalog);
  const projectState = useStudioStore((s) => s.projectState);
  const entities = useMemo(() => projectState?.entities ?? [], [projectState?.entities]);
  const readiness = useStudioStore((s) => s.readiness);
  const secrets = useStudioStore((s) => s.secrets);
  const selection = useStudioStore((s) => s.selection);
  const highlightedTargets = useStudioStore((s) => s.highlightedTargets);
  const people = useProjectPeople(useStudioStore((s) => s.activeProjectId));
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const nodeSearch = useStudioStore((s) => s.workflowNodeSearch);
  const isMutating = useStudioStore((s) => s.isMutating);
  const currentRevision = useStudioStore((s) => s.currentRevision);
  const canvasVisualDiff = useStudioStore((s) => s.canvasVisualDiff);
  const clearCanvasVisualDiff = useStudioStore((s) => s.clearCanvasVisualDiff);
  const activeProposalId = useStudioStore((s) => s.activeProposalId);
  const setNodeSearch = useStudioStore((s) => s.setWorkflowNodeSearch);
  const selectItem = useStudioStore((s) => s.selectItem);
  const commitOps = useStudioStore((s) => s.commitOps);
  const nodeTelemetryByWorkflow = useStudioStore((s) => s.nodeTelemetryByWorkflow);
  const prefersReducedMotion = useStudioStore((s) => s.prefersReducedMotion);
  const clearWorkflowTelemetry = useStudioStore((s) => s.clearWorkflowTelemetry);
  const activeReplayRun = useStudioStore((s) => s.activeReplayRun);
  const lastTestRun = useStudioStore((s) => s.lastTestRunByWorkflow[workflow.id] ?? null);
  const pinnedStepOutputs = useStudioStore((s) => s.pinnedStepOutputs);
  const pinnedOutputsByWorkflow = useStudioStore((s) => s.pinnedOutputsByWorkflow);
  const loadWorkflowPins = useStudioStore((s) => s.loadWorkflowPins);

  useEffect(() => {
    void loadWorkflowPins(workflow.id);
  }, [workflow.id, loadWorkflowPins]);

  const isReplayMode = Boolean(activeReplayRun) || replayLocked;

  const wfTelemetry = useMemo(
    () => (activeReplayRun ? activeReplayRun.nodeMap : (nodeTelemetryByWorkflow[workflow.id] ?? {})),
    [activeReplayRun, nodeTelemetryByWorkflow, workflow.id],
  );

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const reactFlow = useReactFlow();

  // Local positions ref for 60fps dragging + throttled (<= 4/sec) set_metadata persistence
  const localPositionsRef = useRef<Record<string, { x: number; y: number }>>({});
  const lastLayoutFlushRef = useRef<number>(0);
  const pendingLayoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedEdgeIds, setSelectedEdgeIds] = useState<string[]>([]);
  const [clipboardNodes, setClipboardNodes] = useState<Array<{ node: WorkflowNode; position: { x: number; y: number } }>>([]);
  // Story 9.10: the delete toast (ui/toast) on screen, closed when the canvas goes or shows another workflow.
  const undoToastRef = useRef<string | number | null>(null);
  useEffect(() => {
    return () => {
      if (undoToastRef.current !== null) dismissToast(undoToastRef.current);
      undoToastRef.current = null;
    };
  }, [workflow.id]);

  // Active wire connection / port validation state
  const activeConnectSourceRef = useRef<{
    nodeId: string;
    handleId: string;
  } | null>(null);
  const [wireSourceValue, setWireSourceValue] = useState<string>("");
  const [wireTargetValue, setWireTargetValue] = useState<string>("");
  const [wireValidationError, setWireValidationError] = useState<string | null>(null);
  // Story 9.10: 'Connect to…' for a step's output (the first output until another is chosen).
  const [connect, setConnect] = useState<{ stepId: string; output: string | null } | null>(null);
  // Story 9.10: what the dialog's last connect or Remove did, said inside the dialog.
  const [connectNotice, setConnectNotice] = useState<ConnectNotice | null>(null);
  const setLiveAnnouncement = useStudioStore((s) => s.setLiveAnnouncement);

  /** The reason a change can't be made here (a lock, then the role), shown in the page's alert; null when it can. */
  const refuseWrite = useCallback((): boolean => {
    const reason = lock ? canvasLockReason(lock) : viewerRole ? readOnlyReason : null;
    if (!lock && !viewerRole) return false;
    if (reason) setCanvasAlert({ text: reason });
    return true;
  }, [lock, viewerRole, readOnlyReason, setCanvasAlert]);

  const handleOpenConnectMenu = useCallback(
    (nodeId: string) => {
      if (refuseWrite()) return;
      setConnect({ stepId: nodeId, output: null });
    },
    [refuseWrite],
  );

  useEffect(() => {
    const onOpenConnectEvent = (e: Event) => {
      const custom = e as CustomEvent<{ nodeId?: string }>;
      if (custom.detail?.nodeId) handleOpenConnectMenu(custom.detail.nodeId);
    };
    window.addEventListener("studio:open-connect-menu", onOpenConnectEvent);
    return () => window.removeEventListener("studio:open-connect-menu", onOpenConnectEvent);
  }, [handleOpenConnectMenu]);

  const handleFocusAdjacentNode = useCallback(
    (nodeId: string, direction: "next" | "prev") => {
      if (workflow.nodes.length === 0) return;
      let targetId: string | undefined;
      if (direction === "next") {
        const downEdge = workflow.edges.find((e) => e.source === nodeId);
        if (downEdge) {
          targetId = downEdge.target;
        } else {
          const idx = workflow.nodes.findIndex((n) => n.id === nodeId);
          const nextNode = workflow.nodes[(idx + 1) % workflow.nodes.length];
          targetId = nextNode?.id;
        }
      } else {
        const upEdge = workflow.edges.find((e) => e.target === nodeId);
        if (upEdge) {
          targetId = upEdge.source;
        } else {
          const idx = workflow.nodes.findIndex((n) => n.id === nodeId);
          const prevNode = workflow.nodes[(idx - 1 + workflow.nodes.length) % workflow.nodes.length];
          targetId = prevNode?.id;
        }
      }
      if (targetId) {
        selectItem({
          kind: "node",
          id: targetId,
          workflowId: workflow.id,
        });
        const el = document.querySelector<HTMLElement>(`[data-testid="canvas-node-${targetId}"]`);
        el?.focus({ preventScroll: true });
      }
    },
    [workflow.nodes, workflow.edges, workflow.id, selectItem],
  );

  // Clear local position overrides when workflow changes or server layout updates
  const layoutJson = JSON.stringify(layout ?? {});
  useEffect(() => {
    localPositionsRef.current = {};
  }, [workflow.id, layoutJson]);

  const basePositions = useMemo(() => computeDeterministicDagLayout(workflow.nodes, workflow.edges, layout), [workflow.nodes, workflow.edges, layout]);

  const positions = useMemo(() => ({ ...basePositions, ...localPositionsRef.current }), [basePositions]);

  const persistLayoutCoalesced = useCallback(
    (nextLayoutPatch: Record<string, { x: number; y: number }>, flushImmediate: boolean) => {
      if (isViewer || workflow.id === "wf-200-nodes") return;
      const mergedLayout = {
        ...layout,
        ...basePositions,
        ...localPositionsRef.current,
        ...nextLayoutPatch,
      };
      const doCommit = () => {
        lastLayoutFlushRef.current = Date.now();
        void commitOps(
          [
            {
              opId: `layout-${workflow.id}-${Date.now()}`,
              type: "set_metadata",
              metadata: { layout: mergedLayout },
            },
          ],
          `Update node layout in ${workflow.name}`,
        );
      };

      if (pendingLayoutTimerRef.current) {
        clearTimeout(pendingLayoutTimerRef.current);
        pendingLayoutTimerRef.current = null;
      }

      const elapsed = Date.now() - lastLayoutFlushRef.current;
      if (flushImmediate || elapsed >= 250) {
        doCommit();
      } else {
        pendingLayoutTimerRef.current = setTimeout(doCommit, 250 - elapsed);
      }
    },
    [isViewer, workflow.id, workflow.name, layout, basePositions, commitOps],
  );

  const deleteSingleNodeRef = useRef<(nodeId: string) => void>(() => {});
  const handleDeleteNodeFromCard = useCallback((nodeId: string) => {
    deleteSingleNodeRef.current(nodeId);
  }, []);
  // Story 9.10: a wire's Remove (the selected wire's control, and 'Connect to…').
  const removeWireRef = useRef<(edgeId: string) => void>(() => {});
  const handleRemoveWire = useCallback((edgeId: string) => {
    removeWireRef.current(edgeId);
  }, []);

  const handleToggleMultiSelect = useCallback((nodeId: string, additive: boolean) => {
    setSelectedNodeIds((prev) => {
      if (!additive) {
        return [nodeId];
      }
      return prev.includes(nodeId) ? prev.filter((id) => id !== nodeId) : [...prev, nodeId];
    });
  }, []);

  const handlePortHover = useCallback(
    (targetNodeId: string, targetPortId: string, side: "input" | "output") => {
      const src = activeConnectSourceRef.current;
      if (!src || side !== "input") return;
      if (src.nodeId === targetNodeId) return;
      const check = validateWorkflowConnection(workflow, src.nodeId, src.handleId, targetNodeId, targetPortId, catalog, entities, projectState?.integrations);
      if (!check.ok && check.reason) {
        setWireValidationError(check.reason);
      } else {
        setWireValidationError(null);
      }
    },
    [workflow, catalog, entities],
  );

  const handlePortLeave = useCallback(() => {
    // Keep error banner visible if selected in wire bar; otherwise keep last drag error briefly
  }, []);

  const validationIssues = useMemo(() => computeStudioValidationIssues(projectState, catalog, secrets, readiness), [projectState, catalog, secrets, readiness]);

  const issueByNode = useMemo(() => {
    const map = new Map<string, string>();
    for (const need of readiness.needs) {
      const prefix = `workflows.${workflow.id}.nodes.`;
      if (need.path.startsWith(prefix)) {
        const nodeId = need.path.slice(prefix.length);
        map.set(nodeId, need.message);
      }
    }
    for (const iss of validationIssues) {
      if (iss.workflowId === workflow.id && iss.nodeId && !map.has(iss.nodeId)) {
        map.set(iss.nodeId, iss.message);
      }
    }
    return map;
  }, [readiness.needs, validationIssues, workflow.id]);

  // Compute Workflow Visual Diff overlay for active workflow when canvasVisualDiff is active
  const workflowVisualDiff = useMemo(() => {
    if (!canvasVisualDiff) return null;
    const wfDiff = canvasVisualDiff.diff.workflows;
    const updatedWf = wfDiff.updated.find((u) => u.id === workflow.id);
    const addedWf = wfDiff.added.find((w) => w.id === workflow.id);
    const removedWf = wfDiff.removed.find((w) => w.id === workflow.id);

    const addedNodes = new Map<string, WorkflowNode>();
    const removedNodes = new Map<string, WorkflowNode>();
    const changedNodeIds = new Set<string>();
    const addedEdges = new Map<string, WorkflowEdge>();
    const removedEdges = new Map<string, WorkflowEdge>();

    if (addedWf) {
      for (const n of addedWf.nodes) addedNodes.set(n.id, n);
      for (const e of addedWf.edges) addedEdges.set(e.id, e);
    } else if (removedWf) {
      for (const n of removedWf.nodes) removedNodes.set(n.id, n);
      for (const e of removedWf.edges) removedEdges.set(e.id, e);
    } else if (updatedWf) {
      for (const n of updatedWf.nodesAdded) addedNodes.set(n.id, n);
      for (const n of updatedWf.nodesRemoved) removedNodes.set(n.id, n);
      for (const n of updatedWf.nodesUpdated) changedNodeIds.add(n.id);
      for (const e of updatedWf.edgesAdded) addedEdges.set(e.id, e);
      for (const e of updatedWf.edgesRemoved) removedEdges.set(e.id, e);
    }

    return {
      addedNodes,
      removedNodes,
      changedNodeIds,
      addedEdges,
      removedEdges,
    };
  }, [canvasVisualDiff, workflow.id]);

  const effectiveCanvasNodes = useMemo<WorkflowNode[]>(() => {
    if (!workflowVisualDiff || workflowVisualDiff.removedNodes.size === 0) {
      return workflow.nodes;
    }
    const existingIds = new Set(workflow.nodes.map((n) => n.id));
    const ghosts: WorkflowNode[] = [];
    for (const rn of workflowVisualDiff.removedNodes.values()) {
      if (!existingIds.has(rn.id)) {
        ghosts.push(rn);
      }
    }
    return [...workflow.nodes, ...ghosts];
  }, [workflow.nodes, workflowVisualDiff]);

  // Story 9.1: each step is the ui/canvas step card. Its face (kind, icon, name, summary, ports) comes from the page's
  // mapping; the step in the URL is lit; a builder renames it on the card as one revision.
  const paletteByType = useMemo(() => paletteIndex(paletteItems), [paletteItems]);

  const handleActivateStep = useCallback(
    (nodeId: string, additive: boolean) => {
      handleToggleMultiSelect(nodeId, additive);
      selectItem({ kind: "node", id: nodeId, workflowId: workflow.id });
    },
    [handleToggleMultiSelect, selectItem, workflow.id],
  );

  const handleOpenStep = useCallback(
    (nodeId: string) => {
      handleActivateStep(nodeId, false);
      setTimeout(() => {
        // Story 9.3: Enter opens the step's inspector and moves focus into it.
        document.querySelector<HTMLElement>("[data-slot=inspector]")?.focus();
      }, 0);
    },
    [handleActivateStep],
  );

  const handleRenameStep = useCallback(
    (nodeId: string, name: string) => {
      // A rename writes the live blueprint: not for a viewer, during a replay, while comparing or reviewing a proposal,
      // or while another change is still saving.
      if (isViewer || isReplayMode || workflowVisualDiff || isMutating) return;
      void commitOps(
        [{ opId: `rename-step-${nodeId}-${Date.now()}`, type: "update_node", workflowId: workflow.id, nodeId, label: name }],
        `Rename step to ${name}`,
        { baseRevision: currentRevision, onStale: "refresh" },
      ).then((res) => {
        if (!res.ok) setCanvasAlert(res.stale ? { text: CANVAS_EDIT_COPY.stale } : outcomeProblem(res));
      });
    },
    [isViewer, isReplayMode, workflowVisualDiff, isMutating, commitOps, workflow.id, currentRevision, setCanvasAlert],
  );

  // Story 9.6 (R3; EXPERIENCE.md Workflows; component-specs 18): the '+' under each output opens the step picker there.
  // Picking a step sends one change: the step, the edge from that output and its place below it. A step from an off
  // brick opens the turn-on sheet (story 9.11); an app step with no connection asks for its key in place.
  const canAddSteps = !isViewer && !isReplayMode && !workflowVisualDiff;
  const loadProjectSecrets = useStudioStore((s) => s.loadProjectSecrets);
  const [picker, setPicker] = useState<{ stepId: string; portId: string; anchor: HTMLButtonElement } | null>(null);
  const [pickerSearch, setPickerSearch] = useState("");
  const [pickerActive, setPickerActive] = useState("");
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [pickerFocus, setPickerFocus] = useState<HTMLElement | null>(null);
  const [connectApp, setConnectApp] = useState<{
    app: string;
    appName: string;
    stepId: string;
    stepType: string;
    stepName: string;
    authType: string;
  } | null>(null);
  const pickerGroups = useMemo(() => stepPickerGroups(paletteItems, pickerSearch), [paletteItems, pickerSearch]);
  // Story 9.11: an off brick's step picked at a '+': the turn-on sheet is open for its brick, and the '+' gets focus back.
  const [turnOn, setTurnOn] = useState<{ brickId: string; type: string; stepId: string; portId: string; opener: HTMLElement } | null>(null);

  const closePicker = useCallback(() => {
    setPicker(null);
    setConnectApp(null);
    setPickerError(null);
  }, []);

  // A picker for a step that is gone (removed, another workflow, a replay) closes.
  useEffect(() => {
    if (picker && (!canAddSteps || !workflow.nodes.some((n) => n.id === picker.stepId))) closePicker();
  }, [picker, canAddSteps, workflow.nodes, closePicker]);

  const handleOpenPicker = useCallback(
    (stepId: string, portId: string, anchor: HTMLButtonElement) => {
      setPicker({ stepId, portId, anchor });
      setPickerSearch("");
      setPickerActive(firstPickable(stepPickerGroups(paletteItems, ""))?.type ?? "");
      setPickerError(null);
      setPickerFocus(null);
      setConnectApp(null);
    },
    [paletteItems],
  );

  const handlePickerSearch = (next: string) => {
    setPickerSearch(next);
    setPickerError(null);
    setPickerActive(firstPickable(stepPickerGroups(paletteItems, next))?.type ?? "");
  };

  /**
   * Closes the picker once the new step is on the canvas, with focus on its card (Tab then reaches its '+'). A step
   * placed past the canvas's edge is brought into view, at the zoom the builder chose.
   */
  const focusNewStep = (stepId: string) => {
    let frames = 0;
    const tryFocus = () => {
      const card = document.querySelector<HTMLElement>(`[data-testid="canvas-node-${stepId}"]`);
      if (card || frames > 30) {
        if (card) revealCard(card);
        setPickerFocus(card);
        closePicker();
        return;
      }
      frames += 1;
      requestAnimationFrame(tryFocus);
    };
    requestAnimationFrame(tryFocus);
  };

  /** Story 9.11: focuses a step's card once it is on the canvas (after the turn-on sheet adds it), brought into view. */
  const focusCardWhenShown = (stepId: string) => {
    let frames = 0;
    const tryFocus = () => {
      const card = document.querySelector<HTMLElement>(`[data-testid="canvas-node-${stepId}"]`);
      if (card) {
        revealCard(card);
        card.focus();
        return;
      }
      if (frames > 30) return;
      frames += 1;
      requestAnimationFrame(tryFocus);
    };
    requestAnimationFrame(tryFocus);
  };

  /**
   * Story 9.10 (EXPERIENCE.md Accessibility Floor: "focus is never obscured", WCAG 2.4.11): pans the canvas, at the zoom
   * the builder chose and without motion (a keyboard action), until `card` and the '+' under it are clear of the canvas's
   * edges, the floating header and the dock. A focus that made the browser scroll the canvas's pane is undone first (React
   * Flow places the steps itself).
   */
  const revealCard = useCallback(
    (card: HTMLElement) => {
      const pane = card.closest<HTMLElement>(".react-flow");
      if (!pane) return;
      if (pane.scrollTop !== 0 || pane.scrollLeft !== 0) {
        pane.scrollTop = 0;
        pane.scrollLeft = 0;
      }
      const view = pane.getBoundingClientRect();
      if (view.height === 0) return; // not laid out (jsdom)
      const box = card.getBoundingClientRect();
      const header = containerRef.current?.querySelector<HTMLElement>("[data-slot=canvas-overlay]")?.getBoundingClientRect();
      const dock = containerRef.current?.querySelector<HTMLElement>("[data-slot=canvas-dock]")?.getBoundingClientRect();
      const top = (header && header.height > 0 ? header.bottom : view.top) + REVEAL_GAP;
      const bottom = view.bottom - REVEAL_GAP;
      let dy = 0;
      let dx = 0;
      if (box.top < top) dy = top - box.top;
      else if (box.bottom + ADD_STEP_ROOM > bottom) dy = Math.max(top - box.top, bottom - (box.bottom + ADD_STEP_ROOM));
      if (box.left < view.left + REVEAL_GAP) dx = view.left + REVEAL_GAP - box.left;
      else if (box.right > view.right - REVEAL_GAP) dx = Math.max(view.left + REVEAL_GAP - box.left, view.right - REVEAL_GAP - box.right);
      if (dock && dock.height > 0) {
        const moved = { top: box.top + dy, bottom: box.bottom + dy + ADD_STEP_ROOM, left: box.left + dx, right: box.right + dx };
        const overlaps = moved.left < dock.right + REVEAL_GAP && moved.right > dock.left && moved.bottom > dock.top - REVEAL_GAP && moved.top < dock.bottom;
        if (overlaps) dy -= moved.bottom - (dock.top - REVEAL_GAP);
      }
      // The card's top never goes under the header: a card taller than the room left shows its top (its name).
      dy = Math.max(dy, top - box.top);
      if (dx === 0 && dy === 0) return;
      const viewport = reactFlow.getViewport();
      void reactFlow.setViewport({ x: viewport.x + dx, y: viewport.y + dy, zoom: viewport.zoom });
    },
    [reactFlow],
  );

  // One pick at a time: a second Enter or click while the first is saving does nothing.
  const pickBusy = useRef(false);

  const handlePick = async (type: string) => {
    if (!picker || !canAddSteps || pickBusy.current) return;
    const item = paletteItems.find((p) => p.type === type);
    if (!item) return;
    // One alert while another change saves; nothing is added and no sheet opens.
    if (useStudioStore.getState().isMutating) {
      setPickerError(STEP_PICKER_COPY.busy);
      return;
    }
    const source = workflow.nodes.find((n) => n.id === picker.stepId);
    if (!source) return;
    if (item.sourceKind === "brick" && !item.isBrickEnabled && item.brickId) {
      // Story 9.11 (R4): 'Turn on first' opens the turn-on sheet in place of the picker, with the step as an extra op of
      // its confirm batch. A step this output can't feed says so in the picker and opens nothing.
      const plan = planPickedStep(item, source, picker);
      if (!plan.ok) {
        setPickerError(plan.error);
        return;
      }
      openTurnOn({ brickId: item.brickId, type: item.type, stepId: picker.stepId, portId: picker.portId, opener: picker.anchor });
      closePicker();
      return;
    }
    pickBusy.current = true;
    try {
      await addPickedStep(item, source);
    } finally {
      pickBusy.current = false;
    }
  };

  /**
   * What adding `item` after `from`'s output sends, on the workflow as it is now: the step's id, the edge from that
   * output (into the step's main input, else the first input the output can feed) and its place below that output.
   * Without `bind`, no key; an output that can't feed the step gives the picker's sentence instead.
   */
  const planPickedStep = (
    item: PaletteNodeItem,
    source: WorkflowNode,
    from: { stepId: string; portId: string },
    bind?: { ref: string; secretName: string },
  ): { ok: true; stepId: string; ops: Array<Record<string, unknown>> } | { ok: false; error: string } => {
    const stepId = newStepId(workflow, item.type);
    const inputs = getCatalogNodeDefinition(item.type, catalog, projectState?.integrations).inputs.map((p) => p.id);
    const candidates = inputs.length === 0 ? ["in"] : [...inputs.filter((id) => id === "in"), ...inputs.filter((id) => id !== "in")];
    const draft = { ...workflow, nodes: [...workflow.nodes, { id: stepId, type: item.type, label: item.label, data: item.defaultData }] };
    const checks = candidates.map((port) => ({
      port,
      check: validateWorkflowConnection(draft, from.stepId, from.portId, stepId, port, catalog, entities, projectState?.integrations),
    }));
    const fit = checks.find((c) => c.check.ok) ?? checks[0]!;
    const { port: targetPort, check } = fit;
    if (!check.ok) return { ok: false, error: STEP_PICKER_COPY.cantConnect(item.label, check.reason ?? "") };
    const outputs = getEffectiveNodePorts(source, catalog, entities, projectState?.integrations).outputs;
    const portIndex = Math.max(
      0,
      outputs.findIndex((p) => p.id === from.portId),
    );
    const at = positions[from.stepId] ?? { x: 48, y: 48 };
    const position = newStepPosition(at, portIndex, Math.max(1, outputs.length), Object.values(positions));
    const { ops } = addStepOps({
      workflow,
      item,
      from,
      targetPort: check.targetPort?.id ?? targetPort,
      position,
      ...(bind ? { bind } : {}),
      stamp: Date.now(),
    });
    return { ok: true, stepId, ops };
  };

  const addPickedStep = async (item: PaletteNodeItem, source: WorkflowNode) => {
    if (!picker) return;
    const baseRevision = currentRevision;
    const from = { stepId: picker.stepId, portId: picker.portId };
    // The connection is checked before any key is looked up: a step this output can't feed asks for nothing.
    const check = planPickedStep(item, source, from);
    if (!check.ok) {
      setPickerError(check.error);
      return;
    }
    // An app step uses a key already saved for its app (the project's secrets are loaded first: the store only has them
    // after a visit to Connections), bound in the same revision; with none, the picker asks for one once it is added.
    const app = appOfStep(item);
    let savedKey: string | null = null;
    if (app) {
      try {
        await loadProjectSecrets();
      } catch {
        // Without the list, the project's declared handles still count; a new key never overwrites one (stepSecretHandle).
      }
      const state = useStudioStore.getState();
      savedKey = appSavedKey(app, state.secrets, state.projectState?.secretRefs ?? []);
    }
    const plan = savedKey ? planPickedStep(item, source, from, { ref: savedKey, secretName: stepSecretName(item.type) }) : check;
    if (!plan.ok) {
      setPickerError(plan.error);
      return;
    }
    const { stepId, ops } = plan;
    // On the revision the picker showed: if the workflow changed meanwhile (an agent's edit), nothing is added and the
    // builder picks again on the current one.
    const res = await commitOps(ops, STEP_PICKER_COPY.summary(item.label, source.label ?? source.id), { baseRevision, onStale: "refresh" });
    if (!res.ok) {
      setPickerError(res.stale ? STEP_PICKER_COPY.stale : describeError(res.error).text);
      return;
    }
    selectItem({ kind: "node", id: stepId, workflowId: workflow.id });
    if (app && !savedKey) {
      setConnectApp({ app, appName: item.brickDisplayName ?? app, stepId, stepType: item.type, stepName: item.label, authType: item.authType ?? "api_key" });
      return;
    }
    focusNewStep(stepId);
  };

  /**
   * Connect inline: the key is sealed under a fresh handle of this step (scoped by workflow, never one in use, as the
   * Inspector's Save does) and bound to the step in one revision, so Ctrl+Z unbinds it.
   */
  const handleConnectApp = async (value: string): Promise<string | null> => {
    if (!connectApp) return null;
    // Create-only, after the saved secrets load: a handle in use is never overwritten (story 10.4 review).
    const sealed = await sealNewSecret((taken) => stepSecretHandle(workflow.id, connectApp.stepId, taken), {
      kind: connectApp.authType === "hmac_webhook_only" ? "webhook_secret" : "api_key",
      label: STEP_PICKER_COPY.connectTitle(connectApp.appName),
      appOrBrick: connectApp.app,
      value,
    });
    if (!sealed.ok) return sealed.code ? errorText(sealed.code) : describeError(sealed.error).text;
    const ref = sealed.ref;
    const bound = await commitOps(
      [bindStepKeyOp(connectApp.stepId, { ref, secretName: stepSecretName(connectApp.stepType) }, Date.now())],
      STEP_PICKER_COPY.connectTitle(connectApp.appName),
    );
    if (!bound.ok) return describeError(bound.error).text;
    focusNewStep(connectApp.stepId);
    return null;
  };

  // Story 9.11: the step the turn-on sheet adds, planned on the workflow as it is now, so a confirm refused as stale
  // (the sheet stays open on the server's state) adds it with a fresh id and place.
  const turnOnItem = turnOn ? paletteItems.find((p) => p.type === turnOn.type) : undefined;
  const turnOnSource = turnOn ? workflow.nodes.find((n) => n.id === turnOn.stepId) : undefined;
  const turnOnPlan = turnOn && turnOnItem && turnOnSource ? planPickedStep(turnOnItem, turnOnSource, { stepId: turnOn.stepId, portId: turnOn.portId }) : null;
  const turnOnStep = turnOnPlan?.ok ? turnOnPlan : null;
  // Where focus goes when the sheet closes without adding the step: the '+' it was picked at, else (that step is gone)
  // its source's card, else the canvas's first step. Read when the sheet closes, so it is never a stale element.
  const turnOnOpener = useRef<{ opener: HTMLElement; stepId: string } | null>(null);
  const turnOnAdded = useRef(false);
  const turnOnReturnFocus = useCallback((): HTMLElement | null => {
    const from = turnOnOpener.current;
    if (from?.opener.isConnected) return from.opener;
    const root = containerRef.current;
    if (!root) return null;
    const card = from ? root.querySelector<HTMLElement>(`[data-testid="canvas-node-${CSS.escape(from.stepId)}"]`) : null;
    return card ?? root.querySelector<HTMLElement>("[aria-roledescription=step]");
  }, []);
  // The sheet's final focus: nothing when the step was added (its card takes focus), else the place above.
  const turnOnFinalFocus = useCallback(() => (turnOnAdded.current ? false : (turnOnReturnFocus() ?? true)), [turnOnReturnFocus]);
  // A sheet whose step can no longer be added (its step removed, a replay, the output can't feed it now) closes, says
  // why in the page's alert, and gives focus back.
  const turnOnGone = turnOn !== null && (!canAddSteps || !turnOnStep);
  const turnOnGoneReason = !turnOnGone || !canAddSteps ? null : turnOnPlan && !turnOnPlan.ok ? turnOnPlan.error : STEP_PICKER_COPY.stale;
  useEffect(() => {
    if (!turnOnGone) return;
    setTurnOn(null);
    if (turnOnGoneReason) setCanvasAlert({ text: turnOnGoneReason });
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active && active !== document.body && active.isConnected) return;
      turnOnReturnFocus()?.focus();
    });
  }, [turnOnGone, turnOnGoneReason, setCanvasAlert, turnOnReturnFocus]);
  const openTurnOn = (next: { brickId: string; type: string; stepId: string; portId: string; opener: HTMLElement }) => {
    turnOnOpener.current = { opener: next.opener, stepId: next.stepId };
    turnOnAdded.current = false;
    setTurnOn(next);
  };
  const closeTurnOn = (turnedOn: string | null) => {
    const added = turnedOn && turnOnStep ? turnOnStep.stepId : null;
    turnOnAdded.current = added !== null;
    setTurnOn(null);
    if (added) {
      // On: the new step is selected and its card takes focus, as after any pick.
      selectItem({ kind: "node", id: added, workflowId: workflow.id });
      focusCardWhenShown(added);
    }
    // Cancel: the sheet's final focus puts focus back on the '+' (turnOnFinalFocus).
  };

  // The output the sheet's step hangs off ("yes"), named only when its step has more than one.
  const turnOnOutput = (() => {
    if (!turnOn || !turnOnSource) return undefined;
    const outputs = getEffectiveNodePorts(turnOnSource, catalog, entities, projectState?.integrations).outputs;
    const port = outputs.find((p) => p.id === turnOn.portId);
    return outputs.length > 1 ? stepOutputLabel(turnOn.portId, port?.label) : undefined;
  })();

  const pickerSource = picker ? workflow.nodes.find((n) => n.id === picker.stepId) : undefined;
  const pickerSourceName = pickerSource ? pickerSource.label?.trim() || pickerSource.id : "";
  const pickerOutput = (() => {
    if (!picker || !pickerSource) return undefined;
    const outputs = getEffectiveNodePorts(pickerSource, catalog, entities, projectState?.integrations).outputs;
    const port = outputs.find((p) => p.id === picker.portId);
    return outputs.length > 1 ? stepOutputLabel(picker.portId, port?.label) : undefined;
  })();

  const pickerRows: StepPickerGroup[] = pickerGroups.map((group) => ({
    id: group.id,
    heading: group.heading,
    rows: group.items.map((item) => {
      const off = item.sourceKind === "brick" && !item.isBrickEnabled && item.brickId;
      const brick = item.brickDisplayName ?? item.brickId ?? "";
      return {
        id: item.type,
        name: item.label,
        line: item.summary,
        icon: stepIcon(item.type, item.role, item),
        ...(off
          ? {
              off: {
                mark: STEP_PICKER_COPY.offMark,
                reason: STEP_PICKER_COPY.offReason(brick),
                action: <span data-testid={`step-picker-turn-on-${item.brickId}`}>{STEP_PICKER_COPY.offAction(brick)}</span>,
              },
            }
          : {}),
      };
    }),
  }));

  const baseRfNodes = useMemo<Array<StepNodeType>>(() => {
    const ghostLayout = computeDeterministicDagLayout(
      effectiveCanvasNodes,
      [...workflow.edges, ...(workflowVisualDiff ? [...workflowVisualDiff.removedEdges.values()] : [])],
      { ...canvasVisualDiff?.fromState.metadata?.layout, ...layout },
    );
    const placeOf = (id: string) => localPositionsRef.current[id] ?? basePositions[id] ?? ghostLayout[id] ?? { x: 48, y: 48 };
    // Story 9.10 (R11): the steps in the canvas's reading order, so Tab moves through them as they are laid out.
    const byId = new Map(effectiveCanvasNodes.map((n) => [n.id, n]));
    const ordered = readingOrder(
      effectiveCanvasNodes.map((n) => n.id),
      Object.fromEntries(effectiveCanvasNodes.map((n) => [n.id, placeOf(n.id)])),
    ).map((id) => byId.get(id)!);
    return ordered.map((node) => {
      const pos = placeOf(node.id);
      const role = getCatalogNodeDefinition(node.type, catalog, projectState?.integrations).role;
      const effectivePorts = getEffectiveNodePorts(node, catalog, entities, projectState?.integrations);
      const issueMsg = issueByNode.get(node.id);
      const highlightKey = `node:${workflow.id}:${node.id}`;
      const fallbackHighlightKey = `node:${node.id}`;
      const highlight = highlightedTargets[highlightKey] ?? highlightedTargets[fallbackHighlightKey];
      const authorFromData = typeof node.data?.lastAuthor === "string" ? node.data.lastAuthor : undefined;
      const effectiveAuthor = highlight?.author ?? authorFromData;
      const isLit = selection?.kind === "node" && selection.id === node.id;
      const isMultiSelected = selectedNodeIds.includes(node.id);

      let diffStatus: "added" | "removed" | "changed" | null = null;
      if (workflowVisualDiff) {
        if (workflowVisualDiff.removedNodes.has(node.id)) {
          diffStatus = "removed";
        } else if (workflowVisualDiff.addedNodes.has(node.id)) {
          diffStatus = "added";
        } else if (workflowVisualDiff.changedNodeIds.has(node.id)) {
          diffStatus = "changed";
        }
      }
      // Story 9.1 review: the card changes the live blueprint only outside a replay, a compare or a proposal review, and
      // (for a rename) not while a change is still saving.
      const editable = !isViewer && !isReplayMode && !workflowVisualDiff;
      const telemetry = wfTelemetry[node.id];

      const data: StepNodeData = {
        stepId: node.id,
        face: stepFace(node, role, effectivePorts, paletteByType.get(node.type)),
        run: telemetry
          ? {
              status: telemetry.status,
              durationMs: telemetry.durationMs,
              ...(telemetry.status === "failed" && telemetry.errorStack ? { detail: firstLine(telemetry.errorStack) } : {}),
              // Story 9.7: what a test run did with the step (not sent, sent for real, not run).
              ...(() => {
                const mark = stepRunMark(node.id, telemetry, activeReplayRun ? null : lastTestRun);
                return mark ? { mark } : {};
              })(),
            }
          : undefined,
        issue: issueMsg,
        review: diffStatus,
        author: effectiveAuthor
          ? { label: authorDisplayName(effectiveAuthor, userId, people), agent: highlight?.isAgent ?? isAgentAuthor(effectiveAuthor) }
          : undefined,
        pinned: Boolean(pinnedOutputsByWorkflow[workflow.id]?.[node.id] || pinnedStepOutputs[`${workflow.id}:${node.id}`] || pinnedStepOutputs[node.id]),
        highlighted: Boolean(highlight),
        lit: isLit,
        multiSelected: isMultiSelected,
        reducedMotion: prefersReducedMotion,
        connectable: !isViewer && !isReplayMode && diffStatus !== "removed",
        onActivate: handleActivateStep,
        onOpen: handleOpenStep,
        onFocusAdjacent: handleFocusAdjacentNode,
        // Story 9.10: C always answers; on a locked or read-only canvas it says why in the page's alert.
        onConnect: handleOpenConnectMenu,
        ...(editable ? { onDelete: handleDeleteNodeFromCard } : {}),
        ...(editable && !isMutating ? { onRename: handleRenameStep } : {}),
        ...(canAddSteps && diffStatus !== "removed"
          ? {
              addStep: {
                always: !workflow.edges.some((e) => e.source === node.id),
                openPort: picker?.stepId === node.id ? picker.portId : null,
                onOpen: handleOpenPicker,
              },
            }
          : {}),
        onPortHover: handlePortHover,
        onPortLeave: handlePortLeave,
      };

      return {
        id: node.id,
        type: "step" as const,
        position: pos,
        selected: isLit || isMultiSelected,
        focusable: false,
        draggable: !isViewer && !isReplayMode && diffStatus !== "removed",
        connectable: !isViewer && !isReplayMode && diffStatus !== "removed",
        data,
      };
    });
  }, [
    effectiveCanvasNodes,
    workflow.edges,
    workflow.id,
    basePositions,
    layout,
    canvasVisualDiff?.fromState.metadata?.layout,
    workflowVisualDiff,
    catalog,
    entities,
    projectState?.integrations,
    paletteByType,
    issueByNode,
    highlightedTargets,
    people,
    userId,
    selection,
    selectedNodeIds,
    isViewer,
    isReplayMode,
    isMutating,
    handlePortHover,
    handlePortLeave,
    handleActivateStep,
    handleOpenStep,
    handleRenameStep,
    handleOpenConnectMenu,
    handleFocusAdjacentNode,
    handleDeleteNodeFromCard,
    wfTelemetry,
    lastTestRun,
    activeReplayRun,
    pinnedOutputsByWorkflow,
    pinnedStepOutputs,
    prefersReducedMotion,
    canAddSteps,
    picker,
    handleOpenPicker,
  ]);

  useEffect(() => {
    try {
      reactFlow.setNodes((prev) => {
        const prevById = new Map(prev.map((n) => [n.id, n]));
        return baseRfNodes.map((nextNode) => {
          const existing = prevById.get(nextNode.id);
          if (!existing) return nextNode;
          return {
            ...nextNode,
            ...(existing.measured ? { measured: existing.measured } : {}),
          };
        });
      });
    } catch {
      // Ignore in non-mounted jsdom environments
    }
  }, [baseRfNodes, reactFlow]);

  const edgeItemCounts = useMemo(() => {
    const map = new Map<string, { count: number; label: string }>();
    for (const edge of workflow.edges) {
      const upstream = wfTelemetry[edge.source];
      const downstream = wfTelemetry[edge.target];
      const computed = computeEdgeItemCount(upstream, edge.sourceHandle ?? "out", downstream);
      if (computed) {
        map.set(edge.id, computed);
      }
    }
    return map;
  }, [workflow.edges, wfTelemetry]);

  // Story 9.1: the selected step's outgoing edges are part of its lit state: platinum, with a slow dash flow (none under
  // reduced motion).
  const litStepId = selection?.kind === "node" ? selection.id : null;

  const wiresEditable = !isViewer && !isReplayMode && !workflowVisualDiff;
  const rfEdges = useMemo<Edge[]>(() => {
    const stepName = (id: string) => {
      const node = workflow.nodes.find((n) => n.id === id);
      return node?.label?.trim() || id;
    };
    const activeEdges: Edge[] = workflow.edges.map((edge) => {
      const isEdgeSelected = selectedEdgeIds.includes(edge.id);
      // Story 9.10: a wire draws as ui/canvas's wire; while selected on an editable canvas it shows its Remove.
      const wire: WireEdgeData = wiresEditable
        ? { onRemove: handleRemoveWire, removeLabel: WIRE_COPY.remove(stepName(edge.source), stepName(edge.target)) }
        : {};
      const isLitEdge = litStepId !== null && edge.source === litStepId;
      const isAddedEdge = workflowVisualDiff?.addedEdges.has(edge.id) ?? false;
      const itemInfo = edgeItemCounts.get(edge.id);
      const isTraversed = Boolean(itemInfo);
      return {
        id: edge.id,
        type: "wire",
        data: wire,
        source: edge.source,
        target: edge.target,
        sourceHandle: edge.sourceHandle ?? "out",
        targetHandle: edge.targetHandle ?? "in",
        selected: isEdgeSelected,
        animated: (isLitEdge || isAddedEdge || wfTelemetry[edge.target]?.status === "running") && !prefersReducedMotion,
        ...(itemInfo ? { label: itemInfo.label } : {}),
        style: {
          // Story 9.12: token colours (an added or traversed wire is ok, a selected one info).
          stroke:
            isAddedEdge || isTraversed
              ? "var(--color-status-ok)"
              : isEdgeSelected
                ? "var(--color-status-info)"
                : isLitEdge
                  ? "var(--color-platinum)"
                  : "var(--color-border-4)",
          strokeWidth: isAddedEdge || isEdgeSelected || isTraversed ? 2.5 : isLitEdge ? 1.75 : 1.5,
        },
      };
    });

    if (workflowVisualDiff && workflowVisualDiff.removedEdges.size > 0) {
      const activeIds = new Set(workflow.edges.map((e) => e.id));
      for (const remEdge of workflowVisualDiff.removedEdges.values()) {
        if (!activeIds.has(remEdge.id)) {
          activeEdges.push({
            id: remEdge.id,
            type: "wire",
            source: remEdge.source,
            target: remEdge.target,
            sourceHandle: remEdge.sourceHandle ?? "out",
            targetHandle: remEdge.targetHandle ?? "in",
            selected: false,
            animated: false,
            style: {
              stroke: "var(--color-status-danger)",
              strokeWidth: 2,
              strokeDasharray: "6 4",
            },
          });
        }
      }
    }

    return activeEdges;
  }, [
    workflow.edges,
    workflow.nodes,
    selectedEdgeIds,
    litStepId,
    workflowVisualDiff,
    edgeItemCounts,
    wfTelemetry,
    prefersReducedMotion,
    wiresEditable,
    handleRemoveWire,
  ]);

  const handleNodeDrag = useCallback(
    (_event: unknown, node: StepNodeType) => {
      const rounded = {
        x: Math.round(node.position.x),
        y: Math.round(node.position.y),
      };
      localPositionsRef.current[node.id] = rounded;
      persistLayoutCoalesced({ [node.id]: rounded }, false);
    },
    [persistLayoutCoalesced],
  );

  const handleNodeDragStop = useCallback(
    (_event: unknown, node: StepNodeType) => {
      const rounded = {
        x: Math.round(node.position.x),
        y: Math.round(node.position.y),
      };
      localPositionsRef.current[node.id] = rounded;
      persistLayoutCoalesced({ [node.id]: rounded }, true);
    },
    [persistLayoutCoalesced],
  );

  const checkIsValidConnection = useCallback(
    (conn: Edge | Connection) => {
      const res = validateWorkflowConnection(
        workflow,
        conn.source ?? "",
        conn.sourceHandle,
        conn.target ?? "",
        conn.targetHandle,
        catalog,
        entities,
        projectState?.integrations,
      );
      if (!res.ok && res.reason) {
        setWireValidationError(res.reason);
      } else {
        setWireValidationError(null);
      }
      return res.ok;
    },
    [workflow, catalog, entities],
  );

  /** `report` says a problem somewhere else than the page's alert (the 'Connect to…' dialog says it itself). */
  const handleConnect = useCallback(
    async (conn: Connection, report?: (problem: ConnectProblem) => void): Promise<boolean> => {
      if (isViewer || isMutating || !conn.source || !conn.target) return false;
      const check = validateWorkflowConnection(
        workflow,
        conn.source,
        conn.sourceHandle,
        conn.target,
        conn.targetHandle,
        catalog,
        entities,
        projectState?.integrations,
      );
      if (!check.ok) {
        setWireValidationError(check.reason ?? "Incompatible port connection");
        return false;
      }
      setWireValidationError(null);
      const sourceHandle = check.sourcePort?.id ?? conn.sourceHandle ?? "out";
      const targetHandle = check.targetPort?.id ?? conn.targetHandle ?? "in";
      const baseEdgeId = `e-${conn.source}-${sourceHandle}-${conn.target}-${targetHandle}`;
      let edgeId = baseEdgeId;
      let suffix = 2;
      while (workflow.edges.some((e) => e.id === edgeId)) {
        edgeId = `${baseEdgeId}-${suffix}`;
        suffix += 1;
      }

      const name = (id: string) => workflow.nodes.find((n) => n.id === id)?.label?.trim() || id;
      // Story 9.10: on the revision the canvas showed; a stale base refreshes the workflow and says so.
      const res = await commitOps(
        [
          {
            opId: `connect-${edgeId}-${Date.now()}`,
            type: "connect_edges",
            workflowId: workflow.id,
            edges: [
              {
                id: edgeId,
                source: conn.source,
                target: conn.target,
                sourceHandle,
                targetHandle,
              },
            ],
          },
        ],
        CANVAS_EDIT_COPY.connectSummary(name(conn.source), name(conn.target)),
        { baseRevision: useStudioStore.getState().currentRevision, onStale: "refresh" },
      );
      if (!res.ok) {
        const problem = res.stale ? { text: CANVAS_EDIT_COPY.stale } : outcomeProblem(res);
        if (report) report({ stale: Boolean(res.stale), text: problem?.text ?? "" });
        else setCanvasAlert(problem);
      }
      return res.ok;
    },
    [isViewer, isMutating, workflow, catalog, entities, commitOps, setCanvasAlert],
  );

  // Interactive toolbar Wire Connector validation & execution
  const wirePreviewCheck = useMemo(() => {
    if (!wireSourceValue || !wireTargetValue) return null;
    const [srcNodeId, srcPortId] = wireSourceValue.split("::");
    const [dstNodeId, dstPortId] = wireTargetValue.split("::");
    if (!srcNodeId || !dstNodeId) return null;
    return validateWorkflowConnection(workflow, srcNodeId, srcPortId, dstNodeId, dstPortId, catalog, entities, projectState?.integrations);
  }, [wireSourceValue, wireTargetValue, workflow, catalog, entities]);

  useEffect(() => {
    if (wirePreviewCheck && !wirePreviewCheck.ok && wirePreviewCheck.reason) {
      setWireValidationError(wirePreviewCheck.reason);
    } else if (wirePreviewCheck && wirePreviewCheck.ok) {
      setWireValidationError(null);
    }
  }, [wirePreviewCheck]);

  // Story 9.12: why Connect Wire is off, said under it (a lock or the role, a save, a missing port, then the ports' check).
  const wireConnectReason: string | null = isViewer
    ? ((lock ? canvasLockReason(lock) : readOnlyReason) ?? WIRE_COPY.readOnly)
    : isMutating
      ? WIRE_COPY.busy
      : !wireSourceValue || !wireTargetValue
        ? WIRE_COPY.pickBoth
        : wirePreviewCheck && !wirePreviewCheck.ok
          ? (wirePreviewCheck.reason ?? CONNECT_COPY.cantOther(wireTargetValue.split("::")[0] ?? ""))
          : null;

  const handleWireBarConnect = async () => {
    if (!wireSourceValue || !wireTargetValue || !wirePreviewCheck?.ok) return;
    const [srcNodeId, srcPortId] = wireSourceValue.split("::");
    const [dstNodeId, dstPortId] = wireTargetValue.split("::");
    if (!srcNodeId || !dstNodeId) return;
    setWireSourceValue("");
    setWireTargetValue("");
    await handleConnect({
      source: srcNodeId,
      sourceHandle: srcPortId ?? "out",
      target: dstNodeId,
      targetHandle: dstPortId ?? "in",
    });
  };

  const copyIds = useMemo(
    () =>
      (selectedNodeIds.length > 0 ? selectedNodeIds : selection?.kind === "node" ? [selection.id] : []).filter((id) => workflow.nodes.some((n) => n.id === id)),
    [selectedNodeIds, selection, workflow.nodes],
  );

  const handleCopySelected = useCallback((): number => {
    const effectiveIds = copyIds;
    if (effectiveIds.length === 0) return 0;

    const copied: Array<{ node: WorkflowNode; position: { x: number; y: number } }> = [];
    for (const id of effectiveIds) {
      const node = workflow.nodes.find((n) => n.id === id);
      if (node) {
        copied.push({
          node: structuredClone(node),
          position: positions[id] ?? { x: 120, y: 120 },
        });
      }
    }
    if (copied.length > 0) {
      setClipboardNodes(copied);
    }
    return copied.length;
  }, [copyIds, workflow.nodes, positions]);

  const handlePasteClipboard = useCallback(async (): Promise<CommitOutcome | null> => {
    if (isViewer || isMutating || clipboardNodes.length === 0) return null;
    const workflowHasTrigger = workflow.nodes.some((n) => isTriggerNodeType(n.type, catalog, projectState?.integrations));
    const stamp = Date.now();
    const ops: Array<Record<string, unknown>> = [];
    const nextLayout: Record<string, { x: number; y: number }> = {
      ...layout,
      ...positions,
    };
    const newSelectedIds: string[] = [];

    let pastedIndex = 0;
    for (const item of clipboardNodes) {
      if (workflowHasTrigger && isTriggerNodeType(item.node.type, catalog, projectState?.integrations)) {
        continue;
      }
      pastedIndex += 1;
      const baseSlug = item.node.id.replace(/-copy-\d+$/, "");
      let candidateId = `${baseSlug}-copy-${pastedIndex}`;
      let suffix = pastedIndex;
      while (workflow.nodes.some((n) => n.id === candidateId) || newSelectedIds.includes(candidateId)) {
        suffix += 1;
        candidateId = `${baseSlug}-copy-${suffix}`;
      }

      const newNode: WorkflowNode = {
        id: candidateId,
        type: item.node.type,
        label: `${item.node.label ?? item.node.id} (Copy)`,
        data: structuredClone(item.node.data ?? {}),
      };

      ops.push({
        opId: `paste-node-${candidateId}-${stamp}`,
        type: "add_node",
        workflowId: workflow.id,
        node: newNode,
      });

      nextLayout[candidateId] = {
        x: item.position.x + 40 * pastedIndex,
        y: item.position.y + 40 * pastedIndex,
      };
      newSelectedIds.push(candidateId);
    }

    if (ops.length === 0) return null;

    ops.push({
      opId: `paste-layout-${stamp}`,
      type: "set_metadata",
      metadata: { layout: nextLayout },
    });

    // Story 9.9: one revision, undone with one Ctrl+Z through its stored inverse; a stale base refreshes and is refused.
    const res = await commitOps(ops, MORE_COPY.pasteSummary(newSelectedIds.length), { baseRevision: currentRevision, onStale: "refresh" });
    // A stale base: the canvas now shows the latest workflow, and the paste is asked for again (Ctrl+V and More alike).
    if (!res.ok && res.stale) return { ok: false, error: MORE_COPY.pasteStale };
    if (res.ok) {
      setSelectedNodeIds(newSelectedIds);
      if (newSelectedIds[0]) {
        selectItem({
          kind: "node",
          id: newSelectedIds[0],
          workflowId: workflow.id,
        });
      }
    }
    return res.ok ? { ok: true } : res;
  }, [isViewer, isMutating, clipboardNodes, workflow.nodes, workflow.id, catalog, layout, positions, commitOps, selectItem, currentRevision]);

  /**
   * Removes steps and wires as one revision on the revision the canvas shows (a stale base refreshes it and says so), then
   * shows the toast with Undo (story 9.10: ui/toast). Undo replays the inverse stored with the revision (AD-S2), so the
   * canvas builds no inverse ops of its own.
   */
  const removeItems = useCallback(
    async (nodeIds: string[], edgeIds: string[], report?: (problem: ConnectProblem) => void): Promise<boolean> => {
      if (isViewer || isMutating || isReplayMode) return false;
      const stamp = Date.now();
      const forwardOps: Array<Record<string, unknown>> = [];
      const removedNodes: WorkflowNode[] = [];
      let disconnected = 0;

      for (const edgeId of edgeIds) {
        const existingEdge = workflow.edges.find((e) => e.id === edgeId);
        if (existingEdge && !nodeIds.includes(existingEdge.source) && !nodeIds.includes(existingEdge.target)) {
          forwardOps.push({
            opId: `del-edge-${edgeId}-${stamp}`,
            type: "disconnect_edge",
            workflowId: workflow.id,
            edgeId,
          });
          disconnected += 1;
        }
      }

      for (const nodeId of nodeIds) {
        const existingNode = workflow.nodes.find((n) => n.id === nodeId);
        if (!existingNode) continue;
        removedNodes.push(existingNode);
        forwardOps.push({
          opId: `del-node-${nodeId}-${stamp}`,
          type: "remove_node",
          workflowId: workflow.id,
          nodeId,
        });
      }

      if (forwardOps.length === 0) return false;

      const res = await commitOps(forwardOps, CANVAS_EDIT_COPY.deleteSummary(removedNodes.length, disconnected), {
        baseRevision: useStudioStore.getState().currentRevision,
        onStale: "refresh",
      });
      if (!res.ok) {
        const problem = res.stale ? { text: CANVAS_EDIT_COPY.stale } : outcomeProblem(res);
        if (report) report({ stale: Boolean(res.stale), text: problem?.text ?? "" });
        else setCanvasAlert(problem);
        return false;
      }
      setSelectedNodeIds([]);
      setSelectedEdgeIds([]);
      const names = removedNodes.map((n) => n.label?.trim() || n.id);
      const message =
        removedNodes.length > 0 && disconnected > 0
          ? CANVAS_EDIT_COPY.deletedBoth(removedNodes.length, disconnected)
          : removedNodes.length > 0
            ? CANVAS_EDIT_COPY.deleted(names)
            : CANVAS_EDIT_COPY.disconnected(disconnected);
      if (undoToastRef.current !== null) dismissToast(undoToastRef.current);
      const revision = res.revision;
      undoToastRef.current = toast(message, {
        testId: "canvas-undo-toast",
        action: (dismiss) => <DeleteUndo revision={revision} dismiss={dismiss} />,
      });
      return true;
    },
    [isViewer, isMutating, isReplayMode, workflow.edges, workflow.nodes, workflow.id, commitOps, setCanvasAlert],
  );

  const handleDeleteSelected = useCallback(
    async (explicitNodeId?: string) => {
      const nodeIds = explicitNodeId ? [explicitNodeId] : selectedNodeIds.length > 0 ? selectedNodeIds : selection?.kind === "node" ? [selection.id] : [];
      const edgeIds = explicitNodeId ? [] : [...selectedEdgeIds];
      if (nodeIds.length === 0 && edgeIds.length === 0) return;
      await removeItems(nodeIds, edgeIds);
    },
    [removeItems, selectedNodeIds, selectedEdgeIds, selection],
  );

  useEffect(() => {
    deleteSingleNodeRef.current = (nodeId: string) => {
      void handleDeleteSelected(nodeId);
    };
    removeWireRef.current = (edgeId: string) => {
      const edge = workflow.edges.find((e) => e.id === edgeId);
      void removeItems([], [edgeId]).then((ok) => {
        if (!ok || !edge) return;
        const name = (id: string) => workflow.nodes.find((n) => n.id === id)?.label?.trim() || id;
        setLiveAnnouncement(CANVAS_EDIT_COPY.removedWire(name(edge.source), name(edge.target)));
      });
    };
  }, [handleDeleteSelected, removeItems, workflow.edges, workflow.nodes, setLiveAnnouncement]);

  // Story 9.10: what 'Connect to…' offers for the chosen output: the steps that can take the wire (in reading order,
  // the ones that can't with the reason) and the wires already leaving it.
  const connectData = useMemo(() => {
    if (!connect) return null;
    const sourceNode = workflow.nodes.find((n) => n.id === connect.stepId);
    if (!sourceNode) return null;
    const name = (n: WorkflowNode) => n.label?.trim() || n.id;
    const outputs = getEffectiveNodePorts(sourceNode, catalog, entities, projectState?.integrations).outputs;
    const ports = outputs.length > 0 ? outputs : [{ id: "out", label: undefined as string | undefined }];
    const output = ports.find((p) => p.id === connect.output)?.id ?? ports[0]!.id;
    const order = readingOrder(
      workflow.nodes.map((n) => n.id),
      positions,
    );
    const targets: ConnectTarget[] = [];
    for (const id of order) {
      const target = workflow.nodes.find((n) => n.id === id);
      if (!target || target.id === sourceNode.id) continue;
      const inputs = getEffectiveNodePorts(target, catalog, entities, projectState?.integrations).inputs;
      // A trigger takes no wires.
      if (inputs.length === 0) continue;
      for (const port of inputs) {
        const check = validateWorkflowConnection(workflow, sourceNode.id, output, target.id, port.id, catalog, entities, projectState?.integrations);
        targets.push({
          stepId: target.id,
          port: port.id,
          name: name(target),
          ...(inputs.length > 1 ? { portLabel: port.label ?? port.id } : {}),
          ...(check.ok ? {} : { reason: connectReason(check, name(sourceNode), name(target)) }),
        });
      }
    }
    const wires = workflow.edges
      .filter((e) => e.source === sourceNode.id && (e.sourceHandle ?? "out") === output)
      .map((e) => {
        const to = workflow.nodes.find((n) => n.id === e.target);
        return { edgeId: e.id, to: to ? name(to) : e.target };
      });
    return {
      sourceNode,
      sourceName: name(sourceNode),
      outputs: ports.map((p) => ({ id: p.id, label: stepOutputLabel(p.id, p.label) })),
      output,
      targets,
      wires,
    };
  }, [connect, workflow, catalog, entities, projectState?.integrations, positions]);

  // A 'Connect to…' for a step that is gone, or on a canvas that became read-only, closes.
  useEffect(() => {
    if (connect && (!connectData || !wiresEditable)) setConnect(null);
  }, [connect, connectData, wiresEditable]);

  /** Closes 'Connect to…' and puts focus back on the step it was opened from. */
  const closeConnect = useCallback(() => {
    const stepId = connect?.stepId;
    setConnect(null);
    setConnectNotice(null);
    if (!stepId) return;
    setTimeout(() => {
      document
        .querySelector<HTMLElement>(`[data-testid="canvas-node-${stepId}"], [data-testid="workflow-outline-step-${stepId}"]`)
        ?.focus({ preventScroll: true });
    }, 0);
  }, [connect?.stepId]);

  // The dialog stays open until a wire is made: a problem (a stale base, a failed save) is said inside it, by its list.
  const connectProblem = (problem: ConnectProblem) =>
    setConnectNotice({ tone: "alert", text: problem.stale ? CONNECT_COPY.stale : CONNECT_COPY.failed(problem.text) });

  const handleConnectTo = async (targetId: string, port: string) => {
    if (!connectData) return;
    const { sourceNode, sourceName, output } = connectData;
    setConnectNotice(null);
    const ok = await handleConnect({ source: sourceNode.id, sourceHandle: output, target: targetId, targetHandle: port }, connectProblem);
    if (!ok) return;
    closeConnect();
    const target = workflow.nodes.find((n) => n.id === targetId);
    setLiveAnnouncement(CANVAS_EDIT_COPY.connected(sourceName, target?.label?.trim() || targetId));
  };

  /** The dialog's Remove: one revision, with the toast's Undo; what happened is said inside the dialog. */
  const handleConnectRemoveWire = (edgeId: string) => {
    const to = connectData?.wires.find((w) => w.edgeId === edgeId)?.to ?? "";
    setConnectNotice(null);
    void removeItems([], [edgeId], connectProblem).then((ok) => {
      if (ok) setConnectNotice({ tone: "status", text: CONNECT_COPY.removed(to) });
    });
  };

  const handleAutoLayout = async (): Promise<CommitOutcome | null> => {
    if (isViewer || isMutating || workflow.nodes.length === 0) return null;
    const freshDagLayout = computeDeterministicDagLayout(workflow.nodes, workflow.edges);
    const mergedLayout = {
      ...layout,
      ...freshDagLayout,
    };
    localPositionsRef.current = freshDagLayout;
    const res = await commitOps(
      [
        {
          opId: `autolayout-${workflow.id}-${Date.now()}`,
          type: "set_metadata",
          metadata: { layout: mergedLayout },
        },
      ],
      MORE_COPY.autoLayoutSummary(workflow.name),
      { baseRevision: currentRevision, onStale: "refresh" },
    );
    return res.ok ? { ok: true } : res;
  };

  // Story 9.10 (R11; WCAG 2.5.7): step order has menu actions. The selected step swaps places with the step before or
  // after it in reading order, as one layout revision on the revision the canvas shows.
  const order = useMemo(
    () =>
      readingOrder(
        workflow.nodes.map((n) => n.id),
        positions,
      ),
    [workflow.nodes, positions],
  );
  const movingStep = selection?.kind === "node" && workflow.nodes.some((n) => n.id === selection.id) ? selection.id : null;
  const moveReason = (direction: "up" | "down"): string | null =>
    !movingStep ? MORE_COPY.moveNothing : moveNeighbour(order, movingStep, direction) ? null : direction === "up" ? MORE_COPY.moveFirst : MORE_COPY.moveLast;

  const handleMoveStep = async (direction: "up" | "down"): Promise<CommitOutcome | null> => {
    if (isViewer || isMutating || !movingStep) return null;
    const other = moveNeighbour(order, movingStep, direction);
    if (!other) return null;
    // A drag's save still waiting is folded into this one (its place is in localPositionsRef), so it can't land after the
    // swap and undo it.
    if (pendingLayoutTimerRef.current) {
      clearTimeout(pendingLayoutTimerRef.current);
      pendingLayoutTimerRef.current = null;
    }
    const before = { ...layout, ...basePositions, ...localPositionsRef.current };
    const sizes: Record<string, { width: number; height: number } | undefined> = {};
    for (const id of Object.keys(before)) {
      const measured = reactFlow.getNode(id)?.measured;
      if (measured?.width && measured.height) sizes[id] = { width: measured.width, height: measured.height };
    }
    // Swap the two places, then nudge any card the swap left over another (cards differ in height).
    const next = clearOverlaps(swappedLayout(before, movingStep, other), [movingStep, other], sizes);
    const step = workflow.nodes.find((n) => n.id === movingStep);
    const changed: Record<string, { x: number; y: number }> = {};
    for (const [id, at] of Object.entries(next)) {
      const was = before[id];
      if (!was || was.x !== at.x || was.y !== at.y) changed[id] = at;
    }
    localPositionsRef.current = { ...localPositionsRef.current, ...changed };
    const res = await commitOps(
      [{ opId: `move-${workflow.id}-${movingStep}-${Date.now()}`, type: "set_metadata", metadata: { layout: next } }],
      MORE_COPY.moveSummary(step?.label?.trim() || movingStep, direction),
      { baseRevision: currentRevision, onStale: "refresh" },
    );
    if (!res.ok) {
      localPositionsRef.current = {};
      return res.stale ? { ok: false, error: MORE_COPY.moveStale } : res;
    }
    return { ok: true };
  };

  // Story 9.9: what the header's More menu uses (it is rendered over the canvas, inside this provider).
  const canvasActions: CanvasActions = {
    copyCount: copyIds.length,
    clipboardCount: clipboardNodes.length,
    copy: handleCopySelected,
    paste: handlePasteClipboard,
    autoLayout: handleAutoLayout,
    moveReason: { up: moveReason("up"), down: moveReason("down") },
    move: handleMoveStep,
  };

  const handleFitView = useCallback(() => {
    try {
      reactFlow.fitView({ duration: 150, padding: "6.5%" }); // v13 reads bare numbers as px; 6.5% equals the v12 padding 0.15
    } catch {
      // Ignore in non-layouted jsdom environments
    }
  }, [reactFlow]);

  // The first workflow is fitted by ReactFlow's fitView prop as its steps are measured, before they are shown: animating
  // from the default viewport moved the steps under the pointer just after they appeared (a double-click on a step's
  // name right after a reload landed where the step had been). Switching to another workflow still glides to it.
  const fittedWorkflowRef = useRef(workflow.id);
  useEffect(() => {
    if (fittedWorkflowRef.current === workflow.id) return;
    fittedWorkflowRef.current = workflow.id;
    handleFitView();
  }, [workflow.id, handleFitView]);

  const handleFocusNodeByQuery = useCallback(
    (q: string) => {
      const trimmed = q.trim().toLowerCase();
      if (!trimmed) return;
      const found = workflow.nodes.find(
        (n) => n.id.toLowerCase().includes(trimmed) || (n.label ?? "").toLowerCase().includes(trimmed) || n.type.toLowerCase().includes(trimmed),
      );
      if (found) {
        selectItem({ kind: "node", id: found.id, workflowId: workflow.id });
        const pos = positions[found.id];
        if (pos) {
          try {
            reactFlow.setCenter(pos.x + 112, pos.y + 40, { zoom: 1, duration: 150 });
          } catch {
            // Ignore in jsdom
          }
        }
      }
    },
    [workflow.nodes, workflow.id, positions, selectItem, reactFlow],
  );

  // Story 9.10 (R11): the canvas's keyboard. F fits the view, Ctrl/Cmd+F finds a step, Ctrl/Cmd+C copies, Ctrl/Cmd+V
  // pastes and Delete removes the selection (with the toast's Undo). They apply on the canvas, never while typing or in
  // the inspector, the step picker, a popover, a menu or a dialog. A change the canvas can't make now (a lock, a viewer)
  // says why in the page's alert instead.
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.altKey || !isCanvasShortcutTarget(e.target, containerRef.current)) return;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      // Selected text copies as text: the canvas takes Ctrl+C only when nothing is selected on the page.
      if (mod && e.key.toLowerCase() === "c" && !window.getSelection()?.toString()) {
        e.preventDefault();
        handleCopySelected();
        return;
      }
      if (mod && e.key.toLowerCase() === "v") {
        e.preventDefault();
        if (refuseWrite()) return;
        void handlePasteClipboard().then((outcome) => {
          const problem = outcome ? outcomeProblem(outcome) : null;
          if (problem) setCanvasAlert(problem);
        });
        return;
      }
      if (mod) return;
      if (e.key === "Delete" || e.key === "Backspace") {
        const anything = selectedNodeIds.length > 0 || selectedEdgeIds.length > 0 || selection?.kind === "node";
        if (!anything) return;
        e.preventDefault();
        if (refuseWrite()) return;
        void handleDeleteSelected();
        return;
      }
      if (!e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        handleFitView();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleFitView, handleCopySelected, handlePasteClipboard, handleDeleteSelected, refuseWrite, setCanvasAlert, selectedNodeIds, selectedEdgeIds, selection]);

  // Story 9.10 (WCAG 2.4.11): a step (or its '+') that takes focus is panned clear of the header, the dock and the edges.
  const handleFocusInCanvas = (e: FocusEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const node = target.closest<HTMLElement>(".react-flow__node");
    if (!node) return;
    // A step pressed with the pointer is where the pointer is; only a keyboard focus moves the canvas.
    let fromKeyboard = true;
    try {
      fromKeyboard = target.matches(":focus-visible");
    } catch {
      // A browser without :focus-visible reveals every focus.
    }
    if (fromKeyboard) revealCard(node);
  };

  // All available source output ports & target input ports on the current workflow for the accessible Wire Connector bar
  const sourcePortOptions = useMemo(() => {
    const out: Array<{ value: string; label: string }> = [];
    for (const n of workflow.nodes) {
      const effective = getEffectiveNodePorts(n, catalog, entities, projectState?.integrations);
      for (const p of effective.outputs) {
        out.push({
          value: `${n.id}::${p.id}`,
          label: `${n.label ?? n.id} (${n.id}) · ${p.id}:${p.dataType}`,
        });
      }
    }
    return out;
  }, [workflow.nodes, catalog, entities]);

  const targetPortOptions = useMemo(() => {
    const out: Array<{ value: string; label: string }> = [];
    for (const n of workflow.nodes) {
      const def = getCatalogNodeDefinition(n.type, catalog, projectState?.integrations);
      if (def.role === "trigger") continue;
      const effective = getEffectiveNodePorts(n, catalog, entities, projectState?.integrations);
      for (const p of effective.inputs) {
        out.push({
          value: `${n.id}::${p.id}`,
          label: `${n.label ?? n.id} (${n.id}) · ${p.id}:${p.dataType}`,
        });
      }
    }
    return out;
  }, [workflow.nodes, catalog, entities]);

  return (
    <div className="space-y-2 flex-1 min-w-0">
      {/* Canvas Toolbar: Node Search (Ctrl+F) and Clear Run Overlay (story 11.8 moved the logs to Monitor's Logs tab). Story 9.9: auto-layout, copy, paste, compare
          and pinned data are in the header's More; Delete Selected is the Delete key. Story 9.10: Fit and zoom are the dock's.
          Story 9.12 kept the strips below (no new-page part does all they do yet) and put their styles on tokens. */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-md bg-surface-raised border border-border">
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={searchInputRef}
            type="search"
            value={nodeSearch}
            onChange={(e) => {
              setNodeSearch(e.target.value);
              handleFocusNodeByQuery(e.target.value);
            }}
            placeholder="Find node on canvas (Ctrl+F)…"
            aria-label="Find node on canvas"
            data-testid="workflow-node-search"
            className="w-48 px-2.5 py-1 rounded bg-surface-control border border-border-strong text-xs text-text-primary placeholder:text-text-muted focus:outline-hidden focus:ring-2 focus:ring-accent"
          />
          {Object.keys(wfTelemetry).length > 0 && !activeReplayRun && (
            <button
              type="button"
              data-testid="clear-workflow-telemetry-button"
              onClick={() => clearWorkflowTelemetry(workflow.id)}
              className="px-2 py-1 rounded bg-surface-control hover:bg-surface-4 border border-border-strong text-xs text-text-muted"
            >
              Clear Run Overlay
            </button>
          )}
        </div>

        <div className="text-xs text-text-muted font-mono">
          {workflow.nodes.length} nodes · {workflow.edges.length} edges
        </div>
      </div>

      {/* Story 9.8: the replay banner (status, revision, Open in Monitor, Exit), from the page. */}
      {banner}

      {/* Traversed Edge Item-Count Pills Bar (AC 4) */}
      {edgeItemCounts.size > 0 && (
        <div
          data-testid="canvas-edge-telemetry-bar"
          className="flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-md bg-surface-1/90 border border-emerald-500/30 text-xs"
        >
          <span className="font-semibold text-text-secondary">Traversed Edges:</span>
          {[...edgeItemCounts.entries()].map(([edgeId, info]) => {
            const edgeObj = workflow.edges.find((e) => e.id === edgeId);
            return (
              <span
                key={edgeId}
                data-testid={`edge-item-count-${edgeId}`}
                data-edge-id={edgeId}
                data-item-count={String(info.count)}
                className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-mono text-xs"
              >
                {edgeObj ? `${edgeObj.source} → ${edgeObj.target}: ` : ""}
                {info.label}
              </span>
            );
          })}
        </div>
      )}

      {/* Story 9.9: the compare banner (restyled). Comparing is read-only; Exit compare ends it. A suggested change's
          preview has the shell's preview strip instead (Back to Inbox, Exit preview), so it shows the counts only. */}
      {canvasVisualDiff && workflowVisualDiff && (
        <section aria-label={COMPARE_COPY.label} data-testid="canvas-visual-diff-banner" className="flex min-w-0 flex-col gap-2 rounded-md elev-1 px-3 py-2">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="type-label text-text-primary">{COMPARE_COPY.heading(canvasVisualDiff.fromRev, canvasVisualDiff.toRev)}</span>
              <Tag status="ok">{COMPARE_COPY.added(workflowVisualDiff.addedNodes.size)}</Tag>
              <Tag status="danger">{COMPARE_COPY.removed(workflowVisualDiff.removedNodes.size)}</Tag>
              <Tag status="warn">{COMPARE_COPY.changed(workflowVisualDiff.changedNodeIds.size)}</Tag>
              {currentRevision > canvasVisualDiff.toRev ? (
                <span data-testid="compare-head-moved" className="type-caption text-text-secondary">
                  {COMPARE_COPY.headMoved(canvasVisualDiff.toRev, currentRevision)}
                </span>
              ) : null}
            </div>
            {activeProposalId ? null : (
              <Button size="dense" variant="ghost" data-testid="exit-canvas-visual-diff-button" onClick={clearCanvasVisualDiff}>
                {COMPARE_COPY.exit}
              </Button>
            )}
          </div>
          {workflowVisualDiff.addedEdges.size > 0 || workflowVisualDiff.removedEdges.size > 0 ? (
            <ul className="flex min-w-0 flex-wrap items-center gap-1.5">
              {[...workflowVisualDiff.addedEdges.values()].map((e) => (
                <li key={`add-edge-${e.id}`} data-testid={`diff-badge-added-edge-${e.id}`}>
                  <Tag status="ok">{COMPARE_COPY.addedWire(e.source, e.target)}</Tag>
                </li>
              ))}
              {[...workflowVisualDiff.removedEdges.values()].map((e) => (
                <li key={`rem-edge-${e.id}`} data-testid={`diff-badge-removed-edge-${e.id}`}>
                  <Tag status="danger">{COMPARE_COPY.removedWire(e.source, e.target)}</Tag>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      )}

      {/* Story 9.10: 'Connect to…' (C on a step): the step's output, the steps it can feed, and its wires with Remove. */}
      {connectData ? (
        <ConnectDialog
          open
          onOpenChange={(next) => {
            if (!next) closeConnect();
          }}
          stepName={connectData.sourceName}
          outputs={connectData.outputs}
          output={connectData.output}
          onOutputChange={(output) => {
            setConnectNotice(null);
            setConnect((prev) => (prev ? { ...prev, output } : prev));
          }}
          targets={connectData.targets}
          wires={connectData.wires}
          onConnect={(stepId, port) => void handleConnectTo(stepId, port)}
          {...(wiresEditable ? { onRemoveWire: handleConnectRemoveWire } : {})}
          notice={connectNotice}
        />
      ) : null}

      {/* Interactive Wire Port Connector Bar (validates typed ports before connecting) */}
      {workflow.nodes.length >= 2 && (
        <div
          data-testid="canvas-wire-connector"
          className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-md bg-surface-raised border border-border text-xs"
        >
          <span className="font-semibold text-text-secondary">Connect Ports:</span>
          <select
            aria-label="Source output port"
            data-testid="wire-source-select"
            disabled={isViewer || isMutating}
            value={wireSourceValue}
            onChange={(e) => setWireSourceValue(e.target.value)}
            className="px-2 py-1 rounded bg-surface-control border border-border-strong font-mono text-xs text-text-primary"
          >
            <option value="">Select source output…</option>
            {sourcePortOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <span className="text-text-muted">→</span>
          <select
            aria-label="Target input port"
            data-testid="wire-target-select"
            disabled={isViewer || isMutating}
            value={wireTargetValue}
            onChange={(e) => setWireTargetValue(e.target.value)}
            className="px-2 py-1 rounded bg-surface-control border border-border-strong font-mono text-xs text-text-primary"
          >
            <option value="">Select target input…</option>
            {targetPortOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            data-testid="wire-connect-button"
            disabled={wireConnectReason !== null}
            aria-describedby={wireConnectReason !== null ? "wire-connect-reason" : undefined}
            onClick={() => void handleWireBarConnect()}
            className="px-2.5 py-1 rounded bg-surface-control hover:bg-surface-4 border border-border-strong text-text-primary font-semibold text-xs disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Connect Wire
          </button>
          {wireConnectReason !== null ? (
            <span id="wire-connect-reason" data-testid="wire-connect-reason" className="text-xs text-text-muted">
              {wireConnectReason}
            </span>
          ) : null}
        </div>
      )}

      {/* Floating Port-Type Validation Reason Banner */}
      {wireValidationError && (
        <div
          role="alert"
          data-testid="port-validation-error-banner"
          className="px-3 py-2 rounded-md bg-rose-950/90 border border-rose-500/60 text-xs text-rose-200 flex items-center justify-between gap-2"
        >
          <span>⚠ {wireValidationError}</span>
          <button type="button" onClick={() => setWireValidationError(null)} className="text-xs font-mono text-rose-300 hover:text-white">
            Dismiss
          </button>
        </div>
      )}

      {/* @xyflow/react Canvas Container */}
      <div
        ref={canvasRef}
        data-testid="workflow-reactflow-canvas"
        style={{
          minHeight: "560px",
          height: "620px",
          width: "100%",
        }}
        className="w-full h-full flex-1 min-h-0 rounded-md border border-border bg-surface-0 overflow-hidden relative"
        onFocus={handleFocusInCanvas}
      >
        {overlay ? (
          <CanvasActionsContext.Provider value={canvasActions}>
            <div data-slot="canvas-overlay" className="absolute inset-x-3 top-3 z-10 flex">
              {overlay}
            </div>
          </CanvasActionsContext.Provider>
        ) : null}
        {emptyCanvas && workflow.nodes.length === 0 ? (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-6 pt-16">
            <div className="pointer-events-auto">{emptyCanvas}</div>
          </div>
        ) : null}
        <ReactFlow
          forceColorMode="light" /* v13 defaults to the system colour mode; keep the v12 look */
          defaultNodes={baseRfNodes}
          edges={rfEdges}
          nodeTypes={STEP_NODE_TYPES}
          edgeTypes={WIRE_EDGE_TYPES}
          nodesConnectable={!isViewer}
          nodesDraggable={!isViewer}
          nodesFocusable={false}
          edgesFocusable={false}
          elementsSelectable={true}
          deleteKeyCode={null}
          onlyRenderVisibleElements={false}
          fitView
          fitViewOptions={INITIAL_FIT}
          minZoom={MIN_ZOOM}
          maxZoom={MAX_ZOOM}
          defaultViewport={{ x: 0, y: 56, zoom: 0.85 }}
          onNodeDrag={handleNodeDrag}
          onNodeDragStop={handleNodeDragStop}
          isValidConnection={checkIsValidConnection}
          onConnect={(conn) => void handleConnect(conn)}
          onConnectStart={(_event, params) => {
            if (params.nodeId) {
              activeConnectSourceRef.current = {
                nodeId: params.nodeId,
                handleId: params.handleId ?? "out",
              };
              setWireValidationError(null);
            }
          }}
          onConnectEnd={() => {
            activeConnectSourceRef.current = null;
          }}
          onNodeClick={(event, node) => {
            handleToggleMultiSelect(node.id, event.shiftKey);
            selectItem({
              kind: "node",
              id: node.id,
              workflowId: workflow.id,
            });
          }}
          onEdgeClick={(_event, edge) => {
            setSelectedEdgeIds((prev) => (prev.includes(edge.id) ? prev.filter((id) => id !== edge.id) : [edge.id]));
          }}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="var(--color-border-2)" />
          {/* Story 9.10: the zoom cluster and the minimap float bottom-left (EXPERIENCE.md Workflows). */}
          <CanvasDock>
            <DockZoom onFit={handleFitView} />
            {showsMinimap(canvasWidth) ? <CanvasMinimap /> : null}
          </CanvasDock>
        </ReactFlow>
      </div>

      {/* Story 9.6: the step picker, at the '+' it was opened from. */}
      <StepPicker
        open={picker !== null}
        onOpenChange={(next) => {
          if (!next) closePicker();
        }}
        anchor={picker?.anchor ?? null}
        finalFocus={pickerFocus}
        label={STEP_PICKER_COPY.label(pickerSourceName, pickerOutput)}
        search={pickerSearch}
        onSearchChange={handlePickerSearch}
        searchLabel={STEP_PICKER_COPY.searchLabel}
        searchPlaceholder={STEP_PICKER_COPY.search}
        groups={pickerRows}
        empty={STEP_PICKER_COPY.empty(pickerSearch.trim())}
        active={pickerActive}
        onActiveChange={setPickerActive}
        onPick={(type) => void handlePick(type)}
        error={pickerError}
        hints={STEP_PICKER_COPY.hints}
        followUp={
          connectApp ? (
            <ConnectAppInline
              key={connectApp.stepId}
              app={connectApp.appName}
              step={connectApp.stepName}
              busy={isMutating}
              onConnect={handleConnectApp}
              onSkip={() => focusNewStep(connectApp.stepId)}
            />
          ) : undefined
        }
        testId="step-picker"
      />

      {/* Story 9.11 (R4): 'Turn on first' turns the brick on and adds the step in one revision, through the turn-on sheet. */}
      <TurnOnSheet
        brickId={turnOn && turnOnStep && !turnOnGone ? turnOn.brickId : null}
        extraOps={turnOnStep?.ops ?? []}
        label={
          turnOnItem && turnOnSource
            ? STEP_PICKER_COPY.turnOnSummary(turnOnItem.brickDisplayName ?? turnOn?.brickId ?? "", turnOnItem.label, turnOnSource.label ?? turnOnSource.id)
            : undefined
        }
        stepNote={
          turnOnItem && turnOnSource ? STEP_PICKER_COPY.turnOnStep(turnOnItem.label, turnOnSource.label?.trim() || turnOnSource.id, turnOnOutput) : undefined
        }
        finalFocus={turnOnFinalFocus}
        onClose={closeTurnOn}
      />
    </div>
  );
}

export interface WorkflowCanvasViewProps {
  /** Story 9.1: the Workflows page's floating header, shown over the canvas. */
  bar?: ReactNode;
  /** Story 9.1: the page's state for a project with no workflows; `newWorkflow` opens the create form below it. */
  renderEmpty: (newWorkflow: () => void) => ReactNode;
  /** Story 9.5: shown in the middle of an empty workflow's canvas ('Choose a trigger'). */
  emptyCanvas?: ReactNode;
  /** Story 9.8: the replay banner (pages/workflows/replay-banner.tsx), above the canvas. */
  banner?: ReactNode;
}

export function WorkflowCanvasView({ bar, renderEmpty, emptyCanvas, banner }: WorkflowCanvasViewProps) {
  const projectState = useStudioStore((s) => s.projectState);
  const catalog = useStudioStore((s) => s.catalog);
  const isMutating = useStudioStore((s) => s.isMutating);
  const activeWorkflowId = useStudioStore((s) => s.activeWorkflowId);
  const outlineMode = useStudioStore((s) => s.workflowOutlineMode);
  const activeReplayRun = useStudioStore((s) => s.activeReplayRun);
  const canvasVisualDiff = useStudioStore((s) => s.canvasVisualDiff);

  const setActiveWorkflowId = useStudioStore((s) => s.setActiveWorkflowId);
  const setOutlineMode = useStudioStore((s) => s.setWorkflowOutlineMode);
  const selectItem = useStudioStore((s) => s.selectItem);
  const commitOps = useStudioStore((s) => s.commitOps);

  // AD-13: changing workflows follows the role helper; a denial shows its reason on the controls.
  const editGate = useCan("edit_blueprint");
  // Story 9.8 review: a replay locks the workflow controls as a viewer's role does, with its reason; story 9.9: so do
  // comparing and a suggested change's preview.
  const lock = useStudioStore((s) => canvasLock(s));
  const isViewer = !editGate.allowed || lock !== null;
  const lockReason = editGate.reason ?? (lock ? canvasLockReason(lock) : null);

  const workflows = useMemo(() => {
    if (!canvasVisualDiff) {
      return projectState?.workflows ?? [];
    }
    const toWfs = canvasVisualDiff.toState.workflows ?? [];
    const toIds = new Set(toWfs.map((w) => w.id));
    const removedWfs = (canvasVisualDiff.fromState.workflows ?? []).filter((w) => !toIds.has(w.id));
    return [...toWfs, ...removedWfs];
  }, [canvasVisualDiff, projectState?.workflows]);
  const enabledBrickIds = useMemo(
    () => (canvasVisualDiff?.toState.bricks ?? projectState?.bricks ?? []).map((b) => b.id),
    [canvasVisualDiff?.toState.bricks, projectState?.bricks],
  );

  const activeWorkflow = useMemo(
    () => activeReplayRun?.historicalWorkflow ?? workflows.find((w) => w.id === activeWorkflowId) ?? workflows[0] ?? null,
    [activeReplayRun?.historicalWorkflow, workflows, activeWorkflowId],
  );

  // Workflow create state (story 9.4: rename is the header's; story 9.9: delete is the header's More)
  const [showNewWorkflowForm, setShowNewWorkflowForm] = useState(false);
  const [newWorkflowName, setNewWorkflowName] = useState("");

  // The catalog's steps (the step cards' faces and the step picker; story 9.6 removed the permanent palette).
  const paletteItems = useMemo(
    () => getPaletteCatalogItems(catalog ?? DEFAULT_CATALOG, enabledBrickIds, projectState?.integrations),
    [catalog, enabledBrickIds, projectState?.integrations],
  );

  const handleCreateWorkflow = async () => {
    if (isViewer || isMutating) return;
    const trimmed = newWorkflowName.trim() || `Workflow ${workflows.length + 1}`;
    const baseSlug = trimmed
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
    let wfId = `wf-${baseSlug || "flow"}`;
    let counter = 1;
    while (workflows.some((w) => w.id === wfId)) {
      counter += 1;
      wfId = `wf-${baseSlug || "flow"}-${counter}`;
    }

    const res = await commitOps(
      [
        {
          opId: `add-wf-${wfId}-${Date.now()}`,
          type: "add_workflow",
          workflow: {
            id: wfId,
            name: trimmed,
            trigger: { kind: "manual" },
            nodes: [],
            edges: [],
          },
        },
      ],
      `Create workflow ${trimmed}`,
    );

    if (res.ok) {
      setShowNewWorkflowForm(false);
      setNewWorkflowName("");
      setActiveWorkflowId(wfId);
      selectItem({ kind: "workflow", id: wfId });
    }
  };

  return (
    <div data-testid="view-workflows" className="space-y-4">
      {/* Create a named workflow and the outline view (legacy; story 9.12 kept them: the header's New workflow makes
          "Workflow N", and the outline lists every step with its wires). The workflow switcher, its rename and More
          (delete, story 9.9) are the page's floating header; steps are added at the '+' (story 9.6). */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          data-testid="new-workflow-button"
          disabled={isViewer || isMutating}
          title={lockReason ?? undefined}
          onClick={() => {
            if (isViewer) return;
            setShowNewWorkflowForm(true);
            setNewWorkflowName(`Workflow ${workflows.length + 1}`);
          }}
          className="px-3 py-1.5 rounded bg-accent text-text-on-accent font-bold text-xs hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          + New Workflow
        </button>

        <button
          type="button"
          data-testid="workflow-outline-toggle"
          aria-pressed={outlineMode}
          onClick={() => setOutlineMode(!outlineMode)}
          className={`px-3 py-1.5 rounded border text-xs font-semibold transition ${
            outlineMode ? "bg-accent text-text-on-accent border-accent" : "bg-surface-control text-text-secondary border-border-strong hover:text-text-primary"
          }`}
        >
          {/* Story 11.21: the label never claims; whether it is on is aria-pressed and the button's fill. */}
          Outline View
        </button>
      </div>

      {/* Inline New Workflow Form */}
      {showNewWorkflowForm && (
        <div data-testid="new-workflow-form" className="p-3 rounded-md bg-surface-raised border border-accent flex items-center gap-2 text-xs">
          <label htmlFor="new-workflow-name-input" className="font-semibold text-text-secondary">
            Workflow Name:
          </label>
          <input
            id="new-workflow-name-input"
            type="text"
            data-testid="new-workflow-name-input"
            value={newWorkflowName}
            onChange={(e) => setNewWorkflowName(e.target.value)}
            placeholder="e.g. Invoice Processing DAG"
            className="w-64 px-2.5 py-1 rounded bg-surface-control border border-border-strong text-xs text-text-primary"
          />
          <button
            type="button"
            data-testid="create-workflow-confirm"
            disabled={isViewer || isMutating || !newWorkflowName.trim()}
            onClick={() => void handleCreateWorkflow()}
            className="px-3 py-1 rounded bg-accent text-text-on-accent font-bold text-xs hover:opacity-90 disabled:opacity-40"
          >
            Create Workflow
          </button>
          <button
            type="button"
            onClick={() => setShowNewWorkflowForm(false)}
            className="px-2.5 py-1 rounded bg-surface-control border border-border text-text-muted"
          >
            Cancel
          </button>
        </div>
      )}

      {!activeWorkflow ? (
        renderEmpty(() => {
          if (isViewer) return;
          setShowNewWorkflowForm(true);
          setNewWorkflowName(`Workflow ${workflows.length + 1}`);
        })
      ) : (
        <>
          {/* Accessible Outline View (AC 3) */}
          {outlineMode && (
            <section
              role="region"
              aria-label="Workflow Outline"
              data-testid="workflow-outline-region"
              className="p-4 rounded-md bg-surface-raised border border-border-strong space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-bold text-accent">
                  Workflow Step Outline — {activeWorkflow.name} ({activeWorkflow.nodes.length} steps)
                </h3>
                <span className="text-xs text-text-muted font-mono">Press Enter to inspect step · Press C to connect ports · Alt+O to toggle</span>
              </div>
              <ol className="space-y-2 text-xs list-decimal list-inside">
                {activeWorkflow.nodes.map((node, stepIdx) => {
                  const upstream = activeWorkflow.edges.filter((e) => e.target === node.id).map((e) => e.source);
                  const downstream = activeWorkflow.edges.filter((e) => e.source === node.id).map((e) => e.target);

                  return (
                    <li
                      key={node.id}
                      tabIndex={0}
                      data-testid={`workflow-outline-step-${node.id}`}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          selectItem({
                            kind: "node",
                            id: node.id,
                            workflowId: activeWorkflow.id,
                          });
                          setTimeout(() => {
                            const inspectorEl = document.querySelector<HTMLElement>(
                              '[data-testid="inspector-node-tab-params"], [data-testid="inspector-node-label-input"]',
                            );
                            inspectorEl?.focus();
                          }, 0);
                          return;
                        }
                        if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "c") {
                          e.preventDefault();
                          window.dispatchEvent(
                            new CustomEvent("studio:open-connect-menu", {
                              detail: { nodeId: node.id },
                            }),
                          );
                          return;
                        }
                        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                          e.preventDefault();
                          const nextIdx =
                            e.key === "ArrowDown"
                              ? (stepIdx + 1) % activeWorkflow.nodes.length
                              : (stepIdx - 1 + activeWorkflow.nodes.length) % activeWorkflow.nodes.length;
                          const nextNode = activeWorkflow.nodes[nextIdx];
                          if (nextNode) {
                            document.querySelector<HTMLElement>(`[data-testid="workflow-outline-step-${nextNode.id}"]`)?.focus();
                          }
                        }
                      }}
                      className="p-2.5 rounded bg-surface-base border border-border focus:outline-hidden focus:ring-2 focus:ring-accent"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <button
                            type="button"
                            onClick={() => {
                              selectItem({
                                kind: "node",
                                id: node.id,
                                workflowId: activeWorkflow.id,
                              });
                              setTimeout(() => {
                                const inspectorEl = document.querySelector<HTMLElement>(
                                  '[data-testid="inspector-node-tab-params"], [data-testid="inspector-node-label-input"]',
                                );
                                inspectorEl?.focus();
                              }, 0);
                            }}
                            className="font-bold text-text-primary hover:text-accent"
                          >
                            {node.label ?? node.id} ({node.id})
                          </button>{" "}
                          <span className="font-mono text-xs text-accent">[{node.type}]</span>
                        </div>
                        <button
                          type="button"
                          data-testid={`outline-connect-to-button-${node.id}`}
                          disabled={isViewer}
                          onClick={() => {
                            window.dispatchEvent(
                              new CustomEvent("studio:open-connect-menu", {
                                detail: { nodeId: node.id },
                              }),
                            );
                          }}
                          className="px-2 py-0.5 rounded bg-surface-control hover:bg-accent/20 border border-border-strong text-xs font-mono text-text-secondary hover:text-accent disabled:opacity-40"
                        >
                          Connect to… (C)
                        </button>
                      </div>
                      <div className="text-xs text-text-muted font-mono mt-1">
                        Upstream: {upstream.length > 0 ? upstream.join(", ") : "none (root)"} · Downstream:{" "}
                        {downstream.length > 0 ? downstream.join(", ") : "none (terminal)"}
                      </div>
                    </li>
                  );
                })}
              </ol>
            </section>
          )}

          {/* The @xyflow/react canvas */}
          <div className="flex items-start gap-3">
            <ReactFlowProvider>
              <InnerWorkflowCanvas
                workflow={activeWorkflow}
                layout={projectState?.metadata?.layout}
                isViewer={isViewer}
                readOnlyReason={lockReason}
                paletteItems={paletteItems}
                overlay={bar}
                emptyCanvas={emptyCanvas}
                banner={banner}
              />
            </ReactFlowProvider>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Story 9.6 (EXPERIENCE.md Workflows: an app step with no connection opens Connect inline): the step picker's follow-up
 * after an app step is added. One key, saved as a secret and bound to the new step; Skip leaves the step unconnected.
 */
function ConnectAppInline({
  app,
  step,
  busy,
  onConnect,
  onSkip,
}: {
  app: string;
  step: string;
  busy: boolean;
  onConnect: (value: string) => Promise<string | null>;
  onSkip: () => void;
}) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
  }, []);
  const submit = async () => {
    const trimmed = value.trim();
    if (!trimmed) {
      setError(STEP_PICKER_COPY.connectEmpty(app));
      return;
    }
    const failed = await onConnect(trimmed);
    setValue("");
    setError(failed);
  };
  return (
    <form
      data-testid="step-picker-connect"
      className="flex min-w-0 flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h2 className="type-h2 text-text-primary">{STEP_PICKER_COPY.connectTitle(app)}</h2>
        <p className="type-body text-text-secondary">{STEP_PICKER_COPY.connectBody(app, step)}</p>
      </div>
      <Field label={STEP_PICKER_COPY.connectField(app)} helper={STEP_PICKER_COPY.connectHelper} error={error} showError={Boolean(error)}>
        <Input
          ref={field}
          type="password"
          autoComplete="off"
          mono
          value={value}
          onChange={(e) => setValue(e.target.value)}
          data-testid="step-picker-connect-value"
        />
      </Field>
      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost" onClick={onSkip} data-testid="step-picker-connect-skip">
          {STEP_PICKER_COPY.connectSkip}
        </Button>
        <Button variant="primary" type="submit" loading={busy} data-testid="step-picker-connect-submit">
          {STEP_PICKER_COPY.connect}
        </Button>
      </div>
    </form>
  );
}
