import type { Icon } from "@phosphor-icons/react";
import type { ComponentPropsWithRef, ReactNode } from "react";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";

// Filter chip (component-specs 5; EXPERIENCE.md Bricks, story 10.1): a pill that narrows a list, pressed or not (the
// category chips, "Include experimental"). Pressed is a checked state, so it carries the platinum ring; the word is
// always there, and aria-pressed says the state to assistive technology. Chips sit in a ChipGroup, named for what they
// filter.

export interface FilterChipProps extends Omit<ComponentPropsWithRef<"button">, "children" | "className" | "type" | "aria-pressed"> {
  pressed: boolean;
  /** The word on the chip, in sentence case. */
  children: string;
  /** A Phosphor icon before the word (14px). */
  icon?: Icon;
}

export function FilterChip({ pressed, children, icon: IconComponent, ...props }: FilterChipProps) {
  return (
    <button
      {...props}
      type="button"
      aria-pressed={pressed}
      data-slot="filter-chip"
      data-pressed={pressed ? "true" : "false"}
      className={cn(
        "inline-flex h-control-height-dense shrink-0 items-center gap-1.5 rounded-full px-3 type-label whitespace-nowrap ring-1 ring-inset",
        pressed ? "bg-surface-3 text-text-primary ring-platinum" : "text-text-secondary ring-border-2 hover:bg-surface-3 hover:text-text-primary",
        HOVER_MOTION,
        FOCUS_RING,
      )}
    >
      {IconComponent ? <IconComponent size={14} aria-hidden="true" className="shrink-0" /> : null}
      {children}
    </button>
  );
}

export function ChipGroup({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div role="group" aria-label={label} data-slot="chip-group" className={cn("flex min-w-0 flex-wrap items-center gap-1.5", className)}>
      {children}
    </div>
  );
}
