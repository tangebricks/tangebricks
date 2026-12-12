import { ArrowLeftIcon, EyeIcon, XIcon } from "@phosphor-icons/react";
import type { Ref } from "react";
import { Button } from "../ui/button.tsx";

// Story 8.5 (EXPERIENCE.md Inbox; R11): the slim strip above the pages while a suggested change is previewed on the
// canvas (Inbox's "Show on canvas", or a `?proposal=` URL). It says what is on screen and offers the way back: Back to
// Inbox (to the item, where it is accepted or rejected: nothing is decided here) and Exit preview. It replaces the old
// proposal review bar. Props only: StudioShell passes the store's actions.

const PREVIEW_STRIP_TEXT = "Previewing a suggested change";

export interface ProposalPreviewStripProps {
  /** Back to the item in Inbox. */
  onBack: () => void;
  /** Ends the preview and stays on this page. */
  onExit: () => void;
  /** The strip's element, which the Inbox pop-ups measure to sit under it (story 8.13). */
  ref?: Ref<HTMLElement>;
}

export function ProposalPreviewStrip({ onBack, onExit, ref }: ProposalPreviewStripProps) {
  return (
    <section
      ref={ref}
      aria-label="Suggested change preview"
      data-testid="proposal-preview-strip"
      className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border-1 px-4 py-1"
    >
      <p className="flex min-w-0 items-center gap-2 type-body text-text-secondary">
        <EyeIcon size={16} aria-hidden="true" className="shrink-0" />
        <span>{PREVIEW_STRIP_TEXT}. Accept or reject it in Inbox; nothing can be changed while it shows.</span>
      </p>
      <div className="flex items-center gap-2">
        <Button data-testid="proposal-back-to-inbox" size="dense" icon={ArrowLeftIcon} onClick={onBack}>
          Back to Inbox
        </Button>
        <Button data-testid="proposal-exit-preview" variant="ghost" size="dense" icon={XIcon} onClick={onExit}>
          Exit preview
        </Button>
      </div>
    </section>
  );
}
