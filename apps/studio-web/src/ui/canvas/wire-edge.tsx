import { XIcon } from "@phosphor-icons/react";
import { BaseEdge, EdgeToolbar, Position, getBezierPath } from "@xyflow/react";
import type { Edge, EdgeProps } from "@xyflow/react";
import { CONNECT_COPY } from "../../copy/canvas.ts";
import { Button } from "../button.tsx";

// A canvas wire (story 9.10; the 9.9 carry-over: removing a wire had no pointer path once Delete selected left the
// toolbar). It draws as React Flow's bezier edge, with its label (the item count after a run). While the wire is
// selected and can be removed, a small Remove control sits at its middle; the keyboard's way is 'Connect to…', which
// lists a step's wires with Remove. Everything arrives in the edge's data, so the canvas (not ui/) owns the store.

export interface WireEdgeData extends Record<string, unknown> {
  /** Present when the wire can be removed (not for a viewer or a locked canvas). */
  onRemove?: (edgeId: string) => void;
  /** The Remove control's name ("Remove the wire from Start to Check"). */
  removeLabel?: string;
}

type WireEdgeType = Edge<WireEdgeData, "wire">;

function WireEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition = Position.Bottom,
  targetPosition = Position.Top,
  label,
  labelStyle,
  labelShowBg,
  labelBgStyle,
  labelBgPadding,
  labelBgBorderRadius,
  style,
  markerEnd,
  markerStart,
  interactionWidth,
  selected,
  data,
}: EdgeProps<WireEdgeType>) {
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const onRemove = data?.onRemove;
  return (
    <>
      <BaseEdge
        path={path}
        labelX={labelX}
        labelY={labelY}
        label={label}
        labelStyle={labelStyle}
        labelShowBg={labelShowBg}
        labelBgStyle={labelBgStyle}
        labelBgPadding={labelBgPadding}
        labelBgBorderRadius={labelBgBorderRadius}
        style={style}
        markerEnd={markerEnd}
        markerStart={markerStart}
        interactionWidth={interactionWidth}
      />
      {selected && onRemove ? (
        <EdgeToolbar edgeId={id} x={labelX} y={labelY} isVisible alignY={label ? "bottom" : "center"} className="nodrag nopan">
          <Button
            variant="secondary"
            size="dense"
            iconOnly
            icon={XIcon}
            aria-label={data?.removeLabel ?? CONNECT_COPY.remove}
            data-testid={`wire-remove-${id}`}
            onClick={(e) => {
              e.stopPropagation();
              onRemove(id);
            }}
          />
        </EdgeToolbar>
      ) : null}
    </>
  );
}

/** The canvas's edge types: one, the wire. */
export const WIRE_EDGE_TYPES = { wire: WireEdge };
