import { ArrowClockwiseIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useId } from "react";
import { Button } from "./button.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";

// Error state (EXPERIENCE.md State Patterns; component-specs Cross-cutting rules; AD-10): a sentence, a Retry button and
// an optional collapsed "Details" holding the code. It never shows a raw code alone and never apologises. The sentence
// comes from the caller (the copy module maps codes to sentences); this component only renders it.

export interface ErrorStateProps {
  /** What went wrong, in plain words ("The rows didn't load because the project is offline."). */
  sentence: string;
  onRetry: () => void;
  /** The retry button's label; "Try again" by default. */
  retryLabel?: string;
  /** While a retry runs: the button keeps its label and shows a spinner. */
  retrying?: boolean;
  /** The raw code or message, collapsed under "Details" for support. */
  details?: string;
  /** Layout classes only. */
  className?: string;
  /**
   * Story 12.8: `data-*` attributes for the Retry button. The phone marks it `data-phone-action="retry"`: a refetch is a
   * read, the one control the phone's page area allows besides Inbox accept and reject.
   */
  retryData?: Record<`data-${string}`, string>;
}

const APOLOGY = /\b(sorry|apologi[sz]e|apologies|oops|unfortunately)\b/i;
const RAW_CODE = /^[A-Z0-9_.:-]+$/;

export function ErrorState({ sentence, onRetry, retryLabel = "Try again", retrying = false, details, className, retryData }: ErrorStateProps) {
  const sentenceId = useId();
  if (import.meta.env.DEV) {
    if (APOLOGY.test(sentence)) console.warn("ErrorState: say what happened and what to do; don't apologise.");
    if (RAW_CODE.test(sentence.trim())) console.warn("ErrorState: give a sentence, not a raw code; put the code in `details`.");
  }
  return (
    <div data-slot="error-state" className={cn("flex min-w-0 flex-col items-start gap-3", className)}>
      <p id={sentenceId} className="flex items-start gap-2 type-body text-text-primary">
        <WarningCircleIcon size={20} aria-hidden="true" className="shrink-0 text-status-danger" />
        <span className="min-w-0">{sentence}</span>
      </p>
      <Button icon={ArrowClockwiseIcon} loading={retrying} onClick={onRetry} aria-describedby={sentenceId} {...retryData}>
        {retryLabel}
      </Button>
      {details ? (
        <details data-slot="error-details" className="min-w-0 type-caption text-text-secondary">
          <summary className={cn("w-fit cursor-pointer rounded-xs select-none hover:text-text-primary", HOVER_MOTION, FOCUS_RING)}>Details</summary>
          <code className="mt-2 block rounded elev-sunk px-2 py-1 type-mono break-all text-text-secondary">{details}</code>
        </details>
      ) : null}
    </div>
  );
}
