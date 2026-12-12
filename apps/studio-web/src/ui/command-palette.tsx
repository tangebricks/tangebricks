import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { Command, defaultFilter } from "cmdk";
import { useEffect, useRef, useState } from "react";
import type { ComponentPropsWithRef } from "react";
import { WELL_CLASS } from "./input.tsx";
import { isModalLayerOpen, registerOpenLayer } from "./lib/layers.ts";
import { DIALOG_MOTION, FOCUS_RING, HOVER_MOTION, SCRIM_MOTION, cn } from "./lib/utils.ts";

// Command palette (component-specs 19; cmdk): Ctrl+K (Cmd+K on a Mac) opens it from anywhere. Empty, it shows recent
// items; typing shows the matching results grouped (pages, bricks, tables, workflows, steps, changes, actions), with
// each shortcut on the right. It follows the ARIA combobox pattern: focus stays in the search field, Up and Down move
// the active option (aria-activedescendant), Enter runs it and closes the palette, Esc closes it, and focus returns to
// where it was. The page passes the items (props and callbacks only).

export interface PaletteItem {
  id: string;
  label: string;
  icon?: Icon;
  /** Muted text after the label ("Data table", "rev_0042"). */
  hint?: string;
  /** A shortcut shown on the right ("G then O"). */
  shortcut?: string;
  /** Other words that find it. */
  keywords?: string[];
  onSelect: () => void;
}

export interface PaletteGroup {
  /** The group's name ("Pages", "Bricks"). */
  heading: string;
  items: PaletteItem[];
}

export interface CommandPaletteProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Shown while the search is empty, most recent first. */
  recent: PaletteItem[];
  /** Searched as the user types. */
  groups: PaletteGroup[];
  /** Ctrl+K and Cmd+K open and close it; on by default. */
  hotkey?: boolean;
  placeholder?: string;
}

/**
 * Only an item's label and the caller's keywords are searched: its cmdk value (group and id, for uniqueness) is not,
 * so "pages" finds nothing just because Overview sits in the Pages group.
 */
function matchLabel(_value: string, search: string, keywords?: string[]): number {
  return defaultFilter((keywords ?? []).join(" "), search, []);
}

const ITEM_CLASS = cn(
  "flex h-control-height cursor-default items-center gap-2 rounded-xs px-2 type-body text-text-secondary select-none",
  "aria-selected:bg-surface-4 aria-selected:text-text-primary",
);

function Item({ item, group, onRun }: { item: PaletteItem; group: string; onRun: (item: PaletteItem) => void }) {
  const IconComponent = item.icon;
  return (
    <Command.Item value={`${group}:${item.id}`} keywords={[item.label, ...(item.keywords ?? [])]} onSelect={() => onRun(item)} className={ITEM_CLASS}>
      {IconComponent ? <IconComponent size={16} aria-hidden="true" className="shrink-0" /> : null}
      <span className="min-w-0 truncate">{item.label}</span>
      {item.hint ? <span className="min-w-0 shrink truncate type-caption text-text-muted">{item.hint}</span> : null}
      {item.shortcut ? <kbd className="ml-auto shrink-0 rounded-sm elev-sunk px-1 type-micro text-text-muted max-hints:hidden">{item.shortcut}</kbd> : null}
    </Command.Item>
  );
}

const GROUP_CLASS = "flex flex-col gap-0.5 pt-2";

function Heading({ children }: { children: string }) {
  return <span className="block px-2 pb-1 type-caption text-text-muted">{children}</span>;
}

export function CommandPalette({
  open,
  onOpenChange,
  recent,
  groups,
  hotkey = true,
  placeholder = "Search pages, bricks, tables and actions",
}: CommandPaletteProps) {
  const [ownOpen, setOwnOpen] = useState(false);
  const isOpen = open ?? ownOpen;
  const [search, setSearch] = useState("");
  const input = useRef<HTMLInputElement>(null);

  const change = (next: boolean) => {
    setOwnOpen(next);
    onOpenChange?.(next);
    if (!next) setSearch("");
  };
  const changeRef = useRef(change);
  changeRef.current = change;
  const openRef = useRef(isOpen);
  openRef.current = isOpen;

  useEffect(() => {
    if (!hotkey) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "k" || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      // Ctrl+K does not open the palette over a sheet or a dialog; Esc closes those first.
      if (!openRef.current && isModalLayerOpen("palette")) return;
      event.preventDefault();
      changeRef.current(!openRef.current);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hotkey]);

  useEffect(() => (isOpen ? registerOpenLayer("palette") : undefined), [isOpen]);

  const run = (item: PaletteItem) => {
    change(false);
    item.onSelect();
  };

  const searching = search.trim() !== "";

  return (
    <DialogPrimitive.Root open={isOpen} onOpenChange={(next) => change(next)}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop data-slot="scrim" className={cn("fixed inset-0 z-50 scrim", SCRIM_MOTION)} />
        <DialogPrimitive.Viewport className="fixed inset-0 z-50 flex items-start justify-center px-6 pt-10">
          <DialogPrimitive.Popup
            data-slot="command-palette"
            initialFocus={input}
            className={cn("flex w-palette-width max-w-full flex-col rounded-md elev-4 outline-hidden", DIALOG_MOTION)}
          >
            <DialogPrimitive.Title className="sr-only">Command palette</DialogPrimitive.Title>
            <Command label="Search Studio" shouldFilter={searching} filter={matchLabel} vimBindings={false} loop className="flex min-h-0 flex-col">
              <div className="relative flex items-center p-2">
                <MagnifyingGlassIcon size={16} aria-hidden="true" className="pointer-events-none absolute left-4.5 text-text-muted" />
                <Command.Input
                  ref={input}
                  value={search}
                  onValueChange={setSearch}
                  placeholder={placeholder}
                  className={cn(WELL_CLASS, "h-control-height pl-8")}
                />
              </div>
              <Command.List label={searching ? "Results" : "Recent"} className="max-h-palette-list-height overflow-y-auto border-t border-border-1 px-2 pb-2">
                {searching ? (
                  <>
                    <Command.Empty className="px-2 py-6 text-center type-body text-text-secondary">
                      Nothing matches “{search.trim()}”. Try a page, brick or table name.
                    </Command.Empty>
                    {groups.map((group) => (
                      <Command.Group key={group.heading} value={group.heading} heading={<Heading>{group.heading}</Heading>} className={GROUP_CLASS}>
                        {group.items.map((item) => (
                          <Item key={item.id} item={item} group={group.heading} onRun={run} />
                        ))}
                      </Command.Group>
                    ))}
                  </>
                ) : recent.length > 0 ? (
                  <Command.Group value="Recent" heading={<Heading>Recent</Heading>} className={GROUP_CLASS}>
                    {recent.map((item) => (
                      <Item key={item.id} item={item} group="Recent" onRun={run} />
                    ))}
                  </Command.Group>
                ) : (
                  <p className="px-2 py-6 text-center type-body text-text-secondary">Type to search pages, bricks, tables and actions.</p>
                )}
              </Command.List>
            </Command>
            <div aria-hidden="true" className="flex items-center gap-4 border-t border-border-1 px-4 py-2 type-caption text-text-muted max-hints:hidden">
              <span className="flex items-center gap-1">
                <kbd className="rounded-sm elev-sunk px-1 type-micro">Up</kbd>
                <kbd className="rounded-sm elev-sunk px-1 type-micro">Down</kbd>
                to move
              </span>
              <span className="flex items-center gap-1">
                <kbd className="rounded-sm elev-sunk px-1 type-micro">Enter</kbd>
                to open
              </span>
              <span className="flex items-center gap-1">
                <kbd className="rounded-sm elev-sunk px-1 type-micro">Esc</kbd>
                to close
              </span>
            </div>
          </DialogPrimitive.Popup>
        </DialogPrimitive.Viewport>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

export interface PaletteTriggerProps extends Omit<ComponentPropsWithRef<"button">, "children" | "className"> {
  /** The words in the well. */
  label?: string;
  /** Layout classes only (its width comes from its container, between the search-min and search-max tokens). */
  className?: string;
}

/**
 * The search well that opens the command palette (DESIGN.md Components, Top bar: search, sunk). It looks like a field
 * but is a button: the typing happens in the palette. Ctrl+K is shown on the right and hides below 1180px; the well
 * shrinks first as the window narrows, down to 150px.
 */
export function PaletteTrigger({ label = "Search", className, type = "button", ...props }: PaletteTriggerProps) {
  return (
    <button
      {...props}
      type={type}
      aria-keyshortcuts="Control+K Meta+K"
      data-slot="palette-trigger"
      className={cn(
        "flex h-control-height w-full max-w-search-max min-w-search-min items-center gap-2 rounded elev-sunk px-2.5 whitespace-nowrap",
        "type-body text-text-muted hover:ring-1 hover:ring-border-2 hover:text-text-secondary",
        HOVER_MOTION,
        FOCUS_RING,
        className,
      )}
    >
      <MagnifyingGlassIcon size={16} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      <kbd aria-hidden="true" className="shrink-0 rounded-sm elev-sunk px-1 type-micro text-text-secondary max-hints:hidden">
        Ctrl+K
      </kbd>
    </button>
  );
}
