import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { XIcon } from "@phosphor-icons/react";
import { useRef } from "react";
import type { ReactElement, ReactNode, RefObject } from "react";
import { Button } from "./button.tsx";
import { POPUP_MOTION, cn } from "./lib/utils.ts";

// Popover (DESIGN.md: 6px radius, e3): a small non-modal panel anchored to its trigger, for content a tooltip must not
// hold (it can be focused and acted on). Enter or Space on the trigger opens it and focuses the panel; Esc, the close
// button or a click outside closes it, and focus returns to the trigger.

export interface PopoverProps {
  /** The element that opens the popover: a ui/ Button. */
  trigger: ReactElement<Record<string, unknown>>;
  /** Names the popover for screen readers and heads it. */
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** What opening focuses; the panel itself when omitted. */
  initialFocus?: RefObject<HTMLElement | null>;
}

export function Popover({ trigger, title, description, children, side = "bottom", align = "start", open, onOpenChange, initialFocus }: PopoverProps) {
  // Opening focuses the panel itself, which reads its title; Tab then reaches its controls. Focusing the close button
  // first would pop its tooltip and spend the first Esc on it.
  const popup = useRef<HTMLDivElement>(null);
  return (
    <PopoverPrimitive.Root open={open} onOpenChange={onOpenChange ? (next) => onOpenChange(next) : undefined}>
      <PopoverPrimitive.Trigger render={trigger} />
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Positioner side={side} align={align} sideOffset={6} className="z-50">
          <PopoverPrimitive.Popup
            ref={popup}
            initialFocus={initialFocus ?? popup}
            data-slot="popover"
            className={cn("flex w-inspector-min max-w-full flex-col gap-3 rounded-md p-4 elev-3 outline-hidden", POPUP_MOTION)}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-1">
                <PopoverPrimitive.Title className="type-h2 text-text-primary">{title}</PopoverPrimitive.Title>
                {description ? <PopoverPrimitive.Description className="type-body text-text-secondary">{description}</PopoverPrimitive.Description> : null}
              </div>
              <PopoverPrimitive.Close render={<Button variant="ghost" size="dense" iconOnly icon={XIcon} aria-label="Close" className="-mt-1 -mr-1" />} />
            </div>
            {children}
          </PopoverPrimitive.Popup>
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
