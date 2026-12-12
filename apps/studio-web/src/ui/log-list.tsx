import { CaretDownIcon, CaretRightIcon } from "@phosphor-icons/react";
import { useId, useState } from "react";
import { Button } from "./button.tsx";
import { CodeBlock } from "./code-block.tsx";
import { EmptyState } from "./empty-state.tsx";
import type { EmptyStateProps } from "./empty-state.tsx";
import { ErrorState } from "./error-state.tsx";
import type { ErrorStateProps } from "./error-state.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";
import { Loading, Skeleton } from "./skeleton.tsx";
import { Tag } from "./tag.tsx";
import type { Status } from "./tag.tsx";

// Log list (story 11.8; EXPERIENCE.md Monitor, Logs): stored log lines, newest first. Each line: its time in mono, its
// level as a word in a status tag (colour is never the only signal), chips that act on what the line names (a run, a
// step, a brick, a workspace), the message in mono, and Details, which opens the line's fields and error stack below it.
// It reads nothing from the store: the page passes the lines and what each chip does. Test ids follow the line's id
// (`log-row-<id>`, `log-level-badge-<id>`, `log-message-<id>`, `log-expand-button-<id>`, `log-details-<id>`).

export interface LogListChip {
  /** What the chip shows ("run_7", "step charge"). Mono. */
  label: string;
  /** What a click does, in words, for assistive technology and the tooltip ("Replay run run_7"). */
  action: string;
  onClick: () => void;
  testId?: string;
}

export interface LogListDetail {
  /** Names the block ("Fields", "Error stack"). */
  label: string;
  text: string;
  testId?: string;
}

export interface LogListItem {
  id: string;
  /** The time as shown, and in full for the tooltip. */
  time: string;
  timeTitle?: string;
  level: { status: Status; word: string; value: string };
  message: string;
  chips: LogListChip[];
  /** What Details opens; none, and the line has no Details. */
  details: LogListDetail[];
}

export interface LogListProps {
  /** Names the list for assistive technology and shows above it. */
  label: string;
  items: LogListItem[];
  /** Details' words: shown closed and open. */
  showDetails: string;
  hideDetails: string;
  /** The count beside the label, in words ("3 lines"). */
  count: (count: number) => string;
  loading?: boolean;
  error?: ErrorStateProps;
  empty: EmptyStateProps;
  /** Layout classes only. */
  className?: string;
}

const CHIP_CLASS = cn(
  "inline-flex h-tag-height max-w-full min-w-0 cursor-pointer items-center rounded bg-surface-3 px-2 ring-1 ring-border-2 ring-inset",
  "type-micro font-mono text-text-secondary hover:bg-surface-4 hover:text-text-primary",
  HOVER_MOTION,
  FOCUS_RING,
);

export function LogList({ label, items, showDetails, hideDetails, count, loading = false, error, empty, className }: LogListProps) {
  const labelId = useId();
  const [open, setOpen] = useState<Record<string, boolean>>({});

  let body;
  if (error) {
    body = <ErrorState {...error} className="p-4" />;
  } else if (loading) {
    body = (
      <Loading label={label} className="flex flex-col gap-2 p-3">
        <Skeleton />
        <Skeleton />
        <Skeleton />
      </Loading>
    );
  } else if (items.length === 0) {
    body = <EmptyState {...empty} />;
  } else {
    body = (
      <ul aria-labelledby={labelId} className="flex min-w-0 flex-col">
        {items.map((item) => {
          const expanded = Boolean(open[item.id]);
          const detailsId = `${labelId}-${item.id}-details`;
          return (
            <li
              key={item.id}
              data-slot="log-row"
              data-testid={`log-row-${item.id}`}
              data-level={item.level.value}
              className="flex min-w-0 flex-col gap-2 border-t border-border-1 px-3 py-2"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span title={item.timeTitle} className="shrink-0 type-mono text-text-secondary tabular-nums">
                  {item.time}
                </span>
                <span data-testid={`log-level-badge-${item.id}`} data-level={item.level.value} className="inline-flex shrink-0">
                  <Tag status={item.level.status}>{item.level.word}</Tag>
                </span>
                {item.chips.map((chip) => (
                  <button
                    key={chip.testId ?? chip.label}
                    type="button"
                    title={chip.action}
                    aria-label={chip.action}
                    data-testid={chip.testId}
                    onClick={chip.onClick}
                    className={CHIP_CLASS}
                  >
                    <span className="truncate">{chip.label}</span>
                  </button>
                ))}
                <span className="flex-1" />
                {item.details.length > 0 ? (
                  <Button
                    variant="ghost"
                    size="dense"
                    icon={expanded ? CaretDownIcon : CaretRightIcon}
                    aria-expanded={expanded}
                    aria-controls={expanded ? detailsId : undefined}
                    data-testid={`log-expand-button-${item.id}`}
                    onClick={() => setOpen((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                  >
                    {expanded ? hideDetails : showDetails}
                  </Button>
                ) : null}
              </div>
              <p data-testid={`log-message-${item.id}`} className="min-w-0 type-mono break-words text-text-primary">
                {item.message}
              </p>
              {expanded ? (
                <div id={detailsId} data-testid={`log-details-${item.id}`} className="flex min-w-0 flex-col gap-2">
                  {item.details.map((detail) => (
                    <div key={detail.label} data-testid={detail.testId} className="flex min-w-0 flex-col gap-1">
                      <span className="type-caption text-text-secondary">{detail.label}</span>
                      <CodeBlock label={detail.label} code={detail.text} />
                    </div>
                  ))}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <div data-slot="log-list" className={cn("flex min-w-0 flex-col overflow-clip rounded-md elev-1", className)}>
      <div className="flex min-h-control-height min-w-0 items-center gap-3 px-3 py-2">
        <span id={labelId} className="type-label text-text-primary">
          {label}
        </span>
        {!error && !loading && items.length > 0 ? <span className="type-caption text-text-secondary tabular-nums">{count(items.length)}</span> : null}
      </div>
      {body}
    </div>
  );
}
