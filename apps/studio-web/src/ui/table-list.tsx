import { LockSimpleIcon, RobotIcon, UserIcon } from "@phosphor-icons/react";
import type { Icon } from "@phosphor-icons/react";
import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";
import { Tag } from "./tag.tsx";
import type { Status } from "./tag.tsx";
import { REVEALS_TRUNCATED, TruncatedText } from "./truncated-text.tsx";

// Table list (story 10.7; EXPERIENCE.md Data, List + detail; component-specs 9): the Data page's left list. One listbox
// in groups (the tables, then "System ledgers"), each row an icon and a name in mono, a lock on a read-only row, then
// state tags (a review mark, "Needs attention") and, while a recent change is pointed out, its author. Keyboard: the
// list is one tab stop; Up and Down move through every group and the selection follows, so the detail follows too;
// Home and End jump to the ends; Enter and Space pick. It reads nothing from the store: the page passes the rows.

export interface TableListItem {
  id: string;
  /** The table's name, in mono (developers search for it). */
  name: string;
  /** A plain name (a page rather than a table) is set in the body font. */
  plain?: boolean;
  icon: Icon;
  /** Read-only everywhere (a system ledger): a lock beside the name, with its word for screen readers. */
  locked?: boolean;
  /** State tags after the name, each a word ("Added", "Needs attention"). */
  tags?: Array<{ status: Status; word: string; testId?: string }>;
  /** A plain sentence saying why (the first problem of a row that needs attention), read as the row's description. */
  note?: string;
  /** A recent change is pointed out: the row is lit and its author shows. */
  author?: { label: string; agent: boolean };
  testId?: string;
  authorTestId?: string;
}

export interface TableListGroup {
  id: string;
  /** The group's heading; the first group may have none. */
  label?: string;
  items: TableListItem[];
}

/** How a row came to be selected: moving through the list with the arrow keys, or picking it. */
export type TableListSelectHow = "move" | "pick";

export interface TableListProps {
  /** What the list holds, for screen readers ("Data tables"). */
  label: string;
  groups: TableListGroup[];
  selectedId?: string | null;
  /** `move` for Up, Down, Home and End (a list + detail page replaces its history entry), `pick` for a click, Enter or Space. */
  onSelect: (id: string, how: TableListSelectHow) => void;
  /** The word a screen reader hears for a locked row. */
  lockedLabel?: string;
  /** Layout classes only. */
  className?: string;
  "data-testid"?: string;
}

export function TableList({ label, groups, selectedId = null, onSelect, lockedLabel = "Read-only", className, "data-testid": testId }: TableListProps) {
  const items = groups.flatMap((group) => group.items);
  const [activeId, setActiveId] = useState<string | null>(null);
  const noteId = useId();
  const rows = useRef(new Map<string, HTMLLIElement>());
  const current = items.find((item) => item.id === activeId)?.id ?? items.find((item) => item.id === selectedId)?.id ?? items[0]?.id ?? null;

  useEffect(() => {
    if (selectedId !== null && items.some((item) => item.id === selectedId)) setActiveId(selectedId);
    // `items` is rebuilt each render; the ids are what matter.
  }, [selectedId, items.map((item) => item.id).join("\n")]);

  const moveTo = (index: number) => {
    const item = items[Math.max(0, Math.min(items.length - 1, index))];
    if (!item) return;
    setActiveId(item.id);
    rows.current.get(item.id)?.focus();
    if (item.id !== selectedId) onSelect(item.id, "move");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>, id: string) => {
    const index = items.findIndex((item) => item.id === id);
    switch (event.key) {
      case "ArrowDown":
        moveTo(index + 1);
        break;
      case "ArrowUp":
        moveTo(index - 1);
        break;
      case "Home":
        moveTo(0);
        break;
      case "End":
        moveTo(items.length - 1);
        break;
      case "Enter":
      case " ":
        onSelect(id, "pick");
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    <ul role="listbox" aria-label={label} data-slot="table-list" data-testid={testId} className={cn("flex min-w-0 flex-col gap-4", className)}>
      {groups.map((group) =>
        group.items.length === 0 ? null : (
          <li key={group.id} role="presentation" className="flex min-w-0 flex-col gap-1">
            {/* The heading is seen; the group's name is what a screen reader hears, so the heading is hidden from it. */}
            {group.label ? (
              <span aria-hidden="true" className="px-2 type-caption text-text-secondary">
                {group.label}
              </span>
            ) : null}
            <ul role="group" aria-label={group.label ?? label} className="flex min-w-0 flex-col gap-px">
              {group.items.map((item) => {
                const selected = item.id === selectedId;
                const ItemIcon = item.locked ? LockSimpleIcon : item.icon;
                return (
                  <li
                    key={item.id}
                    ref={(el) => {
                      if (el) rows.current.set(item.id, el);
                      else rows.current.delete(item.id);
                    }}
                    role="option"
                    aria-selected={selected}
                    tabIndex={item.id === current ? 0 : -1}
                    data-slot="table-list-row"
                    data-testid={item.testId}
                    aria-describedby={item.note ? `${noteId}-${item.id}` : undefined}
                    data-highlighted={item.author ? "true" : "false"}
                    data-locked={item.locked ? "true" : undefined}
                    {...{ [REVEALS_TRUNCATED]: "" }}
                    onClick={() => {
                      setActiveId(item.id);
                      onSelect(item.id, "pick");
                    }}
                    onFocus={() => setActiveId(item.id)}
                    onKeyDown={(event) => onKeyDown(event, item.id)}
                    className={cn(
                      "flex h-row-height min-w-0 cursor-default items-center gap-2 rounded px-2 text-text-secondary select-none",
                      "hover:bg-surface-2 hover:text-text-primary aria-selected:bg-surface-3 aria-selected:text-text-primary",
                      HOVER_MOTION,
                      FOCUS_RING,
                    )}
                  >
                    <ItemIcon size={16} aria-hidden="true" className="shrink-0 text-text-muted" />
                    <TruncatedText className={cn("flex-1 type-body", !item.plain && "font-mono")}>{item.name}</TruncatedText>
                    {item.locked ? <span className="sr-only">{lockedLabel}</span> : null}
                    {item.note ? (
                      <span id={`${noteId}-${item.id}`} className="sr-only">
                        {item.note}
                      </span>
                    ) : null}
                    {item.tags?.map((tag) => (
                      <span key={tag.word} data-testid={tag.testId} className="flex max-w-1/2 min-w-0 shrink-0">
                        <Tag status={tag.status}>{tag.word}</Tag>
                      </span>
                    ))}
                    {item.author ? (
                      <span data-testid={item.authorTestId} className="flex max-w-1/3 min-w-0 shrink-0 items-center gap-1 type-micro text-text-secondary">
                        {item.author.agent ? (
                          <RobotIcon size={12} aria-hidden="true" className="shrink-0" />
                        ) : (
                          <UserIcon size={12} aria-hidden="true" className="shrink-0" />
                        )}
                        <TruncatedText>{item.author.label}</TruncatedText>
                      </span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </li>
        ),
      )}
    </ul>
  );
}
