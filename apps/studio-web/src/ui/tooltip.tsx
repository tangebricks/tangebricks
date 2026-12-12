import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import type { ReactElement, ReactNode } from "react";
import { POPUP_MOTION, cn } from "./lib/utils.ts";

// Tooltip (component-specs 1, Cross-cutting rules): a visual label for sighted mouse and keyboard users. It opens on
// hover and on keyboard focus, Esc closes it, and it never holds the only copy of something important: a disabled
// control's reason is also in its accessible description, and an icon-only button's label is its aria-label.

/** Shares the open delay across tooltips, so moving along a toolbar shows the next one at once. */
export function TooltipProvider({ children, delay = 400 }: { children: ReactNode; delay?: number }) {
  return (
    <TooltipPrimitive.Provider delay={delay} closeDelay={0}>
      {children}
    </TooltipPrimitive.Provider>
  );
}

export interface TooltipProps {
  /** The text shown. Sentence case, one short line where possible. */
  content: ReactNode;
  /** The trigger: an element that takes a ref and forwards its props (a ui/ control, or a focusable element). */
  children: ReactElement<Record<string, unknown>>;
  side?: "top" | "bottom" | "left" | "right";
  /** Turns the tooltip off without changing the trigger (for example, while a label is not truncated). */
  disabled?: boolean;
  /** Controls the tooltip from outside (with `onOpenChange`); uncontrolled when omitted. */
  open?: boolean;
  onOpenChange?: (open: boolean, reason: string) => void;
}

export function Tooltip({ content, children, side = "top", disabled, open, onOpenChange }: TooltipProps) {
  return (
    <TooltipPrimitive.Root disabled={disabled} open={open} onOpenChange={onOpenChange ? (next, details) => onOpenChange(next, details.reason) : undefined}>
      <TooltipPrimitive.Trigger render={children} />
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Positioner side={side} sideOffset={6} className="z-50">
          <TooltipPrimitive.Popup
            data-slot="tooltip"
            className={cn("max-w-inspector-min rounded-md px-2 py-1 elev-3 type-caption text-text-primary", POPUP_MOTION)}
          >
            {content}
          </TooltipPrimitive.Popup>
        </TooltipPrimitive.Positioner>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}
