import { useEffect, useState } from "react";
import { useTruncated } from "./lib/hooks.ts";
import { FOCUS_RING, cn } from "./lib/utils.ts";
import { Tooltip } from "./tooltip.tsx";

// The single-line rule (component-specs Depth and character; DESIGN.md Typography): text in a row, tag, card title or
// cell never wraps. It is cut off with an ellipsis, and the full text shows in a tooltip only while it is cut off. The
// full text stays in the DOM, so it is also the accessible name.
//
// Keyboard users reach the full text too. Inside a focusable host marked with `data-reveals-truncated` (a focusable
// table row, a list row), the tooltip opens while the host has keyboard focus, so the text adds no tab stop and no
// control nested in an option. Anywhere else, cut-off text becomes a tab stop of its own and opens its tooltip on focus.

/** The attribute a focusable row sets so the cut-off text inside it shows its tooltip while the row has focus. */
export const REVEALS_TRUNCATED = "data-reveals-truncated";

export interface TruncatedTextProps {
  children: string;
  /** Type and colour classes from the owning ui/ component. */
  className?: string;
  id?: string;
}

export function TruncatedText({ children, className, id }: TruncatedTextProps) {
  const [element, setElement] = useState<HTMLSpanElement | null>(null);
  const truncated = useTruncated(element, children);
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [hostFocused, setHostFocused] = useState(false);
  const [ownOpen, setOwnOpen] = useState(false);

  useEffect(() => {
    setHost(element?.closest<HTMLElement>(`[${REVEALS_TRUNCATED}]`) ?? null);
  }, [element]);

  useEffect(() => {
    if (!host) return;
    // Focus that follows a press on the row is the mouse's: the hover already shows the tooltip there.
    // The press's focus comes in the same task, so the flag only lives until the next one.
    let pressed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onPointerDown = () => {
      pressed = true;
      clearTimeout(timer);
      timer = setTimeout(() => {
        pressed = false;
      }, 0);
    };
    const onFocus = (event: FocusEvent) => {
      if (event.target === host) setHostFocused(!pressed);
    };
    const onBlur = (event: FocusEvent) => {
      if (event.target === host) setHostFocused(false);
    };
    host.addEventListener("pointerdown", onPointerDown);
    host.addEventListener("focus", onFocus);
    host.addEventListener("blur", onBlur);
    return () => {
      clearTimeout(timer);
      host.removeEventListener("pointerdown", onPointerDown);
      host.removeEventListener("focus", onFocus);
      host.removeEventListener("blur", onBlur);
    };
  }, [host]);

  const focusable = truncated && !host;
  return (
    <Tooltip
      content={children}
      disabled={!truncated}
      open={truncated && (ownOpen || hostFocused)}
      onOpenChange={(open, reason) => {
        setOwnOpen(open);
        // Esc closes it even while the host keeps the focus. Other closes (another tooltip opening) leave a focused
        // host's tooltip open, so every cut-off text in the focused row shows its full text.
        if (!open && reason === "escape-key") setHostFocused(false);
      }}
    >
      <span
        ref={setElement}
        id={id}
        tabIndex={focusable ? 0 : undefined}
        data-slot="truncated-text"
        data-truncated={truncated || undefined}
        className={cn("block min-w-0 truncate", focusable && cn("rounded-xs", FOCUS_RING), className)}
      >
        {children}
      </span>
    </Tooltip>
  );
}
