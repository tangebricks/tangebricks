import { ArrowsLeftRightIcon, XIcon } from "@phosphor-icons/react";
import { COMPARE_COPY } from "../copy/workflows.ts";
import { Button } from "../ui/button.tsx";

// Story 9.9 review: while two versions are compared, every page that draws the compared state (Workflows, Bricks, Data)
// is read-only (the store's canvasLock). Off the Workflows page, whose canvas has its own compare banner, this strip under
// the top bar says so and offers Exit compare. It also says when the project has moved past the compared version.
// Props only: StudioShell passes the store's state and action.

export interface CompareStripProps {
  fromRev: number;
  toRev: number;
  /** The project's revision now. */
  currentRevision: number;
  onExit: () => void;
}

export function CompareStrip({ fromRev, toRev, currentRevision, onExit }: CompareStripProps) {
  return (
    <section
      aria-label={COMPARE_COPY.label}
      data-testid="compare-strip"
      className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border-1 px-4 py-1"
    >
      <p className="flex min-w-0 flex-wrap items-center gap-2 type-body text-text-secondary">
        <ArrowsLeftRightIcon size={16} aria-hidden="true" className="shrink-0" />
        <span>
          {COMPARE_COPY.heading(fromRev, toRev)}. {COMPARE_COPY.stripBody}
        </span>
        {currentRevision > toRev ? <span data-testid="compare-head-moved">{COMPARE_COPY.headMoved(toRev, currentRevision)}</span> : null}
      </p>
      <Button data-testid="compare-strip-exit" variant="ghost" size="dense" icon={XIcon} onClick={onExit}>
        {COMPARE_COPY.exit}
      </Button>
    </section>
  );
}
