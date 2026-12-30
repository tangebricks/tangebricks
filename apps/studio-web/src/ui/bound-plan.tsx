import { useId } from "react";
import { CodeBlock } from "./code-block.tsx";
import { cn } from "./lib/utils.ts";
import { Tag } from "./tag.tsx";

// Bound plan (story 8.5; EXPERIENCE.md Inbox, approval-request detail; Deploys, deploy plan sheet): the exact plan an
// approval is bound to, read-only. Like a Terraform plan: what it creates, changes and removes, then the SQL it runs,
// each under a plain heading ("Creates", "Changes", "Removes", "SQL") with its count. A sunk facts strip on top holds
// what the plan is for (environment, revision, build). Nothing here is worked out again: the caller hands over what
// was recorded, and a section the record does not hold says so instead of claiming "nothing". Each migration's SQL is
// a code block, which scrolls on its own and is one tab stop, so a keyboard reaches every line. The colour of a change
// marker only repeats its symbol, and a migration that can delete data says so in words. epic-studio-ship-pages
// reuses this in the deploy plan sheet.

/** One thing the plan creates, changes or removes. */
export interface BoundPlanItem {
  /** What kind of thing it is, in plain words ("Data table", "Public file"). */
  kind: string;
  /** Its name or path, as the server recorded it. */
  name: string;
  /** More about it ("2.1 KB", "calls api.example.com"). */
  detail?: string;
}

/** One migration the plan runs. */
export interface BoundPlanMigration {
  name: string;
  /** The SQL as recorded; null when only its fingerprint was recorded. */
  sql: string | null;
  /** A line about it ("118 bytes · sha256 3f2a9c…"). */
  meta?: string;
  /** It can delete data. */
  destructive: boolean;
}

export interface BoundPlanProps {
  /** Names the plan for screen readers ("Plan this approval is bound to"). */
  label: string;
  /** What the plan is for, in a sunk strip on top. */
  facts?: ReadonlyArray<{ label: string; value: string }>;
  /** Null: the record holds no list (the section says `notRecorded`). Empty: nothing. */
  creates: readonly BoundPlanItem[] | null;
  changes: readonly BoundPlanItem[] | null;
  removes: readonly BoundPlanItem[] | null;
  sql: readonly BoundPlanMigration[] | null;
  /** What a section the record does not hold says. */
  notRecorded?: string;
  /** What an empty section says. */
  nothing?: string;
  /** What a migration whose SQL text was not recorded says. */
  sqlNotStored?: string;
  /** The section headings' level (3 under a page's h2). */
  headingLevel?: 3 | 4;
  /** Layout classes only. */
  className?: string;
}

const MARKER = {
  creates: { symbol: "+", word: "Creates", color: "text-status-ok" },
  changes: { symbol: "~", word: "Changes", color: "text-status-warn" },
  removes: { symbol: "−", word: "Removes", color: "text-status-danger" },
} as const;

type Part = keyof typeof MARKER;

function Heading({ level, id, title, count }: { level: 3 | 4; id: string; title: string; count: number | null }) {
  const H = level === 3 ? "h3" : "h4";
  return (
    <H id={id} className="flex items-baseline gap-2 type-label text-text-primary">
      {title}
      {count !== null ? <span className="text-text-secondary tabular-nums">{count}</span> : null}
    </H>
  );
}

function Missing({ text }: { text: string }) {
  return <p className="rounded-md elev-sunk px-4 py-3 type-body text-text-secondary">{text}</p>;
}

function ItemsSection({
  part,
  items,
  level,
  notRecorded,
  nothing,
}: {
  part: Part;
  items: readonly BoundPlanItem[] | null;
  level: 3 | 4;
  notRecorded: string;
  nothing: string;
}) {
  const id = useId();
  const marker = MARKER[part];
  return (
    <section aria-labelledby={id} data-slot="bound-plan-section" data-part={part} className="flex min-w-0 flex-col gap-2">
      <Heading level={level} id={id} title={marker.word} count={items ? items.length : null} />
      {items === null ? (
        <Missing text={notRecorded} />
      ) : items.length === 0 ? (
        <Missing text={nothing} />
      ) : (
        <ul className="flex min-w-0 flex-col rounded-md elev-sunk py-1">
          {items.map((item, index) => (
            <li key={`${item.kind}:${item.name}:${index}`} data-slot="bound-plan-item" className="flex min-w-0 items-baseline gap-2 px-4 py-1.5 type-body">
              <span aria-hidden="true" className={cn("w-4 shrink-0 type-mono", marker.color)}>
                {marker.symbol}
              </span>
              <span className="shrink-0 text-text-secondary">{item.kind}</span>
              <span className="min-w-0 type-mono break-all text-text-primary">{item.name}</span>
              {item.detail ? <span className="min-w-0 break-words text-text-secondary tabular-nums">{item.detail}</span> : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function SqlSection({
  migrations,
  level,
  notRecorded,
  nothing,
  sqlNotStored,
}: {
  migrations: readonly BoundPlanMigration[] | null;
  level: 3 | 4;
  notRecorded: string;
  nothing: string;
  sqlNotStored: string;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} data-slot="bound-plan-section" data-part="sql" className="flex min-w-0 flex-col gap-2">
      <Heading level={level} id={id} title="SQL" count={migrations ? migrations.length : null} />
      {migrations === null ? (
        <Missing text={notRecorded} />
      ) : migrations.length === 0 ? (
        <Missing text={nothing} />
      ) : (
        <ul className="flex min-w-0 flex-col gap-3">
          {migrations.map((m) => (
            <li key={m.name} data-slot="bound-plan-migration" data-destructive={m.destructive ? "" : undefined} className="flex min-w-0 flex-col gap-2">
              <p className="flex min-w-0 flex-wrap items-center gap-2 type-body">
                <span className="min-w-0 type-mono break-all text-text-primary">{m.name}</span>
                {m.meta ? <span className="text-text-secondary tabular-nums">{m.meta}</span> : null}
                {m.destructive ? <Tag status="danger">Can delete data</Tag> : null}
              </p>
              {m.sql !== null ? <CodeBlock label={`SQL of ${m.name}`} code={m.sql} /> : <Missing text={sqlNotStored} />}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export interface PlanCountsProps {
  /** Names the strip for screen readers ("What this deploy changes"). */
  label: string;
  creates: number;
  changes: number;
  removes: number;
  /** Layout classes only. */
  className?: string;
}

/**
 * Story 11.3 (EXPERIENCE.md Deploys, deploy plan sheet 1): the plan's create, change and remove counts in a sunk strip,
 * each a word and a number beside its marker, read before the checks and the list itself.
 */
export function PlanCounts({ label, creates, changes, removes, className }: PlanCountsProps) {
  const counts: Array<{ part: Part; word: string; count: number }> = [
    { part: "creates", word: "Will create", count: creates },
    { part: "changes", word: "Will change", count: changes },
    { part: "removes", word: "Will remove", count: removes },
  ];
  return (
    <dl aria-label={label} data-slot="plan-counts" className={cn("grid min-w-0 grid-cols-3 gap-x-6 rounded-md elev-sunk px-4 py-3", className)}>
      {counts.map(({ part, word, count }) => (
        <div key={part} data-part={part} className="flex min-w-0 flex-col gap-1">
          <dt className="type-caption text-text-secondary">{word}</dt>
          <dd className="flex items-baseline gap-2 type-h2 text-text-primary tabular-nums">
            <span aria-hidden="true" className={cn("type-mono", MARKER[part].color)}>
              {MARKER[part].symbol}
            </span>
            {count}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function BoundPlan({
  label,
  facts,
  creates,
  changes,
  removes,
  sql,
  notRecorded = "Not recorded.",
  nothing = "Nothing.",
  sqlNotStored = "Only this migration's fingerprint was recorded, not its text.",
  headingLevel = 3,
  className,
}: BoundPlanProps) {
  return (
    <section aria-label={label} data-slot="bound-plan" className={cn("flex min-w-0 flex-col gap-4", className)}>
      {facts && facts.length > 0 ? (
        <dl data-slot="bound-plan-facts" className="grid min-w-0 grid-cols-2 gap-x-6 gap-y-3 rounded-md elev-sunk px-4 py-3 type-body">
          {facts.map((fact) => (
            <div key={fact.label} className="flex min-w-0 flex-col gap-1">
              <dt className="type-caption text-text-secondary">{fact.label}</dt>
              <dd className="break-words text-text-primary tabular-nums">{fact.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      <ItemsSection part="creates" items={creates} level={headingLevel} notRecorded={notRecorded} nothing={nothing} />
      <ItemsSection part="changes" items={changes} level={headingLevel} notRecorded={notRecorded} nothing={nothing} />
      <ItemsSection part="removes" items={removes} level={headingLevel} notRecorded={notRecorded} nothing={nothing} />
      <SqlSection migrations={sql} level={headingLevel} notRecorded={notRecorded} nothing={nothing} sqlNotStored={sqlNotStored} />
    </section>
  );
}
