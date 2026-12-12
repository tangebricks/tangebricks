import { NumberField } from "@base-ui/react/number-field";
import { Slider as SliderPrimitive } from "@base-ui/react/slider";
import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { FieldError, useFieldError } from "./field.tsx";
import type { FieldErrorProps } from "./field.tsx";
import { WELL_CLASS } from "./input.tsx";
import { FOCUS_RING, cn } from "./lib/utils.ts";

// Slider (component-specs 4): always paired with a number field, and shows its min, max and default. Dragging, the
// arrow keys (Shift for a large step, Home and End for the ends) and a typed number all move the same value, which is
// clamped to min and max. The track is sunk, the fill and the thumb are platinum (DESIGN.md). An error waits for blur
// or submit, as in Field, and marks both parts invalid.

export interface SliderProps extends FieldErrorProps {
  label: ReactNode;
  min: number;
  max: number;
  /** The value a new setting starts at; shown under the slider and used when `value` is not given. */
  defaultValue: number;
  value?: number;
  onValueChange?: (value: number) => void;
  step?: number;
  /** Disables both parts and says why. */
  disabledReason?: string;
  /** Layout classes only. */
  className?: string;
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export function Slider({ label, min, max, defaultValue, value, onValueChange, step = 1, disabledReason, className, error, showError }: SliderProps) {
  const id = useId();
  const labelId = `${id}-label`;
  const numberId = `${id}-number`;
  const rangeId = `${id}-range`;
  const reasonId = `${id}-reason`;
  const [own, setOwn] = useState(clamp(defaultValue, min, max));
  const current = clamp(value ?? own, min, max);
  const disabled = Boolean(disabledReason);
  const { errorShown, errorId, rootProps } = useFieldError({ error, showError });
  const describedBy = [rangeId, disabled ? reasonId : undefined, errorShown ? errorId : undefined].filter(Boolean).join(" ");
  const invalid = errorShown || undefined;
  // Base UI's thumb passes no aria-invalid to its range input, so it is set on the input directly.
  const rangeInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (errorShown) rangeInput.current?.setAttribute("aria-invalid", "true");
    else rangeInput.current?.removeAttribute("aria-invalid");
  }, [errorShown]);

  const set = (next: number) => {
    const clamped = clamp(next, min, max);
    if (clamped === current) return;
    setOwn(clamped);
    onValueChange?.(clamped);
  };

  return (
    <div {...rootProps} data-slot="slider" className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <label id={labelId} htmlFor={numberId} className={cn("w-fit type-label", disabled ? "text-text-secondary" : "text-text-primary")}>
        {label}
      </label>
      <div className="flex items-center gap-3">
        <SliderPrimitive.Root
          value={current}
          onValueChange={(next) => set(Array.isArray(next) ? next[0]! : next)}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          className="min-w-0 flex-1 data-disabled:opacity-50"
        >
          <SliderPrimitive.Control className="flex h-5 touch-none items-center select-none">
            <SliderPrimitive.Track className="relative h-1 w-full rounded-xs elev-sunk">
              <SliderPrimitive.Indicator className="rounded-xs platinum" />
              <SliderPrimitive.Thumb
                aria-labelledby={labelId}
                aria-describedby={describedBy}
                inputRef={rangeInput}
                className={cn(
                  "size-4 rounded-full platinum ring-1 ring-border-4 has-focus-visible:focus-ring",
                  "not-data-disabled:hover:brightness-110 data-disabled:cursor-not-allowed",
                  FOCUS_RING,
                )}
              />
            </SliderPrimitive.Track>
          </SliderPrimitive.Control>
        </SliderPrimitive.Root>
        <NumberField.Root value={current} onValueChange={(next) => next !== null && set(next)} min={min} max={max} step={step} disabled={disabled}>
          <NumberField.Input
            id={numberId}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            className={cn(WELL_CLASS, "h-control-height w-16 text-right type-mono")}
          />
        </NumberField.Root>
      </div>
      <p id={rangeId} className="flex justify-between gap-3 type-caption text-text-muted">
        <span>Min {min}</span>
        <span>Default {defaultValue}</span>
        <span>Max {max}</span>
      </p>
      {disabled ? (
        <p id={reasonId} className="type-caption text-text-secondary">
          {disabledReason}
        </p>
      ) : null}
      {errorShown ? <FieldError id={errorId}>{error}</FieldError> : null}
    </div>
  );
}
