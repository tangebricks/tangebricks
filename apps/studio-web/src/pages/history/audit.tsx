import { ArrowDownIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import type { StudioAuditLogEntry } from "../../api.ts";
import { describeError } from "../../copy/errors.ts";
import { AUDIT_MAX, AUDIT_PAGE, useAuditLog } from "../../data/audit.ts";
import { Button } from "../../ui/button.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { absoluteTime, relativeAge } from "../../copy/time.ts";
import { auditActionWords, auditActorName } from "./items.ts";
import { useProjectPeople } from "../../data/people.ts";

// Story 8.7 (EXPERIENCE.md History: the audit log is a tab): every privileged action on the project, newest first, as
// the server's audit endpoint returns it. The endpoint pages by size only, so "Show more" asks it for a larger page
// (50 more, up to the 500 it allows). Each entry says what happened in plain words, who did it and when; the action's
// own name stays beside it in mono, because that is what a builder searches for.

export interface AuditLogTabProps {
  project: string;
  userId: string | null;
  now: number;
}

export function AuditLogTab({ project, userId, now }: AuditLogTabProps) {
  const people = useProjectPeople(project);
  const [limit, setLimit] = useState(AUDIT_PAGE);
  const query = useAuditLog(project, limit);
  // The last page that loaded: a "Show more" that fails keeps it on screen, with the failure under it.
  const [kept, setKept] = useState<StudioAuditLogEntry[] | null>(null);
  useEffect(() => {
    if (query.data) setKept(query.data);
  }, [query.data]);
  const failure = query.isError ? describeError(query.error) : null;
  const moreFailed = failure !== null && kept !== null && kept.length > 0 && limit > AUDIT_PAGE;
  const entries = query.data ?? (moreFailed ? kept : null) ?? [];
  // A full page may have more behind it; the server returns at most AUDIT_MAX.
  const more = entries.length >= limit && limit < AUDIT_MAX;

  const retry = (
    <ErrorState
      sentence={failure?.text ?? ""}
      {...(failure?.details ? { details: failure.details } : {})}
      onRetry={() => void query.refetch()}
      retrying={query.isFetching}
    />
  );

  let body;
  if (failure && !moreFailed) {
    body = <div className="rounded-md elev-sunk px-4 py-6">{retry}</div>;
  } else if (query.isPending && !moreFailed) {
    body = (
      <div className="rounded-md elev-sunk p-1">
        <Loading label="Loading the audit log" className="gap-px">
          {Array.from({ length: 4 }, (_, index) => (
            <Skeleton key={index} shape="row-two-line" className="w-full" />
          ))}
        </Loading>
      </div>
    );
  } else if (entries.length === 0) {
    body = (
      <div className="rounded-md elev-sunk">
        <EmptyState
          title="The audit log records every privileged action on this project."
          body="Deploys, reverts, secret and connection changes and retention changes appear here, with who made them."
          action={{ label: "Refresh the audit log", onClick: () => void query.refetch() }}
        />
      </div>
    );
  } else {
    body = (
      <ul aria-label="Audit log entries" className="flex min-w-0 flex-col gap-px rounded-md elev-sunk p-1">
        {entries.map((entry) => (
          <li key={entry.id} data-testid="history-audit-entry" data-action={entry.action} className="flex min-w-0 items-center gap-3 rounded px-3 py-2">
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="type-body text-text-primary">{auditActionWords(entry.action, entry.metadata?.reason)}</span>
              <span className="type-caption break-words text-text-secondary">
                {auditActorName(entry, userId, people)}
                {" · "}
                <span className="type-mono">{entry.action}</span>
                {entry.targetRef ? (
                  <>
                    {" · "}
                    <span className="type-mono">{entry.targetRef}</span>
                  </>
                ) : null}
              </span>
            </span>
            <time dateTime={entry.ts} title={absoluteTime(entry.ts)} className="shrink-0 type-caption text-text-secondary tabular-nums">
              {relativeAge(entry.ts, now)}
            </time>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section aria-label="Audit log" data-testid="history-audit" className="flex min-w-0 flex-col gap-4">
      <p className="type-body text-text-secondary">Every privileged action on this project, newest first. Entries can't be changed or removed.</p>
      {body}
      {moreFailed ? (
        <div role="alert" data-testid="history-audit-more-error" className="rounded-md elev-sunk px-4 py-3">
          {retry}
        </div>
      ) : more && !failure ? (
        <Button
          data-testid="history-audit-more"
          icon={ArrowDownIcon}
          loading={query.isFetching}
          onClick={() => setLimit((n) => Math.min(AUDIT_MAX, n + AUDIT_PAGE))}
          className="self-start"
        >
          Show more
        </Button>
      ) : null}
    </section>
  );
}
