import type { Icon } from "@phosphor-icons/react";
import { RobotIcon, UserIcon } from "@phosphor-icons/react";
import { useId } from "react";
import { BRICK_CARD_COPY } from "../copy/bricks.ts";
import { Button } from "./button.tsx";
import { FOCUS_RING, HOVER_MOTION, cn } from "./lib/utils.ts";
import { StatusDot, Tag } from "./tag.tsx";
import type { Status } from "./tag.tsx";

// Brick card (component-specs 9; EXPERIENCE.md Bricks; story 10.1). A brick in the Bricks page's grid: its icon tile
// and name, a one-line summary, its state as a dot and a word (On, Needs setup, Off), and its version (in mono) or, for
// a brick that is not production-ready, its maturity as a tag. The whole card is one click target (an invisible button
// over the card, named by the brick's name) plus at most one explicit action above it ("Turn on"). The selected brick
// is lit (the elev-lit token: a platinum ring and halo). Review mode adds an added, changed or removed marker; after a
// recent change the author shows. It reads nothing from the store; the page passes the face and the callbacks.

/** A brick's state in this project. */
export type BrickCardState = "on" | "needs-setup" | "off";

/** A brick's maturity, when it is not production-ready (production shows the version instead). */
export type BrickCardMaturity = "beta" | "experimental" | "unverified";

/** A review marker (a suggested change previewed on the page). */
export type BrickCardReviewMark = "added" | "changed" | "removed";

const STATE: Record<BrickCardState, Status> = { on: "ok", "needs-setup": "warn", off: "neutral" };
const MATURITY: Record<BrickCardMaturity, Status> = { beta: "info", experimental: "warn", unverified: "neutral" };
const REVIEW: Record<BrickCardReviewMark, Status> = { added: "ok", changed: "warn", removed: "danger" };

export interface BrickCardProps {
  name: string;
  /** One line on what the brick does. */
  summary?: string;
  icon: Icon;
  /** Absent for a card with no state of its own (an app, an imported API). */
  state?: BrickCardState;
  /** The version, shown in mono when there is no maturity tag. */
  version?: string;
  /** Shown as a tag instead of the version, for a brick that is not production-ready. */
  maturity?: BrickCardMaturity | null;
  /** A tag of the card's own in place of the state and version (an imported API's "Imported"). */
  tag?: string;
  /** Facts in a sunk well under the summary (an imported API's host and operations). */
  facts?: Array<{ label: string; value: string }>;
  review?: BrickCardReviewMark | null;
  /** Who made the recent change the card points out. */
  author?: { label: string; agent: boolean };
  /** A recent change is pointed out (the author shows). */
  highlighted?: boolean;
  /** The selected brick: lit. */
  selected?: boolean;
  /** The whole-card click: selects the brick. Absent for a card that opens nothing. */
  onOpen?: () => void;
  /** The one explicit action ("Turn on"), above the card's click target. */
  action?: { label: string; icon?: Icon; onClick: () => void; disabledReason?: string | null; testId?: string };
  /** A line of text under the summary (why an app can't be turned on here). */
  note?: string;
  testId?: string;
  /** The test id of the version or maturity. */
  metaTestId?: string;
  /** The test id of the review marker. */
  reviewTestId?: string;
  /** The test id of the author line. */
  authorTestId?: string;
  /** Layout classes only. */
  className?: string;
}

export function BrickCard({
  name,
  summary,
  icon: IconComponent,
  state,
  version,
  maturity = null,
  tag,
  facts,
  review = null,
  author,
  highlighted = false,
  selected = false,
  onOpen,
  action,
  note,
  testId,
  metaTestId,
  reviewTestId,
  authorTestId,
  className,
}: BrickCardProps) {
  const nameId = useId();
  const summaryId = useId();
  const actionDisabledReason = action?.disabledReason ?? null;

  return (
    <div
      data-slot="brick-card"
      data-testid={testId}
      data-selected={selected ? "true" : "false"}
      data-state={state}
      data-highlighted={highlighted ? "true" : "false"}
      data-diff-status={review ?? undefined}
      onClick={onOpen}
      className={cn(
        "relative flex h-full min-w-0 flex-col gap-2 rounded-md p-4",
        selected ? "elev-lit" : "elev-1",
        onOpen && !selected && "cursor-pointer hover:elev-2",
        HOVER_MOTION,
        className,
      )}
    >
      {onOpen ? (
        <button
          type="button"
          data-slot="brick-card-open"
          aria-labelledby={nameId}
          aria-describedby={summary ? summaryId : undefined}
          aria-current={selected ? "true" : undefined}
          onClick={(e) => {
            e.stopPropagation();
            onOpen();
          }}
          className={cn("absolute inset-0 cursor-pointer rounded-md", FOCUS_RING)}
        />
      ) : null}

      <div className="flex min-w-0 items-center gap-2.5">
        <span
          aria-hidden="true"
          className={cn(
            "flex size-8 shrink-0 items-center justify-center rounded ring-1",
            selected ? "bg-surface-4 text-text-primary ring-border-4" : "raised text-text-secondary ring-border-2",
          )}
        >
          <IconComponent size={16} />
        </span>
        <h3 id={nameId} className={cn("min-w-0 flex-1 truncate type-label text-text-primary", review === "removed" && "line-through")} title={name}>
          {name}
        </h3>
        {review ? (
          <span data-testid={reviewTestId} className="inline-flex shrink-0 items-center gap-1.5 type-micro text-text-secondary">
            <StatusDot status={REVIEW[review]} />
            {BRICK_CARD_COPY.review[review]}
          </span>
        ) : null}
      </div>

      {summary ? (
        <p id={summaryId} className="line-clamp-2 type-body text-text-secondary">
          {summary}
        </p>
      ) : null}

      {facts && facts.length > 0 ? (
        <dl className="flex min-w-0 flex-col gap-0.5 rounded elev-sunk px-2 py-1.5 type-caption">
          {facts.map((fact) => (
            <div key={fact.label} className="flex min-w-0 items-baseline gap-3">
              <dt className="shrink-0 text-text-muted">{fact.label}</dt>
              <dd className="min-w-0 truncate type-mono text-text-secondary" title={fact.value}>
                {fact.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      {note ? <p className="type-caption text-text-secondary">{note}</p> : null}

      {author ? (
        <div data-testid={authorTestId} className="flex min-w-0 items-center gap-1 type-micro text-text-secondary">
          {author.agent ? (
            <RobotIcon size={12} aria-hidden="true" className="shrink-0 text-status-info" />
          ) : (
            <UserIcon size={12} aria-hidden="true" className="shrink-0" />
          )}
          <span className="truncate">{author.label}</span>
        </div>
      ) : null}

      <div className="mt-auto flex min-w-0 items-center gap-2 pt-1">
        {state ? (
          <span data-slot="brick-state" className="inline-flex shrink-0 items-center gap-1.5 type-caption text-text-secondary">
            <StatusDot status={STATE[state]} />
            {BRICK_CARD_COPY.state[state]}
          </span>
        ) : null}
        <span className="flex-1" />
        {tag ? (
          <span data-testid={metaTestId} className="inline-flex">
            <Tag status="info">{tag}</Tag>
          </span>
        ) : maturity ? (
          <span data-testid={metaTestId} className="inline-flex">
            <Tag status={MATURITY[maturity]}>{BRICK_CARD_COPY.maturity[maturity]}</Tag>
          </span>
        ) : version ? (
          <span data-testid={metaTestId} className="type-mono text-text-muted tabular-nums">
            {BRICK_CARD_COPY.version(version)}
          </span>
        ) : null}
      </div>

      {action ? (
        <span className="relative z-10 flex self-start" onClick={(e) => e.stopPropagation()}>
          <Button
            size="dense"
            icon={action.icon}
            onClick={action.onClick}
            data-testid={action.testId}
            disabled={Boolean(actionDisabledReason)}
            disabledReason={actionDisabledReason ?? ""}
          >
            {action.label}
          </Button>
        </span>
      ) : null}
    </div>
  );
}
