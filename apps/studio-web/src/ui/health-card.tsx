import { useId } from "react";
import { cn } from "./lib/utils.ts";
import { Loading, Skeleton } from "./skeleton.tsx";
import { Tag } from "./tag.tsx";
import type { Status } from "./tag.tsx";

// Health card (EXPERIENCE.md Monitor, State Patterns; story 11.6). One measure of an environment's health on the Monitor
// page: its plain name with the technical term beside it in mono, the value in large mono with its unit, a line of
// detail, and, where the measure has one, a status tag (a dot and a word, so colour is never alone). An e1 panel with no
// click target: it reports, it does not lead anywhere. It reads nothing from the store; the page passes the face.

export interface HealthCardProps {
  /** The plain name ("Server errors"). */
  title: string;
  /** The technical term, shown second in mono ("5xx", "p95", "D1"). */
  term?: string;
  /** The value, formatted ("1,284"). */
  value: string;
  /** What a screen reader hears instead of the value, when the value is a sign ("—" for "Unknown"). */
  valueLabel?: string;
  /** The value's unit ("ms"). */
  unit?: string;
  /** One line of detail under the value ("3.2% of requests"). */
  detail?: string;
  /** The measure's state, when it has one; the word is required. */
  status?: { status: Status; word: string };
  /** True when there is nothing to measure yet: the value is muted. */
  quiet?: boolean;
  /** Skeletons in the card's own layout while its data loads; a plain message is added after 10s. */
  loading?: boolean;
  testId?: string;
  valueTestId?: string;
  /** Layout classes only. */
  className?: string;
}

export function HealthCard({
  title,
  term,
  value,
  valueLabel,
  unit,
  detail,
  status,
  quiet = false,
  loading = false,
  testId,
  valueTestId,
  className,
}: HealthCardProps) {
  const titleId = useId();

  if (loading) {
    return (
      <div data-slot="health-card" data-testid={testId} data-loading className={cn("min-w-0 rounded-md p-4 elev-1", className)}>
        <Loading label={`Loading ${title}`}>
          <Skeleton className="w-1/2" />
          <Skeleton shape="title" className="w-1/3" />
          <Skeleton className="w-3/4" />
        </Loading>
      </div>
    );
  }

  return (
    <section
      aria-labelledby={titleId}
      data-slot="health-card"
      data-testid={testId}
      data-status={status?.status}
      className={cn("flex min-w-0 flex-col gap-2 rounded-md p-4 elev-1", className)}
    >
      <div className="flex min-w-0 items-center justify-between gap-3">
        <h3 id={titleId} className="flex min-w-0 items-baseline gap-2 type-label text-text-primary">
          <span className="truncate">{title}</span>
          {term ? <span className="shrink-0 type-mono text-text-muted">{term}</span> : null}
        </h3>
        {status ? <Tag status={status.status}>{status.word}</Tag> : null}
      </div>
      <p className="flex min-w-0 items-baseline gap-1.5">
        <span data-testid={valueTestId} className={cn("type-mono-stat tabular-nums", quiet ? "text-text-muted" : "text-text-primary")}>
          {valueLabel ? (
            <>
              <span aria-hidden="true">{value}</span>
              <span className="sr-only">{valueLabel}</span>
            </>
          ) : (
            value
          )}
        </span>
        {unit ? <span className="type-caption text-text-secondary">{unit}</span> : null}
      </p>
      {detail ? <p className="type-caption text-text-secondary">{detail}</p> : null}
    </section>
  );
}
