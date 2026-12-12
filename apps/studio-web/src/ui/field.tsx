import { WarningCircleIcon } from "@phosphor-icons/react";
import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import type { AriaAttributes, ReactNode } from "react";
import { cn } from "./lib/utils.ts";

// Field (component-specs 3): the label above (never a placeholder used as the label), the control, helper text and
// error text. The error waits for a blur or a submit and never appears on each keystroke; once shown it follows the
// value. The control gets the label, the description and aria-invalid from here, whichever ui/ control it is.

export interface FieldControlProps {
  /** The id the control renders, which the label points at. */
  id: string;
  labelId: string;
  /** The helper, reason and (when shown) error ids. */
  "aria-describedby": string | undefined;
  "aria-invalid": true | undefined;
  disabled: boolean;
  /** Why the control is disabled, for controls that show it themselves. */
  disabledReason: string | undefined;
}

const FieldContext = createContext<FieldControlProps | null>(null);

/** The props a ui/ control takes from its Field, or null outside one. */
export function useFieldControl(): FieldControlProps | null {
  return useContext(FieldContext);
}

export interface FieldErrorProps {
  /**
   * What is wrong with the current value and how to fix it, or nothing when it is fine. Shown after the control loses
   * focus or the form is submitted.
   */
  error?: string | null;
  /** Shows the error at once (for example, after a failed save). */
  showError?: boolean;
}

/**
 * The error timing every control shares: the error waits for focus to leave the control's root (not for one of its own
 * popups, which React events reach through portals) or for a submit of the enclosing form, and a reset hides it again.
 * Spread `rootProps` on the root element; render `<FieldError>` with `errorId` when `errorShown`.
 */
export function useFieldError({ error, showError = false }: FieldErrorProps) {
  const errorId = `${useId()}-error`;
  const root = useRef<HTMLElement | null>(null);
  const [touched, setTouched] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const form = root.current?.closest("form");
    if (!form) return;
    const onSubmit = () => setSubmitted(true);
    const onReset = () => {
      setTouched(false);
      setSubmitted(false);
    };
    form.addEventListener("submit", onSubmit, true);
    form.addEventListener("reset", onReset);
    return () => {
      form.removeEventListener("submit", onSubmit, true);
      form.removeEventListener("reset", onReset);
    };
  }, []);
  useEffect(() => () => void (blurTimer.current && clearTimeout(blurTimer.current)), []);

  const errorShown = Boolean(error) && (touched || submitted || showError);
  const rootProps = {
    ref: (el: HTMLElement | null) => {
      root.current = el;
    },
    onFocus: () => {
      if (blurTimer.current) clearTimeout(blurTimer.current);
    },
    onBlur: () => {
      if (blurTimer.current) clearTimeout(blurTimer.current);
      blurTimer.current = setTimeout(() => setTouched(true), 0);
    },
  };
  return { errorShown, errorId, rootProps };
}

/** The error line under a control: a warning icon and the sentence, in danger text. */
export function FieldError({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p id={id} data-slot="field-error" className="flex items-start gap-1.5 type-caption text-status-danger">
      <WarningCircleIcon size={16} aria-hidden="true" className="mt-px shrink-0" />
      <span>{children}</span>
    </p>
  );
}

const LABELABLE = "input, select, textarea, button, meter, output, progress";

export interface FieldProps extends FieldErrorProps {
  label: ReactNode;
  /** Shown under the control: what goes in it, in a sentence. */
  helper?: ReactNode;
  /** Disables the control and shows why, as the helper text. */
  disabledReason?: string;
  /**
   * The id of an element that already shows `disabledReason` (a choice above this field). The control is described by
   * it, and the field does not show the reason a second time.
   */
  reasonId?: string;
  /** Layout classes only. */
  className?: string;
  /** The control's id; one is made when omitted. */
  id?: string;
  children: ReactNode;
}

export function Field({ label, helper, error, showError = false, disabledReason, reasonId, className, id, children }: FieldProps) {
  const autoId = useId();
  const controlId = id ?? `${autoId}-control`;
  const labelId = `${autoId}-label`;
  const helperId = `${autoId}-helper`;
  const { errorShown, errorId, rootProps } = useFieldError({ error, showError });

  const disabled = Boolean(disabledReason);
  const helperText = disabledReason && !reasonId ? disabledReason : helper;
  const describedBy =
    [disabled && reasonId ? reasonId : undefined, helperText ? helperId : undefined, errorShown ? errorId : undefined].filter(Boolean).join(" ") || undefined;

  return (
    <FieldContext.Provider
      value={{ id: controlId, labelId, "aria-describedby": describedBy, "aria-invalid": errorShown || undefined, disabled, disabledReason }}
    >
      <div
        {...rootProps}
        data-slot="field"
        data-invalid={errorShown || undefined}
        data-disabled={disabled || undefined}
        className={cn("flex min-w-0 flex-col gap-1.5", className)}
      >
        <label
          id={labelId}
          htmlFor={controlId}
          // A control that is not a labelable element (the expression editor) is focused by hand.
          onClick={(event) => {
            const control = event.currentTarget.ownerDocument.getElementById(controlId);
            if (control && !control.matches(LABELABLE)) control.focus();
          }}
          className={cn("w-fit type-label text-text-primary", disabled && "text-text-secondary")}
        >
          {label}
        </label>
        {children}
        {helperText ? (
          <p id={helperId} className="type-caption text-text-secondary">
            {helperText}
          </p>
        ) : null}
        {errorShown ? <FieldError id={errorId}>{error}</FieldError> : null}
      </div>
    </FieldContext.Provider>
  );
}

/** Merges a control's own aria props with its Field's. */
export function fieldAria(field: FieldControlProps | null, own: { id?: string; "aria-describedby"?: string; "aria-invalid"?: AriaAttributes["aria-invalid"] }) {
  const describedBy = [own["aria-describedby"], field?.["aria-describedby"]].filter(Boolean).join(" ") || undefined;
  const invalid = own["aria-invalid"] === true || own["aria-invalid"] === "true" || field?.["aria-invalid"] === true;
  return { id: own.id ?? field?.id, "aria-describedby": describedBy, "aria-invalid": invalid || undefined };
}
