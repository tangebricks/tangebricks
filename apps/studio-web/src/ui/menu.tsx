import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { CheckIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { Fragment, useId, useRef } from "react";
import type { MouseEvent as ReactMouseEvent, ReactElement } from "react";
import { POPUP_MOTION, cn } from "./lib/utils.ts";
import { StatusDot } from "./tag.tsx";
import type { Status } from "./tag.tsx";

// Menu (component-specs 10 row actions, 7 account menu): a list of actions behind a trigger, in an e3 popup. Keyboard:
// Enter, Space or Down opens it on the first item, Up on the last; arrows move, typing jumps to a match, Enter runs
// the item, Esc or Tab closes it and focus returns to the trigger. A disabled item stays in the list and says why.
// Story 7.7 adds a second line under an item (a state or a detail, with an optional status dot beside its words) and
// radio groups: one checked choice among several (the current project, org or environment). Story 7.14 adds a header:
// who or what the menu is about (the account menu's name, email and role), plain text at the top that is not an item,
// so the arrows skip it; the menu names it as its description, so a screen reader hears it when the menu opens.
// Story 9.9 adds on/off items (`checked`): a menuitemcheckbox with a check when on.

/** `data-*` attributes put on an item, for tests and for data a page reads back. */
type DataAttributes = Record<`data-${string}`, string>;

export interface MenuAction {
  label: string;
  icon?: Icon;
  /** A shortcut shown on the right ("Ctrl+D"). */
  kbd?: string;
  onSelect?: () => void;
  /** The final step of a destructive action: danger text. */
  danger?: boolean;
  /** Disables the item and says why, under its label. */
  disabledReason?: string;
  /** A second line under the label, in muted text: the item's state or a detail ("3 changes not live yet"). */
  description?: string;
  /** A status dot beside the description; the description's words carry the meaning, never the colour alone. */
  status?: Status;
  /** The item's `data-testid`. */
  testId?: string;
  data?: DataAttributes;
  /**
   * Story 9.9: an on/off setting ("Use pinned data"): the item is a menuitemcheckbox with aria-checked and a check when
   * on; choosing it calls `onSelect` (which flips the setting) and closes the menu.
   */
  checked?: boolean;
}

interface MenuRadioOption {
  value: string;
  label: string;
  /** The option's state, under its label ("Live at r12"). */
  description?: string;
  /** A status dot beside the description. */
  status?: Status;
  disabledReason?: string;
  testId?: string;
}

/** One checked choice among several: the checked option shows a check, and choosing another closes the menu. */
interface MenuRadioGroup {
  /** The group's label, shown above its options. */
  radioGroup: string;
  value: string;
  onValueChange: (value: string) => void;
  options: MenuRadioOption[];
}

/** Plain text at the top of the menu, not an item: a title line and the lines under it. Use it once, first. */
interface MenuHeader {
  header: string;
  lines?: string[];
  testId?: string;
}

type MenuEntry = MenuAction | { separator: true; key: string } | { group: string; items: MenuAction[] } | MenuRadioGroup | MenuHeader;

export interface MenuProps {
  /** The element that opens the menu: a ui/ Button (an icon-only one needs its aria-label). */
  trigger: ReactElement<Record<string, unknown>>;
  items: MenuEntry[];
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
}

const ITEM_CLASS = cn(
  "flex min-h-control-height cursor-default items-center gap-2 rounded-xs px-2 py-1.5 type-body text-text-secondary outline-hidden select-none",
  "data-highlighted:bg-surface-4 data-highlighted:text-text-primary",
  "data-disabled:cursor-not-allowed data-danger:text-status-danger data-danger:data-highlighted:text-status-danger",
);

const GROUP_LABEL_CLASS = "px-2 pt-1.5 pb-1 type-caption text-text-muted";

/**
 * Hovering highlights an item only when the pointer really moves. Chrome sends a mousemove with no movement to a pointer
 * resting where a menu opens or animates in; Base UI treats that as a hover (it skips it only on WebKit), so the item
 * under a parked pointer took the highlight, and focus, from the item the keyboard had reached (End then Enter ran the
 * wrong item). Skipping Base UI's handler for such a move keeps the keyboard's place; any real movement still hovers.
 */
function ignoreStationaryPointer(event: ReactMouseEvent & { preventBaseUIHandler?: () => void }) {
  if (event.movementX === 0 && event.movementY === 0) event.preventBaseUIHandler?.();
}

/** The label, the optional description (with its status dot) and the optional disabled reason of an item. */
function ItemText({
  label,
  description,
  status,
  disabledReason,
  reasonId,
}: {
  label: string;
  description?: string;
  status?: Status;
  disabledReason?: string;
  reasonId: string;
}) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className={cn("truncate", disabledReason && "opacity-50")}>{label}</span>
      {description ? (
        <span className={cn("flex min-w-0 items-center gap-1.5 type-caption text-text-secondary", disabledReason && "opacity-50")}>
          {status ? <StatusDot status={status} /> : null}
          <span className="truncate">{description}</span>
        </span>
      ) : null}
      {disabledReason ? (
        // The reason is the item's description, not part of its name: hidden from the name, still read by describedby.
        <span id={reasonId} aria-hidden="true" className="type-caption text-text-secondary">
          {disabledReason}
        </span>
      ) : null}
    </span>
  );
}

function Item({ item }: { item: MenuAction }) {
  const { label, icon: IconComponent, kbd, onSelect, danger, disabledReason, description, status, testId, data, checked } = item;
  const reasonId = useId();
  if (checked !== undefined) {
    return (
      <MenuPrimitive.CheckboxItem
        {...data}
        data-testid={testId}
        checked={checked}
        onCheckedChange={() => onSelect?.()}
        onMouseMove={ignoreStationaryPointer}
        closeOnClick
        disabled={Boolean(disabledReason)}
        aria-describedby={disabledReason ? reasonId : undefined}
        className={ITEM_CLASS}
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          <MenuPrimitive.CheckboxItemIndicator>
            <CheckIcon size={16} aria-hidden="true" className="text-text-primary" />
          </MenuPrimitive.CheckboxItemIndicator>
        </span>
        <ItemText label={label} description={description} status={status} disabledReason={disabledReason} reasonId={reasonId} />
      </MenuPrimitive.CheckboxItem>
    );
  }
  return (
    <MenuPrimitive.Item
      {...data}
      data-testid={testId}
      disabled={Boolean(disabledReason)}
      onClick={onSelect}
      onMouseMove={ignoreStationaryPointer}
      data-danger={danger || undefined}
      aria-describedby={disabledReason ? reasonId : undefined}
      className={ITEM_CLASS}
    >
      {IconComponent ? <IconComponent size={16} aria-hidden="true" className={cn("shrink-0", disabledReason && "opacity-50")} /> : null}
      <ItemText label={label} description={description} status={status} disabledReason={disabledReason} reasonId={reasonId} />
      {kbd ? <kbd className="shrink-0 rounded-sm elev-sunk px-1 type-micro text-text-muted max-hints:hidden">{kbd}</kbd> : null}
    </MenuPrimitive.Item>
  );
}

function RadioOption({ option }: { option: MenuRadioOption }) {
  const { value, label, description, status, disabledReason, testId } = option;
  const reasonId = useId();
  return (
    <MenuPrimitive.RadioItem
      value={value}
      closeOnClick
      onMouseMove={ignoreStationaryPointer}
      data-testid={testId}
      disabled={Boolean(disabledReason)}
      aria-describedby={disabledReason ? reasonId : undefined}
      className={ITEM_CLASS}
    >
      <span className="flex size-4 shrink-0 items-center justify-center">
        <MenuPrimitive.RadioItemIndicator>
          <CheckIcon size={16} aria-hidden="true" className="text-text-primary" />
        </MenuPrimitive.RadioItemIndicator>
      </span>
      <ItemText label={label} description={description} status={status} disabledReason={disabledReason} reasonId={reasonId} />
    </MenuPrimitive.RadioItem>
  );
}

export function Menu({ trigger, items, side = "bottom", align = "start" }: MenuProps) {
  const headerId = useId();
  const hasHeader = items.some((entry) => "header" in entry);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  // Closing returns focus to the trigger (Base UI's default), unless the chosen item has already put focus somewhere else
  // (More's Rename focuses the name field, a confirm its Cancel): a function makes Base UI's return explicit, so this
  // keeps its default's respect for focus that moved on. With the trigger gone, nothing is returned: Base UI would fall
  // back to whatever was focused before some earlier popup opened (the header's Test after a test run), so when the
  // switcher's Rename replaces the switcher with the name field, the field would blur and close (story 9.13). An item
  // that removes its own row gains nothing from that fallback either: Base UI picks the row's trigger while it is
  // still attached and focuses it once it is gone, so focus ends on the body.
  const finalFocus = () => {
    const trigger = triggerRef.current;
    if (!trigger?.isConnected) return false;
    const doc = trigger.ownerDocument;
    const active = doc.activeElement;
    const movedOn = active !== null && active !== doc.body && active !== trigger && !active.closest("[data-slot=menu]");
    return !movedOn;
  };
  return (
    <MenuPrimitive.Root>
      <MenuPrimitive.Trigger ref={triggerRef} render={trigger} />
      <MenuPrimitive.Portal>
        <MenuPrimitive.Positioner side={side} align={align} sideOffset={4} className="z-50">
          <MenuPrimitive.Popup
            data-slot="menu"
            finalFocus={finalFocus}
            aria-describedby={hasHeader ? headerId : undefined}
            className={cn("max-w-inspector-min min-w-48 rounded-md p-1 elev-3 outline-hidden", POPUP_MOTION)}
          >
            {items.map((entry, index) => {
              if ("header" in entry) {
                return (
                  <div key="header" id={headerId} data-slot="menu-header" data-testid={entry.testId} className="flex min-w-0 flex-col px-2 pt-1.5 pb-2">
                    <span className="truncate type-label text-text-primary">{entry.header}</span>
                    {(entry.lines ?? []).map((line) => (
                      <span key={line} className="truncate type-caption text-text-secondary">
                        {line}
                      </span>
                    ))}
                  </div>
                );
              }
              if ("separator" in entry) return <MenuPrimitive.Separator key={entry.key} className="mx-1 my-1 h-px bg-border-2" />;
              if ("radioGroup" in entry) {
                return (
                  <MenuPrimitive.RadioGroup key={entry.radioGroup} value={entry.value} onValueChange={(value: string) => entry.onValueChange(value)}>
                    <MenuPrimitive.GroupLabel className={GROUP_LABEL_CLASS}>{entry.radioGroup}</MenuPrimitive.GroupLabel>
                    {entry.options.map((option) => (
                      <RadioOption key={option.value} option={option} />
                    ))}
                  </MenuPrimitive.RadioGroup>
                );
              }
              if ("group" in entry) {
                return (
                  <MenuPrimitive.Group key={entry.group}>
                    <MenuPrimitive.GroupLabel className={GROUP_LABEL_CLASS}>{entry.group}</MenuPrimitive.GroupLabel>
                    {entry.items.map((item) => (
                      <Item key={item.label} item={item} />
                    ))}
                  </MenuPrimitive.Group>
                );
              }
              return (
                <Fragment key={`${entry.label}-${index}`}>
                  <Item item={entry} />
                </Fragment>
              );
            })}
          </MenuPrimitive.Popup>
        </MenuPrimitive.Positioner>
      </MenuPrimitive.Portal>
    </MenuPrimitive.Root>
  );
}
