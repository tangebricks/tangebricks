import { GitDiffIcon } from "@phosphor-icons/react";
import { useId } from "react";
import { Button } from "./button.tsx";
import { cn } from "./lib/utils.ts";

// Conflict card (EXPERIENCE.md State Patterns: Conflict; story 9.3). A save whose base is stale and overlaps someone
// else's change is not rebased: the card shows both versions of each field that differs, yours and the latest, and
// asks which to keep. "Keep mine" writes your version over the latest; "Use latest" drops your edits. The card is
// presentational: the page passes the rows and the actions, and the words (AD-10). A viewer sees the actions disabled
// with the reason. While one of the actions is in flight, both buttons are busy.

interface ConflictRow {
  /** The field's plain label ("Condition"). */
  label: string;
  /** Your value, as text; nothing shows the empty word. */
  mine?: string;
  /** The latest value, as text. */
  latest?: string;
}

export interface ConflictCardProps {
  /** One sentence: who changed it ("Claude Code changed this step while you were editing it."). */
  title: string;
  /** What the choice does, in a sentence. */
  body: string;
  rows: ConflictRow[];
  /** The column headings and the empty word. */
  labels: { setting: string; mine: string; latest: string; empty: string };
  keepMineLabel: string;
  useLatestLabel: string;
  onKeepMine: () => void;
  onUseLatest: () => void;
  /** An action is in flight. */
  busy?: boolean;
  /** Why the actions are not available (a viewer). */
  disabledReason?: string;
  /** Layout classes only. */
  className?: string;
}

export function ConflictCard({
  title,
  body,
  rows,
  labels,
  keepMineLabel,
  useLatestLabel,
  onKeepMine,
  onUseLatest,
  busy = false,
  disabledReason,
  className,
}: ConflictCardProps) {
  const titleId = useId();
  const disabled = Boolean(disabledReason);
  const value = (text: string | undefined) =>
    text === undefined || text === "" ? <span className="text-text-muted">{labels.empty}</span> : <span className="break-all">{text}</span>;
  return (
    <section
      role="alert"
      aria-labelledby={titleId}
      data-slot="conflict-card"
      className={cn("flex min-w-0 flex-col gap-3 rounded-md bg-status-warn/8 p-3 ring-1 ring-border-2 ring-inset", className)}
    >
      <div className="flex min-w-0 items-start gap-3">
        <GitDiffIcon size={20} aria-hidden="true" className="shrink-0 text-status-warn" />
        <div className="flex min-w-0 flex-col gap-1">
          <p id={titleId} className="type-label text-text-primary">
            {title}
          </p>
          <p className="type-body text-text-secondary">{body}</p>
        </div>
      </div>
      {rows.length > 0 ? (
        <table data-slot="conflict-rows" className="w-full table-fixed border-collapse type-caption">
          <thead>
            <tr className="text-left text-text-muted">
              <th scope="col" className="w-1/4 pr-2 pb-1 font-normal">
                {labels.setting}
              </th>
              <th scope="col" className="pr-2 pb-1 font-normal">
                {labels.mine}
              </th>
              <th scope="col" className="pb-1 font-normal">
                {labels.latest}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label} data-slot="conflict-row" className="border-t border-border-1 align-top">
                <th scope="row" className="py-1.5 pr-2 text-left font-normal text-text-secondary">
                  {row.label}
                </th>
                <td className="py-1.5 pr-2 type-mono text-text-primary">{value(row.mine)}</td>
                <td className="py-1.5 type-mono text-text-primary">{value(row.latest)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="dense"
          variant="primary"
          loading={busy}
          disabled={disabled}
          disabledReason={disabledReason ?? ""}
          onClick={disabled ? undefined : onKeepMine}
        >
          {keepMineLabel}
        </Button>
        <Button size="dense" loading={busy} disabled={disabled} disabledReason={disabledReason ?? ""} onClick={disabled ? undefined : onUseLatest}>
          {useLatestLabel}
        </Button>
      </div>
    </section>
  );
}
