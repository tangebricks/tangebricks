import type { Icon } from "@phosphor-icons/react";
import type { ComponentPropsWithRef } from "react";
import { fieldAria, useFieldControl } from "./field.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";

// Input (component-specs 3; DESIGN.md: a sunk well, 32px). Single line: long values scroll inside the well, never wrap.
// Inside a Field it takes the label, the description, aria-invalid and the disabled reason from it. It has no
// `disabled` prop: it is disabled only by its Field's `disabledReason`, so a disabled input always says why.

/** The sunk well every text control shares: input, textarea, select trigger, combobox, number field. */
export const WELL_CLASS = cn(
  "w-full min-w-0 rounded elev-sunk px-2.5 type-body text-text-primary placeholder:text-text-muted",
  "not-disabled:not-aria-disabled:hover:ring-1 not-disabled:not-aria-disabled:hover:ring-border-2",
  "aria-invalid:ring-1 aria-invalid:ring-status-danger",
  "disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50",
  HOVER_MOTION,
  FOCUS_RING,
);

export const WELL_HEIGHT = { default: "h-control-height", dense: "h-control-height-dense" } as const;

export interface InputProps extends Omit<ComponentPropsWithRef<"input">, "size" | "className" | "disabled"> {
  size?: "default" | "dense";
  /** Geist Mono, for ids, keys and expressions. */
  mono?: boolean;
  /** A Phosphor icon at the start of the well (search). */
  icon?: Icon;
  /** Layout classes only. */
  className?: string;
}

export function Input({ size = "default", mono = false, icon: IconComponent, className, type = "text", ...props }: InputProps) {
  const field = useFieldControl();
  const aria = fieldAria(field, props);
  const input = (
    <input
      {...props}
      {...aria}
      type={type}
      disabled={field?.disabled}
      data-slot="input"
      className={cn(WELL_CLASS, WELL_HEIGHT[size], mono && "type-mono", IconComponent && "pl-8", IconComponent ? undefined : className)}
    />
  );
  if (!IconComponent) return input;
  return (
    <div data-slot="input-with-icon" className={cn("relative flex min-w-0 items-center", className)}>
      <IconComponent size={16} aria-hidden="true" className="pointer-events-none absolute left-2.5 text-text-muted" />
      {input}
    </div>
  );
}
