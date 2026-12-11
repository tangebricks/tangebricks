import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { useContext, useEffect, useState } from "react";
import type { ReactElement, ReactNode, RefObject } from "react";
import { Button } from "./button.tsx";
import { Field } from "./field.tsx";
import { Input } from "./input.tsx";
import { DIALOG_ON_SHEET_ERROR, InsideSheetContext, registerOpenLayer, useSheetOpen } from "./lib/layers.ts";
import { useReturnFocus } from "./lib/return-focus.ts";
import { DIALOG_MOTION, SCRIM_MOTION, cn } from "./lib/utils.ts";

// Dialog (component-specs 12; DESIGN.md Elevation e4): centred, at most 480px, only for short confirms. It traps focus,
// Esc or Cancel closes it, and focus returns to what opened it, even when that was a menu item or the page unmounts the
// dialog on close (story 13.6, lib/return-focus.ts). The page behind is dimmed and blurred. A dialog never
// opens on top of a sheet: asked to, it stays closed (and says why in dev); a sheet uses its inline confirm step.
//
// ConfirmDialog is the confirm every destructive action uses: it names the object and the consequence, and a data-loss
// confirm (`typeToConfirm`) keeps its button disabled, with the reason beside it, until the object's name is typed.

export interface DialogProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The element that opens the dialog: a ui/ Button. Omit it when the dialog is opened from state. */
  trigger?: ReactElement<Record<string, unknown>>;
  /** A short question or statement, in sentence case. Names the dialog. */
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  /** The buttons, right-aligned: Cancel, then the one action. */
  footer?: ReactNode;
  /** What opening focuses; the first tab stop when omitted. */
  initialFocus?: RefObject<HTMLElement | null>;
}

export function Dialog({ open, defaultOpen = false, onOpenChange, trigger, title, description, children, footer, initialFocus }: DialogProps) {
  const insideSheet = useContext(InsideSheetContext);
  const sheetOpen = useSheetOpen();
  const blocked = insideSheet || sheetOpen;
  const [ownOpen, setOwnOpen] = useState(defaultOpen);
  const wanted = open ?? ownOpen;
  const refused = wanted && blocked;
  // An open dialog is a modal layer (the command palette's Ctrl+K waits for it to close).
  const shown = wanted && !blocked;
  useEffect(() => (shown ? registerOpenLayer("dialog") : undefined), [shown]);
  const finalFocus = useReturnFocus(shown);

  useEffect(() => {
    if (!refused) return;
    if (import.meta.env.DEV) console.error(DIALOG_ON_SHEET_ERROR);
    setOwnOpen(false);
    onOpenChange?.(false);
    // Only a new refusal reports; the callback's identity does not matter.
  }, [refused]);

  const change = (next: boolean) => {
    if (next && blocked) {
      if (import.meta.env.DEV) console.error(DIALOG_ON_SHEET_ERROR);
      return;
    }
    setOwnOpen(next);
    onOpenChange?.(next);
  };

  return (
    <DialogPrimitive.Root open={shown} onOpenChange={(next) => change(next)}>
      {trigger ? <DialogPrimitive.Trigger render={trigger} /> : null}
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop data-slot="scrim" className={cn("fixed inset-0 z-50 scrim", SCRIM_MOTION)} />
        <DialogPrimitive.Viewport className="fixed inset-0 z-50 flex items-center justify-center p-6">
          <DialogPrimitive.Popup
            data-slot="dialog"
            initialFocus={initialFocus}
            finalFocus={finalFocus}
            className={cn("flex w-full max-w-dialog-max flex-col gap-4 rounded-md p-5 elev-4 outline-hidden", DIALOG_MOTION)}
          >
            <div className="flex min-w-0 flex-col gap-1.5">
              <DialogPrimitive.Title className="type-h2 text-text-primary">{title}</DialogPrimitive.Title>
              {description ? <DialogPrimitive.Description className="type-body text-text-secondary">{description}</DialogPrimitive.Description> : null}
            </div>
            {children}
            {footer ? <div className="flex flex-wrap items-center justify-end gap-2">{footer}</div> : null}
          </DialogPrimitive.Popup>
        </DialogPrimitive.Viewport>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** What a confirm asks: shared by ConfirmDialog and a Sheet's inline confirm step. */
export type ConfirmRequest = {
  /** The question, naming the object ("Delete the invoices table?"). */
  title: string;
  /** What happens, in a sentence ("Its 1,284 records are deleted. This can't be undone."). */
  consequence: ReactNode;
  /** Verb first, naming what it does ("Delete table"). */
  confirmLabel: string;
  cancelLabel?: string;
  onConfirm: () => void;
} & (
  | { tone?: "default"; objectName?: string; typeToConfirm?: never }
  | {
      /** The final step of a destructive action: a danger button, and the object named. */
      tone: "danger";
      /** The object the action destroys, as the user knows it ("invoices"). */
      objectName: string;
      /** Data loss: the confirm stays disabled until `objectName` is typed. */
      typeToConfirm?: boolean;
    }
);

/** Why the typed-name confirm is still disabled, or nothing when the name matches. */
export function typedNameReason(objectName: string, typed: string): string | undefined {
  if (typed === objectName) return undefined;
  if (typed.trim() === "") return `Type ${objectName} to confirm.`;
  return `That doesn't match. Type ${objectName} exactly to confirm.`;
}

/** Identifies a confirm request, so a new request gets fresh actions (an empty typed-name field). */
export function confirmKey(request: ConfirmRequest): string {
  return [request.title, request.confirmLabel, request.tone === "danger" ? request.objectName : ""].join("|");
}

/** The typed-name field (data-loss confirms) and the Cancel and confirm buttons. */
export function ConfirmActions({ request, onCancel }: { request: ConfirmRequest; onCancel: () => void }) {
  const [typed, setTyped] = useState("");
  const typeName = request.tone === "danger" && request.typeToConfirm ? request.objectName : undefined;
  const reason = typeName !== undefined ? typedNameReason(typeName, typed) : undefined;
  // Warned once per request, not on every render.
  const key = confirmKey(request);
  useEffect(() => {
    if (!import.meta.env.DEV || request.tone !== "danger") return;
    const named = request.title.includes(request.objectName) || (typeof request.consequence === "string" && request.consequence.includes(request.objectName));
    if (!named) console.warn(`Confirm: a destructive confirm names its object; neither the title nor the consequence mentions "${request.objectName}".`);
  }, [key]);
  return (
    <div data-slot="confirm-actions" className="flex min-w-0 flex-col gap-4">
      {typeName !== undefined ? (
        <Field label={`Type ${typeName} to confirm`}>
          <Input
            mono
            autoComplete="off"
            spellCheck={false}
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && reason === undefined) request.onConfirm();
            }}
          />
        </Field>
      ) : null}
      <div className="flex items-start justify-end gap-2">
        <Button variant="secondary" onClick={onCancel}>
          {request.cancelLabel ?? "Cancel"}
        </Button>
        {/* While disabled, the reason shows under the button, right-aligned. */}
        <Button
          className="flex-col items-end gap-1 text-right"
          variant={request.tone === "danger" ? "danger" : "primary"}
          disabled={reason !== undefined}
          disabledReason={reason ?? ""}
          onClick={reason === undefined ? request.onConfirm : undefined}
        >
          {request.confirmLabel}
        </Button>
      </div>
    </div>
  );
}

export type ConfirmDialogProps = ConfirmRequest & {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger?: ReactElement<Record<string, unknown>>;
};

export function ConfirmDialog(props: ConfirmDialogProps) {
  const { open, onOpenChange, trigger, ...request } = props;
  const [ownOpen, setOwnOpen] = useState(false);
  const isOpen = open ?? ownOpen;
  const change = (next: boolean) => {
    setOwnOpen(next);
    onOpenChange?.(next);
  };
  const confirm = () => {
    request.onConfirm();
    change(false);
  };
  return (
    <Dialog open={isOpen} onOpenChange={change} trigger={trigger} title={request.title} description={request.consequence}>
      <ConfirmActions key={confirmKey(request)} request={{ ...request, onConfirm: confirm } as ConfirmRequest} onCancel={() => change(false)} />
    </Dialog>
  );
}
