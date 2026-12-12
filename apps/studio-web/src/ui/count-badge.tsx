import { cn } from "./lib/utils.ts";

// Count badge (component-specs 5; DESIGN.md components: count-badge): an 18px pill of the platinum material with
// tabular numbers, such as the Inbox count. Above the cap it shows "99+". A zero count is hidden unless `showZero`.

export interface CountBadgeProps {
  count: number;
  /** The largest number shown; above it the badge shows "<max>+". */
  max?: number;
  /** Shows "0" instead of hiding the badge when the count is zero. */
  showZero?: boolean;
  /** What is counted, for screen readers ("items to review"); read after the number. */
  label?: string;
  /** Part of the count could not be read: "<count>+", or "?" when nothing was counted; never hidden. */
  unknown?: boolean;
  /** Layout classes only. */
  className?: string;
}

/** The text a count badge shows: a whole number, or "<max>+" above the cap. */
export function formatCount(count: number, max = 99): string {
  const whole = Math.max(0, Math.floor(count));
  return whole > max ? `${max}+` : String(whole);
}

/** The text of a count that is partly unknown: "<count>+", or "?" when nothing was counted. */
export function formatUnknownCount(count: number, max = 99): string {
  return Math.max(0, Math.floor(count)) > 0 ? `${formatCount(count, max)}+` : "?";
}

export function CountBadge({ count, max = 99, showZero = false, label, unknown = false, className }: CountBadgeProps) {
  if (Math.max(0, Math.floor(count)) === 0 && !showZero && !unknown) return null;
  return (
    <span
      data-slot="count-badge"
      className={cn(
        "inline-flex h-badge-height min-w-badge-height shrink-0 items-center justify-center rounded-full px-1.5 platinum type-micro text-on-platinum tabular-nums",
        className,
      )}
    >
      {unknown ? formatUnknownCount(count, max) : formatCount(count, max)}
      {label ? <span className="sr-only"> {label}</span> : null}
    </span>
  );
}
