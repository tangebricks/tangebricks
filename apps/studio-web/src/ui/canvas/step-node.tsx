import type { Icon } from "@phosphor-icons/react";
import { Handle, Position } from "@xyflow/react";
import type { Node, NodeProps } from "@xyflow/react";
import { memo } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { STEP_CARD_COPY } from "../../copy/canvas.ts";
import { cn } from "../lib/utils.ts";
import { StepCard } from "./step-card.tsx";
import type { StepCardOutput, StepCardPort, StepReviewMark, StepRunMark, StepRunStatus } from "./step-card.tsx";

// The canvas step (component-specs 17; story 9.1): the step card as a React Flow node. Its ports are React Flow handles,
// the input on top and the outputs along the bottom, each output keeping its port id so edges and branch labels stay
// put. Everything it shows and does arrives in the node's data, so the canvas (not ui/) owns the store.
//
// Keyboard, on a focused step: Enter opens it (the inspector), Space selects it, Shift+Space adds it to or removes it
// from the multi-selection, C opens "Connect to…", the arrow keys move to the next or previous step, Delete removes it,
// and F2 renames it (the card's own key). Story 9.6: Tab moves from a step to the '+' under each of its outputs, and
// Enter there opens the step picker.

/** A step's face: what the card shows, worked out by the page from the step and the catalog. */
export interface StepFace {
  kind: string;
  icon: Icon;
  name: string;
  summary?: string;
  /** The input port ids (a trigger has none). */
  inputs: string[];
  outputs: StepCardOutput[];
}

export interface StepNodeData extends Record<string, unknown> {
  stepId: string;
  face: StepFace;
  run?: { status: StepRunStatus; detail?: string; durationMs?: number; mark?: StepRunMark };
  issue?: string;
  review?: StepReviewMark | null;
  author?: { label: string; agent: boolean };
  pinned?: boolean;
  highlighted?: boolean;
  /** The selected step (the one in the URL): lit. */
  lit?: boolean;
  multiSelected?: boolean;
  reducedMotion?: boolean;
  /** Wiring by dragging between ports is allowed (not for a viewer, a replay or a removed step). */
  connectable: boolean;
  /** Select it; `additive` adds it to or removes it from the multi-selection. */
  onActivate: (stepId: string, additive: boolean) => void;
  /** Enter: select it and open it. */
  onOpen: (stepId: string) => void;
  onConnect?: (stepId: string) => void;
  onFocusAdjacent?: (stepId: string, direction: "next" | "prev") => void;
  onDelete?: (stepId: string) => void;
  /** Present when the step's name may change. */
  onRename?: (stepId: string, name: string) => void;
  onPortHover?: (stepId: string, portId: string, side: "input" | "output") => void;
  onPortLeave?: () => void;
  /**
   * Story 9.6: present when steps can be added after this one: the '+' under each output opens the step picker there.
   * `always` shows the '+' without hover or focus (a step with nothing after it); `openPort` is the output whose picker
   * is open.
   */
  addStep?: {
    always: boolean;
    openPort: string | null;
    onOpen: (stepId: string, portId: string, button: HTMLButtonElement) => void;
  };
}

export type StepNodeType = Node<StepNodeData, "step">;

const StepNode = memo(function StepNode({ data }: NodeProps<StepNodeType>) {
  const { stepId, face } = data;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget || e.ctrlKey || e.metaKey || e.altKey) return;
    const key = e.key;
    let handled = true;
    if (key === "Enter") data.onOpen(stepId);
    else if (key === " ") data.onActivate(stepId, e.shiftKey);
    else if (key.toLowerCase() === "c" && data.onConnect) data.onConnect(stepId);
    else if ((key === "ArrowRight" || key === "ArrowDown") && data.onFocusAdjacent) data.onFocusAdjacent(stepId, "next");
    else if ((key === "ArrowLeft" || key === "ArrowUp") && data.onFocusAdjacent) data.onFocusAdjacent(stepId, "prev");
    else if ((key === "Delete" || key === "Backspace") && data.onDelete) data.onDelete(stepId);
    else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const renderPort = (port: StepCardPort) => (
    <Handle
      key={`${port.side}-${port.id}`}
      type={port.side === "input" ? "target" : "source"}
      position={port.side === "input" ? Position.Top : Position.Bottom}
      id={port.id}
      isConnectable={data.connectable}
      style={port.style}
      data-testid={`node-handle-${port.side === "input" ? "in" : "out"}-${stepId}-${port.id}`}
      onMouseEnter={() => data.onPortHover?.(stepId, port.id, port.side)}
      onMouseLeave={() => data.onPortLeave?.()}
      className={cn("border-0", port.className)}
    />
  );

  const label = `${face.name}, ${face.kind} step${data.lit ? ", selected" : ""}`;

  return (
    <StepCard
      stepId={stepId}
      kind={face.kind}
      icon={face.icon}
      name={face.name}
      summary={face.summary}
      inputs={face.inputs}
      outputs={face.outputs}
      run={data.run}
      issue={data.issue}
      review={data.review ?? null}
      author={data.author}
      pinned={data.pinned}
      highlighted={data.highlighted}
      selected={data.lit}
      multiSelected={data.multiSelected}
      reducedMotion={data.reducedMotion}
      onRename={data.onRename ? (name) => data.onRename?.(stepId, name) : undefined}
      addStep={
        data.addStep
          ? {
              always: data.addStep.always,
              openPort: data.addStep.openPort,
              label: (output) => STEP_CARD_COPY.addStep(face.name, output.label),
              onOpen: (portId, button) => data.addStep?.onOpen(stepId, portId, button),
            }
          : undefined
      }
      renderPort={renderPort}
      rootProps={{
        "aria-label": label,
        onClick: (e: MouseEvent<HTMLDivElement>) => {
          // The step handles its own click (React Flow's node click would toggle a Shift-click twice).
          e.stopPropagation();
          if ((e.target as HTMLElement).closest("input")) return;
          data.onActivate(stepId, e.shiftKey);
        },
        onKeyDown,
        onMouseEnter: () => {
          const first = face.inputs[0];
          if (first) data.onPortHover?.(stepId, first, "input");
        },
        onMouseLeave: () => data.onPortLeave?.(),
      }}
    />
  );
});

/** The canvas's node types: one, the step. */
export const STEP_NODE_TYPES = { step: StepNode };
