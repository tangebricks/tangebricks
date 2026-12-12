import { WarningIcon, WrenchIcon } from "@phosphor-icons/react";
import { useEffect, useId, useRef } from "react";
import { Button } from "./button.tsx";
import { HIGHLIGHT_MS, cn } from "./lib/utils.ts";

// Fix-it (EXPERIENCE.md Fix-it pattern; AD-10): every issue shows a sentence, a Fix button, and a jump straight to the
// exact field, which is then focused and highlighted for 2s. The sentence comes from the caller (the copy module maps
// codes and readiness needs to sentences). `onFix` opens whatever holds the field (a tab, the inspector); FixIt then
// waits for the field to mount, focuses it, scrolls it into view and highlights it. Under reduced motion the scroll
// is instant and nothing animates.

// The highlight: a warn ring set by a data attribute, so it sits over the control's own variant classes. Class names
// are written out in full so Tailwind finds them.
const HIGHLIGHT_CLASSES = ["data-fix-highlight:ring-2", "data-fix-highlight:ring-status-warn"];
const FOCUSABLE = 'input:not([type="hidden"]), select, textarea, button, a[href], [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

const timers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

/**
 * Jumps to a field: focuses it (or the first focusable element inside it), scrolls it into view and highlights it for
 * 2s. Calling it again on the same field restarts the 2s.
 */
export function highlightField(field: HTMLElement): void {
  const target = field.matches(FOCUSABLE) ? field : (field.querySelector<HTMLElement>(FOCUSABLE) ?? field);
  target.focus({ preventScroll: true });
  const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  field.scrollIntoView?.({ block: "center", behavior: reduced ? "auto" : "smooth" });
  field.classList.add(...HIGHLIGHT_CLASSES);
  field.setAttribute("data-fix-highlight", "");
  const previous = timers.get(field);
  if (previous) clearTimeout(previous);
  timers.set(
    field,
    setTimeout(() => {
      field.removeAttribute("data-fix-highlight");
      field.classList.remove(...HIGHLIGHT_CLASSES);
      timers.delete(field);
    }, HIGHLIGHT_MS),
  );
}

// How long FixIt waits for the field to mount after `onFix` (a tab or panel opening), in steps of one frame or so.
const MOUNT_TRIES = 20;
const MOUNT_STEP_MS = 25;

export interface FixItProps {
  /** What is wrong and where, in plain words ("The Send email step has no recipient."). */
  sentence: string;
  /** The id of the field to jump to: a control's id, or an element holding the control. */
  targetId: string;
  /** Opens whatever holds the field (switches the tab, selects the step), before the jump. */
  onFix?: () => void;
  /** The button's label; "Fix" by default. */
  fixLabel?: string;
  /** Layout classes only. */
  className?: string;
}

export function FixIt({ sentence, targetId, onFix, fixLabel = "Fix", className }: FixItProps) {
  const sentenceId = useId();
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (pending.current && clearTimeout(pending.current)), []);

  const jump = () => {
    onFix?.();
    if (pending.current) clearTimeout(pending.current);
    let tries = 0;
    const attempt = () => {
      const field = document.getElementById(targetId);
      if (field) {
        pending.current = null;
        highlightField(field);
      } else if (tries++ < MOUNT_TRIES) {
        pending.current = setTimeout(attempt, MOUNT_STEP_MS);
      } else if (import.meta.env.DEV) {
        console.warn(`FixIt: no element with id "${targetId}" to jump to.`);
      }
    };
    // After `onFix`'s updates have rendered, so the field found is the one on screen.
    pending.current = setTimeout(attempt, 0);
  };

  return (
    <div data-slot="fix-it" className={cn("flex min-w-0 items-center gap-3", className)}>
      <WarningIcon size={16} aria-hidden="true" className="shrink-0 text-status-warn" />
      <p id={sentenceId} className="min-w-0 flex-1 type-body text-text-primary">
        {sentence}
      </p>
      <Button size="dense" icon={WrenchIcon} onClick={jump} aria-describedby={sentenceId}>
        {fixLabel}
      </Button>
    </div>
  );
}
