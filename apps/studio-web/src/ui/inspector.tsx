import { Tabs } from "@base-ui/react/tabs";
import { DotsThreeIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useId, useImperativeHandle, useRef, useState } from "react";
import type { ReactNode, Ref, RefObject } from "react";
import { Group, Panel, Separator, usePanelRef } from "react-resizable-panels";
import tokens from "../design/tokens.json";
import { Button } from "./button.tsx";
import { ConfirmDialog } from "./dialog.tsx";
import { useFocusTrap } from "./lib/hooks.ts";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";
import { Menu } from "./menu.tsx";
import type { MenuProps } from "./menu.tsx";
import { Tag } from "./tag.tsx";
import type { Status } from "./tag.tsx";

// Inspector, the right panel (component-specs 11; DESIGN.md Components: Inspector; EXPERIENCE.md Inspector). It opens
// on a selection beside the content, and its width is resizable between 320 and 560px (react-resizable-panels) and
// remembered across reloads. Header: the object's type, its name, its status and a ⋯ menu; then tabs (a sunk
// segmented control), a scrolling body, and a sticky footer "2 unsaved fields · Save" while edits are pending.
//
// Opening moves focus into the panel, and Tab stays inside it until it closes. Esc or ✕ closes it and focus goes back to
// the selected item. With unsaved edits, closing first asks "Discard changes?"; Cancel keeps the edits.

const px = (token: { $value: { value: number } }) => token.$value.value;
export const INSPECTOR_MIN = px(tokens.spacing["inspector-min"]);
export const INSPECTOR_MAX = px(tokens.spacing["inspector-max"]);
export const INSPECTOR_DEFAULT = px(tokens.spacing["inspector-width"]);

/** The localStorage key the width is kept under (namespaced; one per layout when `storageKey` differs). */
export function inspectorWidthKey(storageKey = "default"): string {
  return `tangebricks.studio.inspector-width.${storageKey}`;
}

/** A stored width, clamped to 320-560px; anything unreadable gives the default 384px. */
export function parseInspectorWidth(stored: string | null): number {
  if (stored === null) return INSPECTOR_DEFAULT;
  const value = Number(stored);
  if (!Number.isFinite(value) || stored.trim() === "") return INSPECTOR_DEFAULT;
  return Math.round(Math.min(INSPECTOR_MAX, Math.max(INSPECTOR_MIN, value)));
}

function readWidth(storageKey: string | undefined): number {
  try {
    return parseInspectorWidth(globalThis.localStorage?.getItem(inspectorWidthKey(storageKey)) ?? null);
  } catch {
    return INSPECTOR_DEFAULT;
  }
}

function writeWidth(storageKey: string | undefined, width: number) {
  try {
    globalThis.localStorage?.setItem(inspectorWidthKey(storageKey), String(parseInspectorWidth(String(width))));
  } catch {
    // Storage can be full or blocked; the width is then kept for this visit only.
  }
}

export interface InspectorLayoutProps {
  /** The page content the inspector sits beside. */
  children: ReactNode;
  /** The open Inspector, or nothing when no object is selected. */
  inspector?: ReactNode;
  /** Keeps a separate remembered width per layout. */
  storageKey?: string;
  /** Layout classes only. */
  className?: string;
}

/** The content and, when something is selected, the inspector at its right with a resize handle between them. */
export function InspectorLayout({ children, inspector, storageKey, className }: InspectorLayoutProps) {
  // The width the panel opens at: read from storage, and kept current as the user resizes, so closing and reopening
  // the inspector keeps the last width.
  const [width, setWidth] = useState(() => readWidth(storageKey));
  const panel = usePanelRef();
  const open = Boolean(inspector);
  return (
    <Group
      orientation="horizontal"
      data-slot="inspector-layout"
      className={cn("flex min-h-0 min-w-0", className)}
      onLayoutChanged={(_layout, meta) => {
        if (!meta.isUserInteraction || !panel.current) return;
        const next = parseInspectorWidth(String(panel.current.getSize().inPixels));
        setWidth(next);
        writeWidth(storageKey, next);
      }}
    >
      <Panel id="content" minSize={0} className="flex min-h-0 min-w-0 flex-col">
        {children}
      </Panel>
      {open ? (
        <>
          <Separator
            id="inspector-resize"
            aria-label="Resize the inspector"
            className={cn("group relative flex w-2 shrink-0 items-stretch justify-center rounded outline-hidden", FOCUS_RING)}
          >
            <span
              aria-hidden="true"
              className={cn(
                "w-px bg-border-1 group-hover:bg-border-3 group-data-[separator=active]:bg-platinum group-data-[separator=focus]:bg-border-3",
                HOVER_MOTION,
              )}
            />
          </Separator>
          <Panel
            id="inspector"
            panelRef={panel}
            defaultSize={width}
            minSize={INSPECTOR_MIN}
            maxSize={INSPECTOR_MAX}
            groupResizeBehavior="preserve-pixel-size"
            className="flex h-full min-h-0 flex-col"
          >
            {inspector}
          </Panel>
        </>
      ) : null}
    </Group>
  );
}

interface InspectorTab {
  value: string;
  label: string;
}

/** With tabs, the header's tab list and the body's tab panel share one Tabs.Root (so each tab controls its panel). */
function TabsFrame({ tabs, children }: { tabs: InspectorProps["tabs"]; children: ReactNode }) {
  if (!tabs) return <>{children}</>;
  return (
    <Tabs.Root value={tabs.value} onValueChange={(value) => tabs.onValueChange(String(value))} className="flex min-h-0 flex-1 flex-col">
      {children}
    </Tabs.Root>
  );
}

const BODY_CLASS = "flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 pb-4";

export interface InspectorProps {
  /** The object's type, on the kind line ("Step", "Data table"). */
  type: string;
  /** The object's name. */
  name: string;
  /** Its status: a tag with its word. */
  status?: { status: Status; word: string };
  /** The ⋯ menu's items. */
  actions?: MenuProps["items"];
  /** Tabs under the header ("Settings | Test"); the page holds the value. */
  tabs?: { items: InspectorTab[]; value: string; onValueChange: (value: string) => void };
  /** The body: hairline-labelled sections, which scroll. */
  children: ReactNode;
  /** How many fields have unsaved edits. Above 0 the sticky footer shows, and closing asks first. */
  unsavedCount?: number;
  onSave?: () => void;
  /** Saving is in flight: the Save button keeps its label and shows a spinner. */
  saving?: boolean;
  /** Why saving is not possible now ("Fix the 2 errors above to save"), or nothing. */
  saveDisabledReason?: string;
  /** Closes the inspector (the page clears the selection). */
  onClose: () => void;
  /** Throws the unsaved edits away; called before `onClose` when the user discards. */
  onDiscard?: () => void;
  /** Story 9.3: the footer also offers Discard beside Save (it calls `onDiscard` and keeps the inspector open). */
  showDiscard?: boolean;
  /** The Discard button's label, and the reason it is off while a save is in flight (copy from the page). */
  discardLabel?: string;
  savingReason?: string;
  /** The selected item: focus returns to it when the inspector closes. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /**
   * Lets the page guard a change of selection: `handleRef.current.requestLeave(select)` runs `select` at once without
   * unsaved edits, and otherwise asks "Discard changes?" first (Keep editing cancels the change).
   */
  handleRef?: Ref<InspectorHandle>;
  /**
   * Opening moves focus into the panel (the default). Story 9.3: the canvas passes false, so moving between steps with
   * the arrow keys keeps focus on the steps; Enter on a step moves focus in.
   */
  focusOnOpen?: boolean;
  /**
   * Story 10.5: what the footer always holds at its start (the brick inspector's Turn off). With it the footer shows
   * without unsaved edits too; Save and the unsaved count join it while edits are pending.
   */
  footer?: ReactNode;
}

/**
 * The panel's button for a menu, select or popover that is open. A popup is seen before it takes focus (Base UI moves
 * focus on the next animation frame), so an Esc meant for it can still come from its button. Not data-popup-open: a
 * tooltip on the same button sets that too, and an Esc with only a tooltip showing is the inspector's.
 */
const OPEN_POPUP = '[aria-haspopup][aria-expanded="true"]';

export interface InspectorHandle {
  /** Runs `then` now, or after the user discards the unsaved edits. */
  requestLeave: (then: () => void) => void;
}

export function Inspector({
  type,
  name,
  status,
  actions,
  tabs,
  children,
  unsavedCount = 0,
  onSave,
  saving = false,
  saveDisabledReason,
  onClose,
  onDiscard,
  showDiscard = false,
  returnFocusRef,
  handleRef,
  focusOnOpen = true,
  discardLabel = "Discard",
  savingReason = "Saving",
  footer,
}: InspectorProps) {
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const [asking, setAsking] = useState(false);
  const nameId = useId();
  // What discarding leads to: closing (null), or the page's change of selection.
  const leaveTo = useRef<(() => void) | null>(null);

  // Opening moves focus in: to the panel, which reads the object's name. Tab then stays inside while it is open.
  const focusOnOpenRef = useRef(focusOnOpen);
  useEffect(() => {
    if (focusOnOpenRef.current) root?.focus({ preventScroll: true });
  }, [root]);
  useFocusTrap(root, !asking);

  const close = () => {
    onClose();
    // After the page has removed the panel, focus goes back to the selected item.
    setTimeout(() => returnFocusRef?.current?.focus(), 0);
  };
  const requestClose = () => {
    leaveTo.current = null;
    if (unsavedCount > 0) setAsking(true);
    else close();
  };
  useImperativeHandle(handleRef, () => ({
    requestLeave: (then) => {
      if (unsavedCount === 0) {
        then();
        return;
      }
      leaveTo.current = then;
      setAsking(true);
    },
  }));

  // Save removes the footer (or, with a `footer`, its Save); if it held focus, focus would fall to the page and the trap
  // and Esc would stop. It moves to the panel instead. (Removing a focused element fires no blur in browsers, so the
  // flag survives the removal.)
  const footerHadFocus = useRef(false);
  const pending = unsavedCount > 0;
  const hasFooter = pending || Boolean(footer);
  useEffect(() => {
    if (pending || !footerHadFocus.current) return;
    footerHadFocus.current = false;
    const active = root?.ownerDocument.activeElement;
    if (root && (!active || active === root.ownerDocument.body || !root.contains(active))) root.focus({ preventScroll: true });
  }, [pending, root]);
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;
  const askingRef = useRef(asking);
  askingRef.current = asking;

  // Esc closes the inspector. A native listener on the panel, so Esc inside its menu or a tooltip (portalled
  // elsewhere) closes only that. While a popup opened from the panel is open, Esc is the popup's wherever focus is: the
  // event goes on to the document, where the popup listens (story 14.28). The same for the Discard changes? dialog.
  useEffect(() => {
    if (!root) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (askingRef.current || root.querySelector(OPEN_POPUP)) return;
      // The inspector takes this Esc: the Discard changes? dialog it may open must not see it reach the document.
      event.preventDefault();
      event.stopPropagation();
      requestCloseRef.current();
    };
    root.addEventListener("keydown", onKeyDown);
    return () => root.removeEventListener("keydown", onKeyDown);
  }, [root]);

  const fields = unsavedCount === 1 ? "1 unsaved field" : `${unsavedCount} unsaved fields`;

  return (
    <aside
      ref={setRoot}
      tabIndex={-1}
      aria-labelledby={nameId}
      data-slot="inspector"
      className="flex h-full min-h-0 min-w-0 flex-col rounded-md elev-1 outline-hidden"
    >
      <TabsFrame tabs={tabs}>
        <header className="flex flex-col gap-3 px-4 pt-4 pb-3">
          <div className="flex min-w-0 items-start justify-between gap-2">
            <div className="flex min-w-0 flex-col gap-1">
              <span className="type-caption text-text-muted">{type}</span>
              <h2 id={nameId} className="truncate type-h2 text-text-primary" title={name}>
                {name}
              </h2>
              {status ? <Tag status={status.status}>{status.word}</Tag> : null}
            </div>
            <div className="-mt-1 -mr-2 flex shrink-0 items-center">
              {actions && actions.length > 0 ? (
                <Menu
                  align="end"
                  trigger={<Button variant="ghost" size="dense" iconOnly icon={DotsThreeIcon} aria-label={`More actions for ${name}`} />}
                  items={actions}
                />
              ) : null}
              <Button variant="ghost" size="dense" iconOnly icon={XIcon} aria-label="Close the inspector" onClick={requestClose} />
            </div>
          </div>
          {tabs ? (
            <Tabs.List aria-label={`${name} sections`} activateOnFocus className="flex min-w-0 gap-0.5 rounded elev-sunk p-0.5">
              {tabs.items.map((tab) => (
                <Tabs.Tab
                  key={tab.value}
                  value={tab.value}
                  className={cn(
                    "flex h-control-height-dense min-w-0 flex-1 items-center justify-center rounded px-3 type-label whitespace-nowrap text-text-secondary hover:text-text-primary",
                    "data-active:raised data-active:text-text-primary data-active:ring-1 data-active:ring-border-2",
                    HOVER_MOTION,
                    FOCUS_RING,
                  )}
                >
                  <span className="truncate">{tab.label}</span>
                </Tabs.Tab>
              ))}
            </Tabs.List>
          ) : null}
        </header>
        {tabs ? (
          <Tabs.Panel value={tabs.value} data-slot="inspector-body" className={cn(BODY_CLASS, "rounded", FOCUS_RING)}>
            {children}
          </Tabs.Panel>
        ) : (
          <div data-slot="inspector-body" className={BODY_CLASS}>
            {children}
          </div>
        )}
      </TabsFrame>
      {hasFooter ? (
        <footer
          onFocus={() => {
            footerHadFocus.current = true;
          }}
          onBlur={(event) => {
            if (event.relatedTarget) footerHadFocus.current = false;
          }}
          className="sticky bottom-0 flex items-center justify-between gap-3 border-t border-border-1 bg-surface-1 px-4 py-3"
        >
          {footer}
          {pending ? (
            <>
              <span role="status" className={cn("min-w-0 truncate type-caption text-text-secondary tabular-nums", footer ? "ml-auto" : undefined)}>
                {fields}
              </span>
              {showDiscard && onDiscard ? (
                <Button variant="ghost" className="ml-auto" disabled={saving} disabledReason={savingReason} onClick={saving ? undefined : onDiscard}>
                  {discardLabel}
                </Button>
              ) : null}
              <Button
                variant="primary"
                loading={saving}
                disabled={Boolean(saveDisabledReason)}
                disabledReason={saveDisabledReason ?? ""}
                onClick={saveDisabledReason ? undefined : onSave}
              >
                Save
              </Button>
            </>
          ) : null}
        </footer>
      ) : null}
      <ConfirmDialog
        open={asking}
        onOpenChange={(next) => {
          if (!next) leaveTo.current = null;
          setAsking(next);
        }}
        title="Discard changes?"
        consequence={`${fields[0]!.toUpperCase()}${fields.slice(1)} on ${name} will be lost.`}
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        tone="danger"
        objectName={name}
        onConfirm={() => {
          onDiscard?.();
          const then = leaveTo.current;
          leaveTo.current = null;
          if (then) then();
          else close();
        }}
      />
    </aside>
  );
}
