import type { Icon } from "@phosphor-icons/react";
import { CaretUpDownIcon, CheckCircleIcon, CircleNotchIcon, CloudSlashIcon, LockSimpleIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button } from "../button.tsx";
import { CANVAS_BAR_COPY } from "../../copy/canvas.ts";
import { FOCUS_RING, cn } from "../lib/utils.ts";
import { Menu } from "../menu.tsx";
import type { MenuAction } from "../menu.tsx";

// The canvas's floating header (EXPERIENCE.md Workflows; DESIGN.md: canvas toolbars are translucent black with a
// backdrop blur; story 9.1). A bar that floats over the top of the canvas, so the steps passing under it show depth.
// Its parts: the workflow switcher (a menu of the project's workflows), a tag such as the trigger, the save state
// (Saved, Saving, Offline) and, for someone who can only look, a lock with the reason. Props only. Story 9.4: the
// switcher's menu can carry actions on the current item (Rename workflow), and CanvasNameField renames it in the bar.

export interface CanvasBarProps {
  /** What the bar is about, for assistive technology ("Workflow"). */
  label: string;
  children: ReactNode;
  /** Layout classes only. */
  className?: string;
  testId?: string;
}

export function CanvasBar({ label, children, className, testId }: CanvasBarProps) {
  return (
    <div
      role="group"
      aria-label={label}
      data-slot="canvas-bar"
      data-testid={testId}
      className={cn("flex h-10 min-w-0 items-center gap-1.5 rounded-md bar px-1.5 ring-1 ring-border-2", className)}
    >
      {children}
    </div>
  );
}

/** A thin rule between groups of the bar. */
export function CanvasBarDivider() {
  return <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border-2" />;
}

interface CanvasSwitcherItem {
  id: string;
  name: string;
}

export interface CanvasSwitcherProps {
  /** The heading of the menu's list ("Workflows"). */
  heading: string;
  /** The trigger's hidden prefix ("Workflow: "). */
  prefix: string;
  icon: Icon;
  items: CanvasSwitcherItem[];
  current: string;
  onSelect: (id: string) => void;
  /** Actions on the current item, under the list (Rename workflow). */
  actions?: MenuAction[];
  testId?: string;
}

/** The switcher: the current item's name; its menu lists every item with the current one checked, then its actions. */
export function CanvasSwitcher({ heading, prefix, icon, items, current, onSelect, actions = [], testId }: CanvasSwitcherProps) {
  const currentName = items.find((item) => item.id === current)?.name ?? current;
  return (
    <Menu
      trigger={
        <Button variant="ghost" size="dense" icon={icon} data-testid={testId} data-current={current} className="max-w-sidebar-width min-w-0 shrink">
          <span className="sr-only">{prefix}</span>
          <span className="truncate text-text-primary">{currentName}</span>
          <CaretUpDownIcon size={14} aria-hidden="true" className="shrink-0 text-text-muted" />
        </Button>
      }
      items={[
        {
          radioGroup: heading,
          value: current,
          onValueChange: (id) => {
            if (id !== current) onSelect(id);
          },
          options: items.map((item) => ({ value: item.id, label: item.name, testId: testId ? `${testId}-item-${item.id}` : undefined })),
        },
        ...(actions.length > 0 ? [{ separator: true as const, key: "actions" }, ...actions] : []),
      ]}
    />
  );
}

/** A plain fact about what is on the canvas (the trigger), with its icon. Not a status: no dot. */
export function CanvasBarFact({ icon: IconComponent, children, testId }: { icon: Icon; children: string; testId?: string }) {
  return (
    <span
      data-testid={testId}
      className="inline-flex h-tag-height min-w-0 shrink-0 items-center gap-1.5 rounded-full px-2 type-micro text-text-secondary ring-1 ring-border-2 ring-inset"
    >
      <IconComponent size={12} aria-hidden="true" className="shrink-0" />
      <span className="truncate">{children}</span>
    </span>
  );
}

export type CanvasSaveState = "saved" | "saving" | "offline";

const SAVE_STATE: Record<CanvasSaveState, { icon: Icon; word: string; className: string }> = {
  saved: { icon: CheckCircleIcon, word: CANVAS_BAR_COPY.saveState.saved, className: "text-text-muted" },
  saving: { icon: CircleNotchIcon, word: CANVAS_BAR_COPY.saveState.saving, className: "text-text-secondary" },
  offline: { icon: CloudSlashIcon, word: CANVAS_BAR_COPY.saveState.offline, className: "text-status-warn" },
};

/** The save state: Saved, Saving or Offline, an icon and a word; announced when it changes. */
export function CanvasSaveStatus({ state, testId }: { state: CanvasSaveState; testId?: string }) {
  const { icon: IconComponent, word, className } = SAVE_STATE[state];
  return (
    <span role="status" data-testid={testId} data-state={state} className={cn("inline-flex shrink-0 items-center gap-1.5 type-caption", className)}>
      <IconComponent size={14} aria-hidden="true" className={cn("shrink-0", state === "saving" && "motion-safe:animate-spin")} />
      {word}
    </span>
  );
}

/** Read only: a lock and the reason, in words (EXPERIENCE.md State Patterns). */
export function CanvasReadOnly({ reason, testId }: { reason: string; testId?: string }) {
  return (
    <span data-testid={testId} className="inline-flex min-w-0 items-center gap-1.5 type-caption text-text-secondary">
      <LockSimpleIcon size={14} aria-hidden="true" className="shrink-0" />
      <span className="truncate" title={reason}>
        {reason}
      </span>
    </span>
  );
}

export interface CanvasNameFieldProps {
  /** The name it starts from, selected. */
  name: string;
  /** What is being named, for assistive technology ("Workflow name"). */
  label: string;
  maxLength: number;
  /**
   * The typed name on Enter or leaving the field, null on Esc, and how it ended. Return false to keep the field open
   * (the name can't be saved yet); the field then takes Enter again.
   */
  onDone: (next: string | null, how: "enter" | "escape" | "blur") => boolean | void;
  /** Why the name can't be saved yet, shown beside the field and announced (a change still saving). */
  message?: string | null;
  testId?: string;
}

/** Renames in the bar: the switcher becomes a sunk field. Enter or leaving it saves, Esc cancels. */
export function CanvasNameField({ name, label, maxLength, onDone, message = null, testId }: CanvasNameFieldProps) {
  const [value, setValue] = useState(name);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (next: string | null, how: "enter" | "escape" | "blur") => {
    if (done.current) return;
    done.current = true;
    if (onDone(next, how) === false) done.current = false;
  };
  return (
    <>
      <input
        ref={ref}
        aria-label={label}
        data-testid={testId}
        maxLength={maxLength}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            finish(value, "enter");
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            finish(null, "escape");
          }
        }}
        onBlur={() => finish(value, "blur")}
        className={cn("h-control-height-dense w-sidebar-width min-w-0 shrink rounded elev-sunk px-2 type-label text-text-primary", FOCUS_RING)}
      />
      <span role="status" data-testid={testId ? `${testId}-message` : undefined} className="min-w-0 truncate type-caption text-text-secondary">
        {message}
      </span>
    </>
  );
}
