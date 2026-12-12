import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { cn } from "./lib/utils.ts";

// Skeleton and loading (component-specs 22; EXPERIENCE.md State Patterns): skeletons match the real layout (a text
// line, a title, a tag, a control, a table row), so nothing jumps when the content arrives. A spinner is used only
// inside buttons. If loading takes over 10s, a plain message is added. The pulse is opacity only and stops under
// reduced motion.

/** How long loading may take before the plain message appears (EXPERIENCE.md: after 10s). */
export const SLOW_LOADING_MS = 10_000;

type SkeletonShape = "text" | "title" | "tag" | "control" | "row" | "row-two-line";

// Each shape is the height of what it stands in for. Class names are written out in full so Tailwind finds them.
const SHAPE: Record<SkeletonShape, string> = {
  text: "h-3 rounded-xs",
  title: "h-6 rounded-xs",
  tag: "h-tag-height rounded-full",
  control: "h-control-height rounded",
  row: "h-row-height rounded-xs",
  "row-two-line": "h-row-height-two-line rounded-xs",
};

export interface SkeletonProps {
  shape?: SkeletonShape;
  /** Layout classes only: the width the real content takes (`w-24`, `w-full`). */
  className?: string;
}

/** One placeholder block. Hidden from assistive technology; the surrounding Loading region says what is loading. */
export function Skeleton({ shape = "text", className }: SkeletonProps) {
  return (
    <span aria-hidden="true" data-slot="skeleton" data-shape={shape} className={cn("block bg-surface-3 motion-safe:animate-pulse", SHAPE[shape], className)} />
  );
}

/** Whether `loading` has lasted longer than `afterMs` (0 means at once). Resets when loading stops. */
export function useSlowLoading(loading: boolean, afterMs: number = SLOW_LOADING_MS): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!loading) {
      setSlow(false);
      return;
    }
    if (afterMs <= 0) {
      setSlow(true);
      return;
    }
    const timer = setTimeout(() => setSlow(true), afterMs);
    return () => clearTimeout(timer);
  }, [loading, afterMs]);
  return loading && slow;
}

/** The sentence shown once loading is slow: plain, no apology. */
export const SLOW_LOADING_MESSAGE = "This is taking longer than usual. It will show here as soon as it loads.";

export interface LoadingProps {
  /** What is loading, for screen readers ("Loading invoices"). */
  label: string;
  /** The skeletons, laid out like the real content. */
  children: ReactNode;
  /** When the plain message appears; 10s by default. */
  slowAfterMs?: number;
  /** Layout classes only. */
  className?: string;
}

/** A busy region holding skeletons; after 10s it adds a plain message. */
export function Loading({ label, children, slowAfterMs = SLOW_LOADING_MS, className }: LoadingProps) {
  const slow = useSlowLoading(true, slowAfterMs);
  return (
    <div role="status" aria-busy="true" aria-label={label} data-slot="loading" className={cn("flex min-w-0 flex-col gap-3", className)}>
      {children}
      {slow ? (
        <p data-slot="loading-slow" className="type-caption text-text-secondary">
          {SLOW_LOADING_MESSAGE}
        </p>
      ) : null}
    </div>
  );
}
