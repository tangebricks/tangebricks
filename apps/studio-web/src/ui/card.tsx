import type { Icon } from "@phosphor-icons/react";
import { useId, useState } from "react";
import type { ReactNode } from "react";
import { Button } from "./button.tsx";
import { useTruncated } from "./lib/hooks.ts";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";
import { Loading, Skeleton } from "./skeleton.tsx";
import { Tooltip } from "./tooltip.tsx";

// Card (component-specs 9; DESIGN.md Components: Panel / card, Elevation): a summary that leads somewhere (template
// cards, environment cards). An e1 panel, 6px radius, a hairline ring and no shadow, with no icon-on-top layout. The
// whole card is one click target (an invisible button over the card, named by the title) plus at most one explicit
// action above it. Hover brightens the light (e2), never lifts. Its detail sits in a sunk well: raised holds sunk.
// A disabled card (story 8.9) keeps its tab stop, marked aria-disabled, and says why in a line of text inside it.

export interface CardProps {
  /** One line; a long title is cut off with the full text in a tooltip, unless `wrapTitle`. */
  title: string;
  /** Story 13.7: the title wraps onto more lines instead of being cut (a template's name is read in full). */
  wrapTitle?: boolean;
  description?: string;
  /** A status beside the title (a Tag). */
  meta?: ReactNode;
  /** Detail in a sunk well under the description (brick chips, a facts strip). */
  children?: ReactNode;
  /** The whole-card click: opens what the card summarises. */
  onOpen?: () => void;
  /** The one explicit action ("Use template"), placed above the card's click target. */
  action?: { label: string; icon?: Icon; onClick: () => void };
  /**
   * Disables the card's click and its action, and shows why as text in the card (a viewer, a change in flight). The
   * card stays focusable, so the reason is read with it.
   */
  disabledReason?: string | null;
  /** Skeletons in the card's own layout while its data loads; a plain message is added after 10s. */
  loading?: boolean;
  /** When the slow-loading message appears; 10s by default. */
  slowAfterMs?: number;
  /** The title's heading level, to fit the page's outline; 3 by default. */
  headingLevel?: 2 | 3 | 4;
  /** Layout classes only. */
  className?: string;
}

export function Card({
  title,
  description,
  meta,
  children,
  onOpen,
  action,
  disabledReason,
  loading = false,
  slowAfterMs,
  headingLevel = 3,
  wrapTitle = false,
  className,
}: CardProps) {
  const titleId = useId();
  const descriptionId = useId();
  const reasonId = useId();
  const disabled = Boolean(disabledReason);
  const open = onOpen && !disabled ? onOpen : undefined;
  const describedBy = [description ? descriptionId : null, disabled ? reasonId : null].filter(Boolean).join(" ") || undefined;
  const [titleElement, setTitleElement] = useState<HTMLSpanElement | null>(null);
  const truncated = useTruncated(titleElement, title);

  if (loading) {
    return (
      <div data-slot="card" data-loading className={cn("min-w-0 rounded-md p-4 elev-1", className)}>
        <Loading label={`Loading ${title}`} slowAfterMs={slowAfterMs}>
          <Skeleton shape="title" className="w-1/2" />
          <Skeleton className="w-3/4" />
          <Skeleton shape="control" className="w-full" />
        </Loading>
      </div>
    );
  }

  const Heading = `h${headingLevel}` as const;
  return (
    <div
      data-slot="card"
      data-interactive={onOpen ? "" : undefined}
      data-disabled={onOpen && disabled ? "" : undefined}
      className={cn("relative flex min-w-0 flex-col gap-3 rounded-md p-4 elev-1", open && cn("hover:elev-2", HOVER_MOTION), className)}
    >
      {onOpen ? (
        <Tooltip content={title} disabled={!truncated}>
          <button
            type="button"
            data-slot="card-open"
            aria-labelledby={titleId}
            aria-describedby={describedBy}
            aria-disabled={disabled || undefined}
            onClick={open}
            className={cn("absolute inset-0 rounded-md", open ? "cursor-pointer" : "cursor-not-allowed", FOCUS_RING)}
          />
        </Tooltip>
      ) : null}
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <Heading id={titleId} className="min-w-0 type-h2 text-text-primary">
            {/* The span holds the single line: a heading's balanced wrap would otherwise undo the ellipsis. */}
            <span ref={setTitleElement} className={wrapTitle ? "block break-words" : "block truncate"}>
              {title}
            </span>
          </Heading>
          {description ? (
            <p id={descriptionId} className="type-body text-text-secondary">
              {description}
            </p>
          ) : null}
        </div>
        {meta ? (
          // Above the card's click target, like the action, so a cut-off tag still shows its tooltip on hover. A click
          // on it still opens the card; it is not a second target (no role, no tab stop).
          <div data-slot="card-meta" onClick={open} className={cn("relative z-10 flex shrink-0 items-center", open && "cursor-pointer")}>
            {meta}
          </div>
        ) : null}
      </div>
      {children ? <div className="min-w-0 rounded elev-sunk p-2">{children}</div> : null}
      {disabled ? (
        <p id={reasonId} data-slot="card-disabled-reason" className="type-caption text-text-secondary">
          {disabledReason}
        </p>
      ) : null}
      {action ? (
        <Button
          size="dense"
          icon={action.icon}
          onClick={action.onClick}
          disabled={disabled}
          disabledReason={disabledReason ?? ""}
          className="relative z-10 self-start"
        >
          {action.label}
        </Button>
      ) : null}
    </div>
  );
}
