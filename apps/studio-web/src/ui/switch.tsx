import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { useId } from "react";
import { ChoiceText, useChoiceError } from "./checkbox.tsx";
import type { ChoiceTextProps } from "./checkbox.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";

// Switch (component-specs 4): a setting that applies at once; selection inside a form is a Checkbox. Off is a sunk
// track, on is platinum (DESIGN.md). Space or Enter flips it. The thumb slides over the fast duration, and only fades
// its colour under reduced motion. An error waits for blur or submit, as in Field.

export interface SwitchProps extends ChoiceTextProps {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  name?: string;
  id?: string;
  /** Layout classes only. */
  className?: string;
}

export function Switch({ label, description, disabledReason, checked, defaultChecked, onCheckedChange, name, id, className, error, showError }: SwitchProps) {
  const autoId = useId();
  const controlId = id ?? autoId;
  const descriptionId = `${controlId}-description`;
  const hasText = Boolean(disabledReason ?? description);
  const { rootProps, describedBy, invalid, shownErrorId } = useChoiceError({ error, showError }, hasText ? descriptionId : undefined);
  return (
    <span {...rootProps} data-slot="switch" className={cn("flex items-start gap-2", className)}>
      <SwitchPrimitive.Root
        id={controlId}
        nativeButton
        render={<button type="button" />}
        checked={checked}
        defaultChecked={defaultChecked}
        onCheckedChange={onCheckedChange ? (next) => onCheckedChange(next) : undefined}
        disabled={Boolean(disabledReason)}
        name={name}
        aria-describedby={describedBy}
        aria-invalid={invalid}
        className={cn(
          "flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 elev-sunk",
          "not-data-disabled:hover:ring-1 not-data-disabled:hover:ring-border-3",
          "data-checked:platinum data-disabled:cursor-not-allowed data-disabled:opacity-50",
          "aria-invalid:ring-1 aria-invalid:ring-status-danger",
          HOVER_MOTION,
          FOCUS_RING,
        )}
      >
        <SwitchPrimitive.Thumb
          className={cn(
            "block size-4 rounded-full bg-text-secondary data-checked:translate-x-4 data-checked:bg-on-platinum",
            "transition duration-fast ease-out motion-reduce:transition-colors",
          )}
        />
      </SwitchPrimitive.Root>
      <ChoiceText
        id={controlId}
        descriptionId={descriptionId}
        label={label}
        description={description}
        disabledReason={disabledReason}
        error={shownErrorId ? error : undefined}
        errorId={shownErrorId}
      />
    </span>
  );
}
