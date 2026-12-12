import { DesktopIcon, DeviceMobileIcon } from "@phosphor-icons/react";
import { createContext, useContext } from "react";
import type { ReactNode } from "react";
import { PHONE_COPY } from "../copy/phone.ts";
import { Button } from "../ui/button.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "../ui/lib/utils.ts";
import { Tooltip } from "../ui/tooltip.tsx";
import { useNarrowWindow } from "./use-phone.ts";

// Review of #230 (H1): the two ways between the frames on a narrow window. "Use desktop view" (a button in the phone
// header) shows the desktop shell now and for the session. "Phone view" (an item in the desktop sidebar's footer, shown
// only below 1024px; in the layout, never floating over a sheet or the canvas) forgets that choice and opens the
// project's Overview, a page change the leave guard asks about first when a page has unsaved edits.

/** The phone header's "Use desktop view". */
export function UseDesktopButton({ onChoose }: { onChoose: () => void }) {
  return (
    <Button variant="ghost" size="dense" icon={DesktopIcon} onClick={onChoose} data-testid="phone-use-desktop">
      {PHONE_COPY.useDesktop}
    </Button>
  );
}

/** What "Phone view" does in the frame shown: set by the project and org frames around the desktop shell. */
const PhoneViewContext = createContext<(() => void) | null>(null);

export function PhoneViewProvider({ onChoose, children }: { onChoose: () => void; children: ReactNode }) {
  return <PhoneViewContext.Provider value={onChoose}>{children}</PhoneViewContext.Provider>;
}

/**
 * The desktop sidebar footer's "Phone view": only inside a frame that offers it, and only while the window is narrower
 * than 1024px. Shaped like a nav item (icon only, with a tooltip, when the sidebar is collapsed).
 */
export function PhoneViewItem({ collapsed }: { collapsed: boolean }) {
  const choose = useContext(PhoneViewContext);
  const narrow = useNarrowWindow();
  if (!choose || !narrow) return null;
  const button = (
    <button
      type="button"
      data-testid="desktop-phone-view"
      onClick={choose}
      className={cn(
        "relative flex h-control-height w-full min-w-0 items-center gap-2.5 rounded px-2.5 type-label text-text-secondary hover:bg-surface-2 hover:text-text-primary",
        collapsed && "justify-center px-0",
        HOVER_MOTION,
        FOCUS_RING,
      )}
    >
      <DeviceMobileIcon size={20} aria-hidden="true" className="shrink-0" />
      <span className={collapsed ? "sr-only" : "min-w-0 flex-1 truncate text-left"}>{PHONE_COPY.phoneView}</span>
    </button>
  );
  return (
    <li>
      {collapsed ? (
        <Tooltip content={PHONE_COPY.phoneView} side="right">
          {button}
        </Tooltip>
      ) : (
        button
      )}
    </li>
  );
}
