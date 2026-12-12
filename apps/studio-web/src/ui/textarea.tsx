import type { ComponentPropsWithRef } from "react";
import { fieldAria, useFieldControl } from "./field.tsx";
import { WELL_CLASS } from "./input.tsx";
import { cn } from "./lib/utils.ts";

// Textarea (component-specs 3): the input's sunk well for text that runs over several lines. Height comes from `rows`.
// Like Input, it is disabled only by its Field's `disabledReason`.

export interface TextareaProps extends Omit<ComponentPropsWithRef<"textarea">, "className" | "disabled"> {
  mono?: boolean;
  /** Layout classes only. */
  className?: string;
}

export function Textarea({ mono = false, className, rows = 3, ...props }: TextareaProps) {
  const field = useFieldControl();
  const aria = fieldAria(field, props);
  return (
    <textarea
      {...props}
      {...aria}
      rows={rows}
      disabled={field?.disabled}
      data-slot="textarea"
      className={cn(WELL_CLASS, "resize-y py-1.5", mono && "type-mono", className)}
    />
  );
}
