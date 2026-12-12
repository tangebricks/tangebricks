import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "@phosphor-icons/react";
import { useEffect, useId, useRef, useState } from "react";
import type { ReactElement, ReactNode, RefObject } from "react";
import { Button } from "./button.tsx";
import { ConfirmActions, confirmKey } from "./dialog.tsx";
import type { ConfirmRequest } from "./dialog.tsx";
import { tabbablesIn } from "./lib/hooks.ts";
import { InsideSheetContext, registerOpenLayer } from "./lib/layers.ts";
import { useReturnFocus } from "./lib/return-focus.ts";
import { SCRIM_MOTION, SHEET_MOTION, cn } from "./lib/utils.ts";

// Sheet, a side panel (component-specs 12; DESIGN.md Elevation e4, Components: Sheet): full height from the right,
// 560-720px, for multi-section flows (deploy plan, rollback, turn on brick, import API). The page behind is dimmed and
// blurred. It traps focus, Esc or the close button closes it, and focus returns to what opened it, even when that was a
// menu item or the page unmounts the sheet on close (story 13.6, lib/return-focus.ts).
//
// No dialog opens on top of a sheet (EXPERIENCE.md Sheet vs dialog). A step that needs confirming sets `confirm`: the
// footer turns into an inline confirm step (the object, the consequence, and a typed name for data loss), focus moves
// into it, and Esc or Cancel goes back to the footer, to the button that asked.

export type SheetConfirm = ConfirmRequest & { onCancel: () => void };

export interface SheetProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The element that opens the sheet: a ui/ Button. Omit it when the sheet is opened from state. */
  trigger?: ReactElement<Record<string, unknown>>;
  /** Names the sheet ("Deploy to production"). */
  title: string;
  description?: ReactNode;
  /** The sections: SheetSection, each with a hairline label. */
  children?: ReactNode;
  /** The buttons at the bottom: Cancel, then the one primary action, with its reason when disabled. */
  footer?: ReactNode;
  /** An inline confirm step in place of the footer, or nothing. */
  confirm?: SheetConfirm | null;
  /** 640px by default, or 720px for wide content (tables, SQL). */
  width?: "default" | "wide";
  /** What opening focuses; the sheet itself (which reads its title) when omitted. */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Where focus goes on close (Base UI's `finalFocus`); what opened it when omitted (lib/return-focus.ts). */
  finalFocus?: DialogPrimitive.Popup.Props["finalFocus"];
}

export function Sheet({
  open,
  defaultOpen = false,
  onOpenChange,
  trigger,
  title,
  description,
  children,
  footer,
  confirm,
  width = "default",
  initialFocus,
  finalFocus,
}: SheetProps) {
  const [ownOpen, setOwnOpen] = useState(defaultOpen);
  const isOpen = open ?? ownOpen;
  const popup = useRef<HTMLDivElement>(null);
  const confirmRegion = useRef<HTMLDivElement>(null);
  const askedFrom = useRef<HTMLElement | null>(null);
  const confirmTitleId = useId();

  // While open, dialogs refuse to open anywhere (component-specs 12: no nesting).
  useEffect(() => (isOpen ? registerOpenLayer("sheet") : undefined), [isOpen]);
  const returnFocus = useReturnFocus(isOpen);

  // The confirm step takes focus when it appears and gives it back to the button that asked when it goes.
  const confirming = Boolean(confirm);
  useEffect(() => {
    if (confirming) {
      const active = popup.current?.ownerDocument.activeElement;
      askedFrom.current = active instanceof HTMLElement ? active : null;
      const region = confirmRegion.current;
      if (region) (tabbablesIn(region)[0] ?? region).focus();
      return;
    }
    const back = askedFrom.current;
    askedFrom.current = null;
    if (back?.isConnected) back.focus();
  }, [confirming]);

  const change = (next: boolean, reason?: string) => {
    // Esc closes the top layer: the confirm step before the sheet.
    if (!next && reason === "escape-key" && confirm) {
      confirm.onCancel();
      return;
    }
    setOwnOpen(next);
    onOpenChange?.(next);
  };

  return (
    <DialogPrimitive.Root open={isOpen} onOpenChange={(next, details) => change(next, details.reason)}>
      {trigger ? <DialogPrimitive.Trigger render={trigger} /> : null}
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop data-slot="scrim" className={cn("fixed inset-0 z-50 scrim", SCRIM_MOTION)} />
        <DialogPrimitive.Popup
          ref={popup}
          data-slot="sheet"
          initialFocus={initialFocus ?? popup}
          finalFocus={finalFocus ?? returnFocus}
          className={cn(
            "fixed inset-y-0 right-0 z-50 flex max-w-full flex-col rounded-l-md elev-4 outline-hidden",
            width === "wide" ? "w-sheet-max" : "w-sheet-width",
            SHEET_MOTION,
          )}
        >
          <InsideSheetContext.Provider value={true}>
            <header className="flex items-start justify-between gap-4 border-b border-border-1 px-6 py-5">
              <div className="flex min-w-0 flex-col gap-1">
                <DialogPrimitive.Title className="type-h2 text-text-primary">{title}</DialogPrimitive.Title>
                {description ? <DialogPrimitive.Description className="type-body text-text-secondary">{description}</DialogPrimitive.Description> : null}
              </div>
              <DialogPrimitive.Close render={<Button variant="ghost" size="dense" iconOnly icon={XIcon} aria-label="Close" className="-mt-1 -mr-2" />} />
            </header>
            <div data-slot="sheet-body" className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-6 py-5">
              {children}
            </div>
            {confirm ? (
              <div
                ref={confirmRegion}
                tabIndex={-1}
                role="group"
                aria-labelledby={confirmTitleId}
                data-slot="sheet-confirm"
                className="flex flex-col gap-3 border-t border-border-2 px-6 py-5 outline-hidden"
              >
                <div className="flex flex-col gap-1">
                  <p id={confirmTitleId} className="type-h2 text-text-primary">
                    {confirm.title}
                  </p>
                  <p className="type-body text-text-secondary">{confirm.consequence}</p>
                </div>
                <ConfirmActions key={confirmKey(confirm)} request={confirm} onCancel={confirm.onCancel} />
              </div>
            ) : null}
            {footer ? (
              <footer hidden={confirming} className="flex flex-wrap items-center justify-end gap-2 border-t border-border-1 px-6 py-4">
                {footer}
              </footer>
            ) : null}
          </InsideSheetContext.Provider>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** A section of a sheet: a hairline label ("Checks ———") over its content (component-specs Depth: hairline labels). */
export function SheetSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <h3 className="flex items-center gap-3 type-caption text-text-muted">
        <span className="shrink-0">{title}</span>
        <span aria-hidden="true" className="h-px flex-1 bg-border-1" />
      </h3>
      {children}
    </section>
  );
}
