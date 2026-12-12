import { ArrowRightIcon, CaretDownIcon, CaretRightIcon, LockSimpleIcon } from "@phosphor-icons/react";
import { useId, useState } from "react";
import { Button } from "./button.tsx";
import { Checkbox } from "./checkbox.tsx";
import { CodeBlock } from "./code-block.tsx";
import { cn } from "./lib/utils.ts";
import { TruncatedText } from "./truncated-text.tsx";

// Diff row (component-specs 16): one change in Inbox, History and the deploy plan. Anatomy: a checkbox when the rows
// can be chosen, the change marker as text (+ added, ~ changed, − removed; the colour only repeats it), the object type,
// its name, and before → after for values. Rows group by the object they change; each group's header gives the count
// and, when selectable, a select-all (mixed while some are chosen). A long value (JSON, SQL, anything over a line) is
// collapsed to one cut-off line and expands into a code block in diff mode. When the choice is not the reader's to make
// (a viewer), the checkboxes stay visible but disabled, with the reason said once above the groups.

type ChangeKind = "added" | "changed" | "removed";

export interface DiffChange {
  id: string;
  kind: ChangeKind;
  /** The object the change belongs to; rows group by it. */
  object: { type: string; name: string };
  /** What changed inside the object ("Column", "Setting", "Step"). */
  type: string;
  /** Its name ("due_date"). */
  name: string;
  /** The value before (changed, removed). */
  before?: string;
  /** The value after (added, changed). */
  after?: string;
}

const MARKER: Record<ChangeKind, { symbol: string; word: string; color: string }> = {
  added: { symbol: "+", word: "Added", color: "text-status-ok" },
  changed: { symbol: "~", word: "Changed", color: "text-status-warn" },
  removed: { symbol: "−", word: "Removed", color: "text-status-danger" },
};

/** Values longer than this, or over more than one line, are collapsed. */
const LONG_VALUE = 60;

function isLongValue(value: string | undefined): boolean {
  return value !== undefined && (value.length > LONG_VALUE || value.includes("\n"));
}

/** A long value on one line (whitespace collapsed), cut off by the row; the diff shows it in full. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** The marker: the symbol, read out as its word, so it never relies on colour. */
function ChangeMarker({ kind }: { kind: ChangeKind }) {
  const { symbol, word, color } = MARKER[kind];
  return (
    <span data-slot="change-marker" data-kind={kind} title={word} className={cn("inline-flex w-4 shrink-0 justify-center type-mono", color)}>
      <span aria-hidden="true">{symbol}</span>
      <span className="sr-only">{word}</span>
    </span>
  );
}

function Values({ change, long }: { change: DiffChange; long: boolean }) {
  const { before, after } = change;
  const show = (value: string) => (long ? oneLine(value) : value);
  return (
    <span data-slot="diff-values" className="flex min-w-0 items-center gap-2 type-mono text-text-secondary">
      {before !== undefined ? (
        <TruncatedText className={cn("type-mono", change.kind === "removed" ? "text-text-primary" : "text-text-muted")}>{show(before)}</TruncatedText>
      ) : null}
      {before !== undefined && after !== undefined ? (
        <>
          <ArrowRightIcon size={12} aria-hidden="true" className="shrink-0 text-text-muted" />
          <span className="sr-only">to</span>
        </>
      ) : null}
      {after !== undefined ? <TruncatedText className="type-mono text-text-primary">{show(after)}</TruncatedText> : null}
    </span>
  );
}

interface DiffRowProps {
  change: DiffChange;
  /** Shows a checkbox; the row is then chosen by it. */
  selectable?: boolean;
  selected?: boolean;
  onSelectedChange?: (selected: boolean) => void;
  /** The checkbox is disabled; the list shows this reason once, at `reasonId`. */
  disabled?: { reason: string; reasonId: string };
}

function DiffRow({ change, selectable = false, selected = false, onSelectedChange, disabled }: DiffRowProps) {
  const [expanded, setExpanded] = useState(false);
  const codeId = useId();
  const long = isLongValue(change.before) || isLongValue(change.after);
  const label = (
    <span className="flex min-w-0 items-center gap-2">
      <ChangeMarker kind={change.kind} />
      <span className="shrink-0 type-caption text-text-muted">{change.type}</span>
      <span className="min-w-0 truncate type-body text-text-primary">{change.name}</span>
    </span>
  );
  return (
    <li data-slot="diff-row" data-kind={change.kind} className="flex min-w-0 flex-col gap-2 px-3 py-2">
      <div className="flex min-h-control-height min-w-0 items-center gap-3">
        {selectable ? (
          <Checkbox
            label={label}
            checked={selected}
            onCheckedChange={(next) => onSelectedChange?.(next)}
            disabledReason={disabled?.reason}
            disabledReasonId={disabled?.reasonId}
            className="min-w-0 shrink-0 items-center"
          />
        ) : (
          <span className="min-w-0 shrink-0">{label}</span>
        )}
        <span className="ml-auto flex min-w-0 items-center justify-end gap-2">
          <Values change={change} long={long} />
          {long ? (
            <Button
              variant="ghost"
              size="dense"
              icon={expanded ? CaretDownIcon : CaretRightIcon}
              aria-expanded={expanded}
              aria-controls={expanded ? codeId : undefined}
              onClick={() => setExpanded((open) => !open)}
            >
              {expanded ? "Hide diff" : "Show diff"}
            </Button>
          ) : null}
        </span>
      </div>
      {long && expanded ? (
        <div id={codeId}>
          <CodeBlock mode="diff" label={`${change.type} ${change.name}, before and after`} before={change.before ?? ""} after={change.after ?? ""} />
        </div>
      ) : null}
    </li>
  );
}

export interface DiffListProps {
  /** What the list holds ("Changes in this suggestion"). */
  label: string;
  changes: DiffChange[];
  /** Checkboxes on each row and a select-all per group. */
  selectable?: boolean;
  /** The chosen change ids. */
  selected?: string[];
  onSelectedChange?: (ids: string[]) => void;
  /**
   * Story 8.4: the checkboxes show but cannot be changed (a viewer), and why; the reason shows once, above the groups,
   * and describes every checkbox.
   */
  disabledReason?: string;
  /** The id of visible text elsewhere that already gives `disabledReason` (an action bar's status line); then the list shows no line of its own. */
  disabledReasonId?: string;
  /** Layout classes only. */
  className?: string;
}

interface DiffGroupData {
  key: string;
  object: DiffChange["object"];
  changes: DiffChange[];
}

/** Changes grouped by their object, in first-seen order. */
function groupChanges(changes: DiffChange[]): DiffGroupData[] {
  const groups = new Map<string, DiffGroupData>();
  for (const change of changes) {
    const key = `${change.object.type}\u0000${change.object.name}`;
    const group = groups.get(key) ?? { key, object: change.object, changes: [] };
    group.changes.push(change);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function DiffList({ label, changes, selectable = false, selected = [], onSelectedChange, disabledReason, disabledReasonId, className }: DiffListProps) {
  const ownReasonId = useId();
  const reasonId = disabledReasonId ?? ownReasonId;
  const disabled = selectable && disabledReason ? { reason: disabledReason, reasonId } : undefined;
  const chosen = new Set(selected);
  const set = (ids: string[], on: boolean) => {
    const next = new Set(chosen);
    for (const id of ids) {
      if (on) next.add(id);
      else next.delete(id);
    }
    onSelectedChange?.(changes.map((c) => c.id).filter((id) => next.has(id)));
  };
  return (
    <div role="group" aria-label={label} data-slot="diff-list" className={cn("flex min-w-0 flex-col gap-3", className)}>
      {disabled && !disabledReasonId ? (
        <p id={reasonId} data-slot="diff-list-reason" className="flex items-center gap-2 type-caption text-text-secondary">
          <LockSimpleIcon size={16} aria-hidden="true" className="shrink-0" />
          {disabled.reason}
        </p>
      ) : null}
      {groupChanges(changes).map((group) => {
        const ids = group.changes.map((c) => c.id);
        const count = ids.filter((id) => chosen.has(id)).length;
        const headingText = `${group.object.type} ${group.object.name}`;
        const changesText = group.changes.length === 1 ? "1 change" : `${group.changes.length} changes`;
        return (
          <section key={group.key} aria-label={headingText} data-slot="diff-group" className="flex min-w-0 flex-col overflow-hidden rounded-md elev-1">
            <header className="flex min-h-row-height items-center gap-3 border-b border-border-1 px-3 py-1.5">
              {selectable ? (
                <Checkbox
                  label={<span className="sr-only">{`Select all ${changesText} in ${headingText}`}</span>}
                  checked={count === ids.length}
                  indeterminate={count > 0 && count < ids.length}
                  onCheckedChange={() => set(ids, count < ids.length)}
                  disabledReason={disabled?.reason}
                  disabledReasonId={disabled?.reasonId}
                  className="shrink-0 items-center"
                />
              ) : null}
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="shrink-0 type-caption text-text-muted">{group.object.type}</span>
                <span className="min-w-0 truncate type-label text-text-primary">{group.object.name}</span>
              </span>
              <span data-slot="diff-group-count" className="ml-auto shrink-0 type-caption text-text-secondary tabular-nums">
                {selectable ? `${count} of ${changesText}` : changesText}
              </span>
            </header>
            <ul className="flex flex-col divide-y divide-border-1">
              {group.changes.map((change) => (
                <DiffRow
                  key={change.id}
                  change={change}
                  selectable={selectable}
                  selected={chosen.has(change.id)}
                  onSelectedChange={(on) => set([change.id], on)}
                  disabled={disabled}
                />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
