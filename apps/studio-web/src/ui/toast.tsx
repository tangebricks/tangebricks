import { ArrowClockwiseIcon, ArrowCounterClockwiseIcon, CheckCircleIcon, WarningOctagonIcon, XIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { Toaster as SonnerToaster, toast as sonnerToast } from "sonner";
import { Button } from "./button.tsx";
import { useSheetOpen } from "./lib/layers.ts";
import { cn } from "./lib/utils.ts";

// Toast (component-specs 13; Sonner): bottom right, for the results of the user's own actions. A reversible action
// offers Undo in the toast ("Step deleted · Undo"); Undo calls the action's undo and closes the toast. A toast lasts 5s
// and pauses while the pointer is over the toasts (Sonner expands the stack then). A failure (story 13.6) stays until it
// is dismissed, so it is never missed, and offers Retry when the action can be tried again. Toasts never take focus: they are
// announced politely, and Alt+T reaches them from the keyboard. Agent activity is not a toast: it is the Inbox pop-up.
//
// Sonner positions and stacks the toasts; the card is ours, an e3 surface. Its own styles are off (`unstyled`), and its
// enter and exit follow Studio's depth motion (TOAST_MOTION): a fade plus 6px from below over the slow duration, in
// place of Sonner's full-height slide; under reduced motion, the fade only.

/**
 * Classes on Sonner's toast element. Sonner's rules are unlayered, so these win with !important: the platinum focus
 * ring; one transition (slow, ease-out); and, while a toast is entering (`data-mounted=false`) or the front toast is
 * leaving (`data-removed=true`), no Sonner transform, only 6px down (motion-safe) and Sonner's opacity 0.
 */
export const TOAST_MOTION = [
  "focus-visible:focus-ring! transition! duration-slow! ease-out!",
  "data-[mounted=false]:transform-none! motion-safe:data-[mounted=false]:translate-y-1.5!",
  "data-[removed=true]:data-[front=true]:transform-none! motion-safe:data-[removed=true]:data-[front=true]:translate-y-1.5!",
].join(" ");

/** How long a toast stays, in ms (component-specs 13). */
export const TOAST_DURATION = 5000;

export interface ToastOptions {
  /** A second line, when the message needs one. */
  description?: string;
  /** Reverses the action: shows Undo in the toast. */
  undo?: () => void;
  /** Undo's label; "Undo" by default. */
  undoLabel?: string;
  /** A failed action: a danger icon instead of the check, and the toast stays until dismissed (story 13.6). */
  tone?: "success" | "error";
  /** Tries the failed action again: shows Retry in the toast, which calls it and closes the toast. */
  retry?: () => void;
  /**
   * The toast's own control in place of Undo, rendered live for the toast's lifetime, so it can follow the page's state
   * (story 8.9: Undo while the change is the latest, then a link to History). Build it from `ui/` (a dense Button or a
   * Link); `dismiss` closes the toast. Such a toast stays until dismissed (its close button, or `dismiss`).
   */
  action?: (dismiss: () => void) => ReactNode;
  /** The card's `data-testid` (story 9.10: the canvas's delete toast keeps its id). */
  testId?: string;
}

/**
 * The Toaster: render it once, at the app root (or in the gallery). While a sheet is open the toasts sit under its scrim
 * (z 40, the scrim is 50), so a toast that stays until dismissed never covers the sheet's footer buttons (story 13.2:
 * the template's toast over the deploy sheet's Deploy); they show again when the sheet closes.
 */
export function Toaster() {
  const sheetOpen = useSheetOpen();
  return (
    <SonnerToaster
      position="bottom-right"
      {...(sheetOpen ? { style: { zIndex: 40 } } : {})}
      duration={TOAST_DURATION}
      visibleToasts={3}
      gap={8}
      offset={20}
      containerAriaLabel="Notifications"
      toastOptions={{
        unstyled: true,
        className: TOAST_MOTION,
      }}
    />
  );
}

function ToastCard({
  id,
  message,
  description,
  undo,
  undoLabel = "Undo",
  tone = "success",
  retry,
  action,
  testId,
}: ToastOptions & { id: string | number; message: string }) {
  const Icon = tone === "error" ? WarningOctagonIcon : CheckCircleIcon;
  return (
    <div className="w-full">
      <div data-slot="toast" data-testid={testId} className="flex w-full min-w-0 items-start gap-3 rounded-md py-3 pr-2 pl-3 elev-3">
        <Icon size={16} aria-hidden="true" className={cn("mt-0.5 shrink-0", tone === "error" ? "text-status-danger" : "text-status-ok")} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <p className="type-body text-text-primary">{message}</p>
          {description ? <p className="type-caption text-text-secondary">{description}</p> : null}
        </div>
        {action ? (
          <div data-slot="toast-action" className="flex shrink-0 items-center">
            {action(() => sonnerToast.dismiss(id))}
          </div>
        ) : null}
        {retry && !action ? (
          <Button
            variant="secondary"
            size="dense"
            icon={ArrowClockwiseIcon}
            onClick={() => {
              sonnerToast.dismiss(id);
              retry();
            }}
          >
            Retry
          </Button>
        ) : null}
        {undo && !action && !retry ? (
          <Button
            variant="secondary"
            size="dense"
            icon={ArrowCounterClockwiseIcon}
            onClick={() => {
              undo();
              sonnerToast.dismiss(id);
            }}
          >
            {undoLabel}
          </Button>
        ) : null}
        <Button variant="ghost" size="dense" iconOnly icon={XIcon} aria-label="Dismiss" onClick={() => sonnerToast.dismiss(id)} />
      </div>
    </div>
  );
}

/** How long a toast stays: a failure or a toast with its own `action` until dismissed; any other TOAST_DURATION. */
export function toastDuration(options: Pick<ToastOptions, "tone" | "action">): number {
  return options.action || options.tone === "error" ? Number.POSITIVE_INFINITY : TOAST_DURATION;
}

/**
 * Shows a toast for the result of the user's own action; returns its id. A failure (story 13.6) and a toast with its own
 * `action` (story 8.9 review: a template's Undo) stay until dismissed, with the close button; every other toast lasts
 * TOAST_DURATION.
 */
export function toast(message: string, options: ToastOptions = {}): string | number {
  return sonnerToast.custom((id) => <ToastCard id={id} message={message} {...options} />, {
    duration: toastDuration(options),
  });
}

/** Closes one toast, or every toast. */
export function dismissToast(id?: string | number) {
  sonnerToast.dismiss(id);
}
