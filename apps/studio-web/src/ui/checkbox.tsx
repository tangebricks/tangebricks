import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox";
import { CheckIcon, MinusIcon } from "@phosphor-icons/react";
import { useId } from "react";
import type { ReactNode } from "react";
import { FieldError, useFieldError } from "./field.tsx";
import type { FieldErrorProps } from "./field.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";

// Checkbox (component-specs 4): selection within a form or a list; a setting that applies at once is a Switch. Off is
// a sunk well, checked and mixed are platinum (DESIGN.md). Space toggles it. Disabled shows its reason as text below
// the label, read as the checkbox's description. An error (a required consent left unticked) waits for blur or submit,
// as in Field, then shows under the label and marks the checkbox invalid.

export interface ChoiceTextProps extends FieldErrorProps {
  label: ReactNode;
  /** A line under the label. */
  description?: ReactNode;
  /** Disables the control and says why, as text under the label. */
  disabledReason?: string;
}

/** The label and the description or reason beside a checkbox, switch or radio. */
export function ChoiceText({
  id,
  label,
  description,
  disabledReason,
  descriptionId,
  error,
  errorId,
}: Omit<ChoiceTextProps, "showError"> & { id: string; descriptionId: string; errorId?: string }) {
  const text = disabledReason ?? description;
  return (
    <span className="flex min-w-0 flex-col">
      <label htmlFor={id} className={cn("type-body", disabledReason ? "text-text-secondary" : "text-text-primary")}>
        {label}
      </label>
      {text ? (
        <span id={descriptionId} className="type-caption text-text-secondary">
          {text}
        </span>
      ) : null}
      {error && errorId ? <FieldError id={errorId}>{error}</FieldError> : null}
    </span>
  );
}

/** The error timing of a checkbox or switch: root props for its wrapper, and its describedby, invalid and error id. */
export function useChoiceError(props: FieldErrorProps, ownDescriptionId: string | undefined) {
  const { errorShown, errorId, rootProps } = useFieldError(props);
  const describedBy = [ownDescriptionId, errorShown ? errorId : undefined].filter(Boolean).join(" ") || undefined;
  return { rootProps, describedBy, invalid: errorShown || undefined, shownErrorId: errorShown ? errorId : undefined };
}

export interface CheckboxProps extends ChoiceTextProps {
  checked?: boolean;
  defaultChecked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  /** Some, not all, of a group are chosen. */
  indeterminate?: boolean;
  name?: string;
  value?: string;
  id?: string;
  /**
   * The id of visible text elsewhere that already gives `disabledReason` (a list that says it once for all its rows).
   * The checkbox is then described by that text and shows no reason line of its own.
   */
  disabledReasonId?: string;
  /** Layout classes only. */
  className?: string;
  /** A test id on the control itself (the element with the checkbox role). */
  testId?: string;
}

export function Checkbox({
  label,
  description,
  disabledReason,
  checked,
  defaultChecked,
  onCheckedChange,
  indeterminate,
  name,
  value,
  id,
  disabledReasonId,
  className,
  testId,
  error,
  showError,
}: CheckboxProps) {
  const autoId = useId();
  const controlId = id ?? autoId;
  const descriptionId = `${controlId}-description`;
  const reasonElsewhere = Boolean(disabledReason && disabledReasonId);
  const ownReason = reasonElsewhere ? undefined : disabledReason;
  const hasText = Boolean(ownReason ?? description);
  const describedIds = [reasonElsewhere ? disabledReasonId : undefined, hasText ? descriptionId : undefined].filter(Boolean).join(" ") || undefined;
  const { rootProps, describedBy, invalid, shownErrorId } = useChoiceError({ error, showError }, describedIds);
  return (
    <span {...rootProps} data-slot="checkbox" className={cn("flex items-start gap-2", className)}>
      <CheckboxPrimitive.Root
        id={controlId}
        nativeButton
        render={<button type="button" />}
        checked={checked}
        defaultChecked={defaultChecked}
        onCheckedChange={onCheckedChange ? (next) => onCheckedChange(next) : undefined}
        indeterminate={indeterminate}
        disabled={Boolean(disabledReason)}
        name={name}
        value={value}
        aria-describedby={describedBy}
        aria-invalid={invalid}
        {...(testId ? { "data-testid": testId } : {})}
        className={cn(
          "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded elev-sunk text-on-platinum",
          "not-data-disabled:hover:ring-1 not-data-disabled:hover:ring-border-3",
          "data-checked:platinum data-indeterminate:platinum data-disabled:cursor-not-allowed data-disabled:opacity-50",
          "aria-invalid:ring-1 aria-invalid:ring-status-danger",
          HOVER_MOTION,
          FOCUS_RING,
        )}
      >
        <CheckboxPrimitive.Indicator className="flex data-unchecked:hidden">
          {indeterminate ? <MinusIcon size={12} weight="bold" aria-hidden="true" /> : <CheckIcon size={12} weight="bold" aria-hidden="true" />}
        </CheckboxPrimitive.Indicator>
      </CheckboxPrimitive.Root>
      <ChoiceText
        id={controlId}
        descriptionId={descriptionId}
        label={label}
        description={description}
        disabledReason={ownReason}
        error={shownErrorId ? error : undefined}
        errorId={shownErrorId}
      />
    </span>
  );
}
