import { cn } from "./lib/utils.ts";
import { TruncatedText } from "./truncated-text.tsx";

// Status tag (component-specs 5; DESIGN.md Components: Tag, Status dot): a pill with an inset ring, a dot and a word
// ("On", "Needs setup", "Failing", "Risky", "Beta"). The dot carries a 3px halo in its own colour, and the colour is
// never the only signal: the word is required by the types. Warn and danger get a tinted fill of at most 8%. Every tag
// encodes a state; there are no decorative tags. A long word stays on one line, with the full text in a tooltip.

/** The status roles (DESIGN.md colors): ok, warn, danger, info, and neutral for states with no colour of their own. */
export type Status = "ok" | "warn" | "danger" | "info" | "neutral";

// Class names are written out in full so Tailwind finds them.
const DOT: Record<Status, string> = {
  ok: "bg-status-ok halo-ok",
  warn: "bg-status-warn halo-warn",
  danger: "bg-status-danger halo-danger",
  info: "bg-status-info halo-info",
  neutral: "bg-text-muted halo-neutral",
};

const FILL: Record<Status, string | undefined> = {
  ok: undefined,
  warn: "bg-status-warn/8",
  danger: "bg-status-danger/8",
  info: undefined,
  neutral: undefined,
};

/** A 6px status dot with its halo. Always placed beside a word; it is hidden from assistive technology. */
export function StatusDot({ status }: { status: Status }) {
  return (
    <span aria-hidden="true" data-slot="status-dot" data-status={status} className={cn("inline-block size-status-dot shrink-0 rounded-full", DOT[status])} />
  );
}

export interface TagProps {
  /** The colour role. It must match the word: "Failing" is danger, "On" is ok. */
  status: Status;
  /** The word: a state in sentence case. Required, so colour is never the only signal. */
  children: string;
  /** Layout classes only. */
  className?: string;
}

export function Tag({ status, children, className }: TagProps) {
  if (import.meta.env.DEV && children.trim() === "") console.warn("Tag: a status tag needs a word beside its colour.");
  return (
    <span
      data-slot="tag"
      data-status={status}
      className={cn(
        "inline-flex h-tag-height max-w-full min-w-0 shrink-0 items-center gap-1.5 rounded-full px-2 ring-1 ring-border-2 ring-inset",
        FILL[status],
        className,
      )}
    >
      <StatusDot status={status} />
      <TruncatedText className="type-micro text-text-primary">{children}</TruncatedText>
    </span>
  );
}
