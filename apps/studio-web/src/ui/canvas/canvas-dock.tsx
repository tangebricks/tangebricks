import { CornersOutIcon, MinusIcon, PlusIcon } from "@phosphor-icons/react";
import { MiniMap, Panel } from "@xyflow/react";
import type { Node } from "@xyflow/react";
import type { ReactNode } from "react";
import { CANVAS_DOCK_COPY } from "../../copy/canvas.ts";
import { Button } from "../button.tsx";
import { cn } from "../lib/utils.ts";

// The canvas dock (EXPERIENCE.md Workflows: "Zoom cluster and minimap float bottom-left"; DESIGN.md: canvas toolbars
// are translucent black with a backdrop blur; story 9.10). The zoom cluster (zoom out, the zoom level, zoom in, fit the
// view, which F also does) and the minimap sit side by side in the canvas's bottom-left corner, in place of React Flow's
// default controls. Props only: the canvas passes the zoom and the actions, so the gallery shows the cluster alone.

export interface ZoomClusterProps {
  /** The zoom, as a fraction (1 is 100%). */
  zoom: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFit: () => void;
  /** Disables zoom in at the canvas's largest zoom, with the reason. */
  zoomInDisabledReason?: string | null;
  /** Disables zoom out at the canvas's smallest zoom, with the reason. */
  zoomOutDisabledReason?: string | null;
  /** Layout classes only. */
  className?: string;
}

export function ZoomCluster({ zoom, onZoomIn, onZoomOut, onFit, zoomInDisabledReason = null, zoomOutDisabledReason = null, className }: ZoomClusterProps) {
  const percent = Math.round(zoom * 100);
  return (
    <div
      role="group"
      aria-label={CANVAS_DOCK_COPY.label}
      data-slot="zoom-cluster"
      data-testid="canvas-zoom-cluster"
      className={cn("flex h-10 shrink-0 items-center gap-0.5 rounded-md bar px-1.5 ring-1 ring-border-2", className)}
    >
      <Button
        variant="ghost"
        size="dense"
        iconOnly
        icon={MinusIcon}
        aria-label={CANVAS_DOCK_COPY.zoomOut}
        data-testid="canvas-zoom-out"
        onClick={onZoomOut}
        disabled={zoomOutDisabledReason !== null}
        disabledReason={zoomOutDisabledReason ?? ""}
      />
      <span
        role="status"
        aria-label={CANVAS_DOCK_COPY.zoomLevelLabel(percent)}
        data-testid="canvas-zoom-level"
        className="w-12 text-center font-mono type-caption text-text-secondary tabular-nums"
      >
        {CANVAS_DOCK_COPY.zoomLevel(percent)}
      </span>
      <Button
        variant="ghost"
        size="dense"
        iconOnly
        icon={PlusIcon}
        aria-label={CANVAS_DOCK_COPY.zoomIn}
        data-testid="canvas-zoom-in"
        onClick={onZoomIn}
        disabled={zoomInDisabledReason !== null}
        disabledReason={zoomInDisabledReason ?? ""}
      />
      <Button
        variant="ghost"
        size="dense"
        iconOnly
        icon={CornersOutIcon}
        aria-label={CANVAS_DOCK_COPY.fit}
        aria-keyshortcuts={CANVAS_DOCK_COPY.fitKey}
        tooltip={`${CANVAS_DOCK_COPY.fit} (${CANVAS_DOCK_COPY.fitKey})`}
        data-testid="workflow-fit-button"
        onClick={onFit}
      />
    </div>
  );
}

/** The minimap colours: steps as surface blocks, the lit step platinum, the view as a hairline frame (no dimming). */
function minimapNodeColor(node: Node): string {
  return node.selected ? "var(--color-platinum)" : "var(--color-surface-4)";
}

/** React Flow's minimap on Studio's tokens, placed in the dock (not in a corner of its own). Renders inside ReactFlow. */
export function CanvasMinimap() {
  return (
    <MiniMap
      data-testid="workflow-minimap"
      ariaLabel={CANVAS_DOCK_COPY.minimap}
      position="bottom-left"
      bgColor="var(--color-surface-1)"
      maskColor="transparent"
      maskStrokeColor="var(--color-border-4)"
      maskStrokeWidth={1}
      nodeColor={minimapNodeColor}
      nodeStrokeColor="transparent"
      nodeBorderRadius={2}
      className="relative m-0 overflow-hidden rounded-md ring-1 ring-border-2"
    />
  );
}

/** The dock: a React Flow panel in the bottom-left corner holding the zoom cluster and, when there is room, the minimap. */
export function CanvasDock({ children }: { children: ReactNode }) {
  return (
    <Panel position="bottom-left" data-slot="canvas-dock" data-testid="canvas-dock" className="flex items-end gap-2">
      {children}
    </Panel>
  );
}
