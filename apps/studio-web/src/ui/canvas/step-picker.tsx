import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import type { Icon } from "@phosphor-icons/react";
import { MagnifyingGlassIcon, PlusIcon } from "@phosphor-icons/react";
import { Command } from "cmdk";
import { useEffect, useRef } from "react";
import type { CSSProperties, ReactNode } from "react";
import { WELL_CLASS } from "../input.tsx";
import { FOCUS_RING, HOVER_MOTION, POPUP_MOTION, cn } from "../lib/utils.ts";

// Step picker (component-specs 18; DESIGN.md Components, Step picker; EXPERIENCE.md Workflows; story 9.6). The '+'
// under a step's output opens it: an e3 popover anchored to that '+', with a sunk search on top, then the groups
// (Logic, Data, Your bricks, Apps), one row per step (a tile, the name, one line on what it does), and a key-hint footer.
// It follows the ARIA combobox pattern (cmdk): focus stays in the search, Up and Down move the active row, Enter or a
// click picks it, Esc closes and focus returns to the '+'. A step from a brick that is off is marked (its `off` mark);
// while it is the active row, its reason and what picking it does (story 9.11: the turn-on sheet) show under the list
// (never inside the row, so no control sits inside an option). In place of the list the picker can show a follow-up (Connect an app inline).
// Props only: the canvas passes the rows, already searched, and what picking does.

interface StepPickerRow {
  /** The step type: the row's value and its test id. */
  id: string;
  name: string;
  /** One line: what the step does. */
  line: string;
  icon: Icon;
  /** The step's brick is off: the mark on the row, the reason, and what picking it does (turns the brick on). */
  off?: { mark: string; reason: string; action: ReactNode };
}

export interface StepPickerGroup {
  id: string;
  heading: string;
  rows: StepPickerRow[];
}

export interface StepPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The '+' the picker opens at; focus returns to it on close. */
  anchor: HTMLElement | null;
  /** Where focus goes on close instead of the '+' (the step just added). */
  finalFocus?: HTMLElement | null;
  /** Names the popover ("Add a step after If: yes"). */
  label: string;
  search: string;
  onSearchChange: (search: string) => void;
  searchLabel: string;
  searchPlaceholder: string;
  /** The groups to show, already searched; a group with no rows is not shown. */
  groups: StepPickerGroup[];
  /** What an empty search result says. */
  empty: string;
  /** The active row's value (cmdk), so the canvas knows which off row to explain. */
  active: string;
  onActiveChange: (id: string) => void;
  onPick: (rowId: string) => void;
  /** Why the last pick was not added (an output that can't feed the step), shown under the search. */
  error?: string | null;
  /** The footer's hints: move, add, close. */
  hints: { move: string; add: string; close: string };
  /** Shown in place of the search and list (Connect an app inline). */
  followUp?: ReactNode;
  testId?: string;
}

const ROW_CLASS = cn(
  "flex min-w-0 cursor-default items-center gap-2.5 rounded px-2 py-1.5 select-none",
  "aria-selected:bg-surface-4 data-[off=true]:text-text-secondary",
);

const KBD_CLASS = "rounded-sm elev-sunk px-1 type-micro text-text-secondary";

export function StepPicker({
  open,
  onOpenChange,
  anchor,
  finalFocus = null,
  label,
  search,
  onSearchChange,
  searchLabel,
  searchPlaceholder,
  groups,
  empty,
  active,
  onActiveChange,
  onPick,
  error = null,
  hints,
  followUp,
  testId,
}: StepPickerProps) {
  const input = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  // Closing returns focus to the '+' (or to `finalFocus`, the step just added). Done here rather than by the popover,
  // because the picker also closes from the canvas (a pick), not only from Esc or a click outside.
  const returnTo = useRef<HTMLElement | null>(null);
  returnTo.current = finalFocus ?? anchor ?? returnTo.current;
  const wasOpen = useRef(open);
  useEffect(() => {
    if (wasOpen.current && !open) {
      const target = returnTo.current;
      requestAnimationFrame(() => {
        if (target?.isConnected) target.focus();
      });
    }
    wasOpen.current = open;
  }, [open]);
  const shown = groups.filter((group) => group.rows.length > 0);
  const activeRow = shown.flatMap((group) => group.rows).find((row) => row.id === active);

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={(next) => onOpenChange(next)}>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Positioner anchor={anchor} side="bottom" align="start" sideOffset={6} collisionPadding={12} className="z-50">
          <PopoverPrimitive.Popup
            ref={popup}
            aria-label={label}
            initialFocus={followUp ? popup : input}
            finalFocus={false}
            data-slot="step-picker"
            data-testid={testId}
            className={cn("flex w-inbox-popup-width max-w-full flex-col overflow-hidden rounded-md elev-3 outline-hidden", POPUP_MOTION)}
          >
            {followUp ? (
              <div className="flex min-w-0 flex-col gap-3 p-4">{followUp}</div>
            ) : (
              <Command
                label={searchLabel}
                shouldFilter={false}
                value={active}
                onValueChange={onActiveChange}
                vimBindings={false}
                loop
                className="flex min-h-0 flex-col"
              >
                <div className="relative flex items-center p-2">
                  <MagnifyingGlassIcon size={16} aria-hidden="true" className="pointer-events-none absolute left-4.5 text-text-muted" />
                  <Command.Input
                    ref={input}
                    value={search}
                    onValueChange={onSearchChange}
                    placeholder={searchPlaceholder}
                    data-testid={testId ? `${testId}-search` : undefined}
                    className={cn(WELL_CLASS, "h-control-height pl-8")}
                  />
                </div>
                {error ? (
                  <p role="alert" data-testid={testId ? `${testId}-error` : undefined} className="px-3 pb-2 type-caption text-status-danger">
                    {error}
                  </p>
                ) : null}
                <Command.List label={searchLabel} className="max-h-palette-list-height overflow-y-auto px-1.5 pb-1.5">
                  {shown.length === 0 ? (
                    <p data-testid={testId ? `${testId}-empty` : undefined} className="px-2 py-6 text-center type-body text-text-secondary">
                      {empty}
                    </p>
                  ) : (
                    shown.map((group) => (
                      <Command.Group
                        key={group.id}
                        value={group.id}
                        heading={<span className="block px-2 pt-2 pb-1 type-caption text-text-muted">{group.heading}</span>}
                        data-testid={testId ? `${testId}-group-${group.id}` : undefined}
                        className="flex flex-col"
                      >
                        {group.rows.map((row) => (
                          <Command.Item
                            key={row.id}
                            value={row.id}
                            onSelect={() => onPick(row.id)}
                            data-testid={testId ? `${testId}-item-${row.id}` : undefined}
                            data-off={row.off ? "true" : "false"}
                            className={ROW_CLASS}
                          >
                            <span
                              aria-hidden="true"
                              className="flex size-6 shrink-0 items-center justify-center rounded raised text-text-secondary ring-1 ring-border-2"
                            >
                              <row.icon size={14} />
                            </span>
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="truncate type-body text-text-primary">{row.name}</span>
                              {row.line ? <span className="truncate type-caption text-text-secondary">{row.line}</span> : null}
                            </span>
                            {row.off ? <span className="shrink-0 type-caption whitespace-nowrap text-text-secondary">{row.off.mark}</span> : null}
                          </Command.Item>
                        ))}
                      </Command.Group>
                    ))
                  )}
                </Command.List>
                {activeRow?.off ? (
                  <div data-testid={testId ? `${testId}-off` : undefined} className="flex min-w-0 flex-col gap-1 border-t border-border-1 px-3.5 py-2">
                    <p className="type-caption text-text-secondary">{activeRow.off.reason}</p>
                    <span className="type-caption">{activeRow.off.action}</span>
                  </div>
                ) : null}
              </Command>
            )}
            {followUp ? null : (
              <div aria-hidden="true" className="flex items-center gap-3 border-t border-border-1 px-3.5 py-2 type-caption text-text-muted max-hints:hidden">
                <span className="flex items-center gap-1">
                  <kbd className={KBD_CLASS}>Up</kbd>
                  <kbd className={KBD_CLASS}>Down</kbd>
                  {hints.move}
                </span>
                <span className="flex items-center gap-1">
                  <kbd className={KBD_CLASS}>Enter</kbd>
                  {hints.add}
                </span>
                <span className="flex items-center gap-1">
                  <kbd className={KBD_CLASS}>Esc</kbd>
                  {hints.close}
                </span>
              </div>
            )}
          </PopoverPrimitive.Popup>
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

export interface AddStepButtonProps {
  /** Names it for assistive technology ("Add a step after If: yes"). */
  label: string;
  /** Shown without hover or focus (the last step's outputs). */
  always?: boolean;
  /** The picker is open at this '+' (it stays lit). */
  open?: boolean;
  onOpen: (button: HTMLButtonElement) => void;
  testId?: string;
  /** Where it sits under its output (left), from the card. */
  style?: CSSProperties;
  /** Layout classes only. */
  className?: string;
}

/**
 * The '+' under an output (DESIGN.md: platinum on hover). It shows when its step is hovered or focused, and always on
 * the last step; it can always be reached with Tab. It never starts a drag on the canvas.
 */
export function AddStepButton({ label, always = false, open = false, onOpen, testId, style, className }: AddStepButtonProps) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-haspopup="dialog"
      aria-expanded={open}
      title={label}
      data-testid={testId}
      data-always={always ? "true" : "false"}
      style={style}
      onClick={(e) => {
        e.stopPropagation();
        onOpen(e.currentTarget);
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      className={cn(
        "nodrag nopan flex size-6 items-center justify-center rounded text-text-secondary elev-sunk",
        "hover:platinum hover:text-on-platinum aria-expanded:platinum aria-expanded:text-on-platinum",
        always || open ? "opacity-100" : "opacity-0 group-hover/step:opacity-100 group-focus-within/step:opacity-100 focus-visible:opacity-100",
        HOVER_MOTION,
        FOCUS_RING,
        className,
      )}
    >
      <PlusIcon size={14} aria-hidden="true" />
    </button>
  );
}
