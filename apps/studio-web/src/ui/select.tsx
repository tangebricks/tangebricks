import { Select as SelectPrimitive } from "@base-ui/react/select";
import { CaretUpDownIcon, CheckIcon, SpinnerGapIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { fieldAria, useFieldControl } from "./field.tsx";
import { WELL_CLASS, WELL_HEIGHT } from "./input.tsx";
import { useTruncated } from "./lib/hooks.ts";
import { POPUP_MOTION, cn } from "./lib/utils.ts";
import { Tooltip } from "./tooltip.tsx";

// Select (component-specs 3): a sunk 32px trigger that opens a list of options (e3 popup). Keyboard: Enter, Space or
// the arrow keys open it, arrows move, typing jumps to a match, Enter picks, Esc closes and focus returns to the
// trigger. The chosen label stays on one line; when it is cut off, the full text is in a tooltip. It is disabled only
// by its Field's `disabledReason`. While its options load it is busy: a spinner replaces the caret, the label and value
// stay, and it does not open.

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps {
  options: SelectOption[];
  value?: string | null;
  defaultValue?: string | null;
  onValueChange?: (value: string | null) => void;
  /** Shown while nothing is chosen. Never the label: the label belongs to the Field. */
  placeholder?: string;
  size?: "default" | "dense";
  /** The options are still loading: busy, a spinner, and the list does not open. */
  loading?: boolean;
  required?: boolean;
  name?: string;
  id?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
  /** Layout classes only. */
  className?: string;
}

/** The list every popup with options shares (select, combobox, secret field). */
export const OPTION_CLASS = cn(
  "flex h-control-height cursor-default items-center gap-2 rounded-xs px-2 type-body text-text-secondary outline-hidden select-none",
  "data-highlighted:bg-surface-4 data-highlighted:text-text-primary data-selected:text-text-primary",
  "data-disabled:cursor-not-allowed data-disabled:opacity-50",
);

/** The loading spinner of a control that waits for its options; still under reduced motion. */
export function Spinner() {
  return <SpinnerGapIcon size={16} aria-hidden="true" data-slot="spinner" className="shrink-0 animate-spin motion-reduce:animate-none" />;
}

export const LIST_POPUP_CLASS = cn("max-h-inspector-min overflow-y-auto rounded-md p-1 elev-3 outline-hidden", POPUP_MOTION);

export function Select({
  options,
  value,
  defaultValue,
  onValueChange,
  placeholder,
  size = "default",
  loading = false,
  required,
  name,
  className,
  ...own
}: SelectProps) {
  const field = useFieldControl();
  const aria = fieldAria(field, own);
  const [valueElement, setValueElement] = useState<HTMLSpanElement | null>(null);
  const [current, setCurrent] = useState<string | null>(value ?? defaultValue ?? null);
  const shown = value !== undefined ? value : current;
  const label = options.find((o) => o.value === shown)?.label;
  const truncated = useTruncated(valueElement, label);
  const [open, setOpen] = useState(false);

  return (
    <SelectPrimitive.Root
      items={options}
      value={value}
      defaultValue={defaultValue}
      onValueChange={(next) => {
        setCurrent(next as string | null);
        onValueChange?.(next as string | null);
      }}
      open={open && !loading}
      onOpenChange={(next) => setOpen(next && !loading)}
      disabled={field?.disabled}
      required={required}
      name={name}
    >
      <Tooltip content={label} disabled={!truncated}>
        <SelectPrimitive.Trigger
          {...aria}
          aria-label={own["aria-label"]}
          aria-labelledby={own["aria-labelledby"] ?? field?.labelId}
          aria-busy={loading || undefined}
          data-loading={loading || undefined}
          data-slot="select-trigger"
          className={cn(
            WELL_CLASS,
            WELL_HEIGHT[size],
            "flex items-center justify-between gap-2 text-left data-loading:cursor-progress data-popup-open:ring-1 data-popup-open:ring-border-3",
            className,
          )}
        >
          <SelectPrimitive.Value ref={setValueElement} placeholder={placeholder} className="min-w-0 truncate data-placeholder:text-text-muted" />
          <SelectPrimitive.Icon className="flex shrink-0 text-text-muted">
            {loading ? <Spinner /> : <CaretUpDownIcon size={16} aria-hidden="true" />}
          </SelectPrimitive.Icon>
        </SelectPrimitive.Trigger>
      </Tooltip>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Positioner sideOffset={4} alignItemWithTrigger={false} className="z-50">
          <SelectPrimitive.Popup data-slot="select-popup" className={LIST_POPUP_CLASS} style={{ minWidth: "var(--anchor-width)" }}>
            <SelectPrimitive.List>
              {options.map((option) => (
                <SelectPrimitive.Item key={option.value} value={option.value} disabled={option.disabled} className={OPTION_CLASS}>
                  <SelectPrimitive.ItemText className="min-w-0 flex-1 truncate">{option.label}</SelectPrimitive.ItemText>
                  <SelectPrimitive.ItemIndicator className="flex shrink-0 text-text-primary">
                    <CheckIcon size={16} aria-hidden="true" />
                  </SelectPrimitive.ItemIndicator>
                </SelectPrimitive.Item>
              ))}
            </SelectPrimitive.List>
          </SelectPrimitive.Popup>
        </SelectPrimitive.Positioner>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}
