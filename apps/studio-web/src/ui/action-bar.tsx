import type { ReactNode } from "react";
import { cn } from "./lib/utils.ts";

// Floating action bar (DESIGN.md Components; component-specs depth table, e3): the actions of a review, pinned 20px
// above the bottom of the scrolling page so they stay in reach while the changes scroll under it. A status line on the
// left says what the actions will do or why they can't ("2 of 3 changes chosen", "Only builders can accept changes."),
// and the buttons sit on the right, at most one primary. The status line has an id, so a disabled button can point at
// it as its visible reason. The bar is a labelled region in the normal tab order, after the content it acts on.

export interface ActionBarProps {
  /** What the bar holds, for screen readers ("Review this suggested change"). */
  label: string;
  /** The status line: what the main action will do, or why the actions are disabled. */
  status: ReactNode;
  /** The status line's id, so buttons can be described by it. */
  statusId?: string;
  /** The actions: ui/ Buttons, at most one primary. */
  children: ReactNode;
  /** Layout classes only. */
  className?: string;
}

export function ActionBar({ label, status, statusId, children, className }: ActionBarProps) {
  return (
    <div
      role="region"
      aria-label={label}
      data-slot="action-bar"
      className={cn("sticky bottom-5 z-10 flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-md py-2 pr-2 pl-4 elev-3", className)}
    >
      <p id={statusId} data-slot="action-bar-status" className="min-w-0 type-body text-text-secondary tabular-nums">
        {status}
      </p>
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">{children}</div>
    </div>
  );
}
