import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { EmptyState } from "./empty-state.tsx";
import type { EmptyStateProps } from "./empty-state.tsx";
import { ErrorState } from "./error-state.tsx";
import type { ErrorStateProps } from "./error-state.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";
import { Loading, Skeleton } from "./skeleton.tsx";
import { Tag } from "./tag.tsx";
import type { Status } from "./tag.tsx";
import { REVEALS_TRUNCATED, TruncatedText } from "./truncated-text.tsx";

// List and list row (component-specs 9; EXPERIENCE.md List + detail): the rows of Inbox, History and the Bricks list
// mode, in a sunk well. A row is 36px compact or 56px two-line: a leading status, the title, a secondary line, then
// trailing tags (story 8.4: "Risky", a change count) and meta (an age, in tabular numbers). The selected row is a
// surface step. Keyboard: the list is one tab stop; Up and Down move through it and the selection follows, so the detail follows too; Home and End jump to the ends;
// Enter opens the row and Space selects it. Text never wraps: it is cut off with the full text in a tooltip, which
// also opens while the row has keyboard focus. With no rows to show, the well holds a state instead of an empty
// listbox: skeleton rows while loading (and a plain message after 10s), a sentence and Retry on error, or the teaching
// empty state.

export interface ListRowItem {
  id: string;
  title: string;
  /** The second line (two-line rows), or muted text after the title (compact rows). */
  secondary?: string;
  /** The leading status: a tag with its word. */
  status?: { status: Status; word: string };
  /** Trailing meta, such as an age ("5 min ago"). */
  meta?: string;
  /** Status tags after the text, before the meta ("Risky", "3 changes"); each a word, never colour alone. */
  tags?: Array<{ status: Status; word: string }>;
}

/** How a row came to be selected: moving through the list with the arrow keys, or picking it. */
export type ListSelectHow = "move" | "pick";

export interface ListProps {
  /** What the list holds, for screen readers ("Suggested changes"). */
  label: string;
  items: ListRowItem[];
  /** 36px compact rows, or 56px rows with a second line. */
  density?: "compact" | "two-line";
  /** The selected row's id (the URL holds it on list + detail pages). */
  selectedId?: string | null;
  /**
   * A row was selected: `move` when Up, Down, Home or End moved to it (a list + detail page replaces its history entry),
   * `pick` for a click, Enter or Space (a new entry).
   */
  onSelect?: (id: string, how: ListSelectHow) => void;
  /** Enter on a row (and double click): open it. Without it, Enter selects. */
  onOpen?: (id: string) => void;
  /** Skeleton rows at the row height while the items load. */
  loading?: boolean;
  /** When the slow-loading message appears; 10s by default. */
  slowAfterMs?: number;
  /** Replaces the rows with a sentence and Retry. */
  error?: ErrorStateProps;
  /** The teaching empty state, shown when there are no items. */
  empty: EmptyStateProps;
  /** Layout classes only. */
  className?: string;
}

const SKELETON_ROWS = 4;

const ROW_HEIGHT = { compact: "h-row-height", "two-line": "h-row-height-two-line" } as const;

export function List({
  label,
  items,
  density = "compact",
  selectedId = null,
  onSelect,
  onOpen,
  loading = false,
  slowAfterMs,
  error,
  empty,
  className,
}: ListProps) {
  // The row that holds the list's one tab stop: the selected row, else the last one focused, else the first.
  const [activeId, setActiveId] = useState<string | null>(null);
  const rows = useRef(new Map<string, HTMLLIElement>());
  const current = items.find((item) => item.id === activeId)?.id ?? items.find((item) => item.id === selectedId)?.id ?? items[0]?.id ?? null;

  useEffect(() => {
    if (selectedId !== null && items.some((item) => item.id === selectedId)) setActiveId(selectedId);
  }, [selectedId, items]);

  const moveTo = (index: number) => {
    const item = items[Math.max(0, Math.min(items.length - 1, index))];
    if (!item) return;
    setActiveId(item.id);
    rows.current.get(item.id)?.focus();
    if (item.id !== selectedId) onSelect?.(item.id, "move");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>, index: number, id: string) => {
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
        if (onOpen) onOpen(id);
        else onSelect?.(id, "pick");
        break;
      case " ":
        onSelect?.(id, "pick");
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  const well = cn("flex min-w-0 flex-col rounded-md elev-sunk", className);
  if (error) {
    return (
      <div data-slot="list" data-state="error" className={cn(well, "px-4 py-6")}>
        <ErrorState {...error} />
      </div>
    );
  }
  if (loading) {
    return (
      <div data-slot="list" data-state="loading" className={cn(well, "p-1")}>
        <Loading label={`Loading ${label}`} slowAfterMs={slowAfterMs} className="gap-px">
          {Array.from({ length: SKELETON_ROWS }, (_, index) => (
            <Skeleton key={index} shape={density === "two-line" ? "row-two-line" : "row"} className="w-full" />
          ))}
        </Loading>
      </div>
    );
  }
  if (items.length === 0) {
    return (
      <div data-slot="list" data-state="empty" className={well}>
        <EmptyState {...empty} />
      </div>
    );
  }

  return (
    <ul
      role="listbox"
      aria-label={label}
      data-slot="list"
      data-density={density}
      className={cn("flex min-w-0 flex-col gap-px rounded-md elev-sunk p-1", className)}
    >
      {items.map((item, index) => {
        const selected = item.id === selectedId;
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
            data-slot="list-row"
            data-row-id={item.id}
            {...{ [REVEALS_TRUNCATED]: "" }}
            onClick={() => {
              setActiveId(item.id);
              onSelect?.(item.id, "pick");
            }}
            onDoubleClick={onOpen ? () => onOpen(item.id) : undefined}
            onFocus={() => setActiveId(item.id)}
            onKeyDown={(event) => onKeyDown(event, index, item.id)}
            className={cn(
              "flex min-w-0 cursor-default items-center gap-3 rounded px-3 select-none",
              "hover:bg-surface-2 aria-selected:bg-surface-3",
              ROW_HEIGHT[density],
              HOVER_MOTION,
              FOCUS_RING,
            )}
          >
            {item.status ? (
              // A long status word gives way before the title does.
              <span className="flex max-w-1/3 min-w-0 shrink-0">
                <Tag status={item.status.status}>{item.status.word}</Tag>
              </span>
            ) : null}
            {density === "two-line" ? (
              <span className="flex min-w-0 flex-1 flex-col">
                <TruncatedText className="type-body text-text-primary">{item.title}</TruncatedText>
                {item.secondary ? <TruncatedText className="type-caption text-text-secondary">{item.secondary}</TruncatedText> : null}
              </span>
            ) : (
              <span className="flex min-w-0 flex-1 items-baseline gap-2">
                <TruncatedText className="shrink type-body text-text-primary">{item.title}</TruncatedText>
                {item.secondary ? <TruncatedText className="flex-1 type-caption text-text-secondary">{item.secondary}</TruncatedText> : null}
              </span>
            )}
            {item.tags && item.tags.length > 0 ? (
              <span data-slot="list-row-tags" className="flex max-w-1/3 min-w-0 shrink-0 items-center gap-1">
                {item.tags.map((tag) => (
                  <Tag key={tag.word} status={tag.status}>
                    {tag.word}
                  </Tag>
                ))}
              </span>
            ) : null}
            {item.meta ? <span className="shrink-0 type-caption text-text-secondary tabular-nums">{item.meta}</span> : null}
          </li>
        );
      })}
    </ul>
  );
}
