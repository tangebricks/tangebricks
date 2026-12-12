import type { FitViewOptions } from "@xyflow/react";

// Story 13.3 (audit P0-6): how the canvas fits a workflow, on open and on F / Fit. The padding keeps the steps clear of
// the floating header over the canvas's top edge and of the dock in its bottom-left corner, and a workflow never opens
// zoomed in past 100%: a two-step workflow used to open at 165% with its second step cut off.

/** The most a fit zooms in: a small workflow shows at its real size. */
export const FIT_MAX_ZOOM = 1;

/** Room under the floating header (its 40px bar, its 12px inset and a gap). */
export const FIT_TOP_PADDING = 72;

export const CANVAS_FIT = {
  padding: { top: `${FIT_TOP_PADDING}px`, right: "32px", bottom: "32px", left: "32px" },
  maxZoom: FIT_MAX_ZOOM,
} as const satisfies FitViewOptions;
