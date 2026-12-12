import { useSearch } from "@tanstack/react-router";
import { useId, useMemo, useState } from "react";
import { APPROVALS_FAILED } from "../../copy/approvals.ts";
import { describeError } from "../../copy/errors.ts";
import { PHONE_INBOX_COPY } from "../../copy/phone.ts";
import { entryRow } from "../../pages/inbox/items.ts";
import type { InboxEntry, InboxShow } from "../../pages/inbox/items.ts";
import { useStudioStore } from "../../store.ts";
import { Callout } from "../../ui/callout.tsx";
import { ErrorState } from "../../ui/error-state.tsx";
import { Link } from "../../ui/link.tsx";
import type { ListRowItem } from "../../ui/list-row.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { cn } from "../../ui/lib/utils.ts";
import { Tag } from "../../ui/tag.tsx";
import { PhonePushEntry, PhonePushPanel, useProjectOrgId } from "../push-panel.tsx";
import { phoneEntries, usePhoneInbox } from "./use-phone-inbox.ts";

// Story 12.4 (EXPERIENCE.md Responsive & Platform, the phone Inbox): `/p/$project/inbox` at phone width. To review and
// Done (`?show=done`, the desktop Inbox's search), then the items newest first, each a link to its own screen: the plain
// title, the agent and the kind, the server's Risky tag (AD-9; the phone never works risk out), a request's expiry, a
// done item's outcome, and the age. The project socket keeps the listings live. States: loading skeleton rows, the
// suggestions' error with Retry, the approval requests' error (the suggestions stay listed), and an empty tab.

const SKELETON_ROWS = 3;

/** The show search of the Inbox routes (`show=done`), read without a route of its own. */
function useShow(): InboxShow {
  const search = useSearch({ strict: false }) as { show?: unknown };
  return search.show === "done" ? "done" : "pending";
}

export function PhoneInboxList({ project }: { project: string }) {
  const show = useShow();
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const inbox = usePhoneInbox(project, show, null);
  const pending = useMemo(() => phoneEntries(inbox, "pending"), [inbox]);
  const done = useMemo(() => phoneEntries(inbox, "done"), [inbox]);
  const shown = show === "done" ? done : pending;
  const orgId = useProjectOrgId(project);
  const [pushOpen, setPushOpen] = useState(false);
  const pushPanelId = useId();

  return (
    <div data-testid="phone-inbox" data-show={show} className="flex min-w-0 flex-col gap-4 px-4 py-4">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h1 className="type-h2 text-text-primary">{PHONE_INBOX_COPY.title}</h1>
        {/* Story 12.11: push for this phone, in context; it asks the browser only from the panel's Turn on button. */}
        {orgId ? <PhonePushEntry open={pushOpen} controls={pushPanelId} onToggle={() => setPushOpen((open) => !open)} /> : null}
      </div>
      {orgId && pushOpen ? <PhonePushPanel id={pushPanelId} orgId={orgId} testId="phone-inbox-push" onClose={() => setPushOpen(false)} /> : null}
      {inbox.approvalsError ? (
        <div data-testid="phone-inbox-approvals-error">
          <Callout
            variant="danger"
            title={APPROVALS_FAILED}
            details={describeError(inbox.approvalsError).details ?? undefined}
            action={{ label: inbox.retryingApprovals ? "Retrying" : "Retry", onClick: inbox.retryApprovals }}
          >
            Suggested changes are still listed. Approval requests will show once they load.
          </Callout>
        </div>
      ) : null}
      <nav aria-label={PHONE_INBOX_COPY.showLabel} className="flex min-w-0 gap-1 border-b border-border-1">
        <ShowLink project={project} value="pending" current={show} label={PHONE_INBOX_COPY.pending} count={inbox.loaded ? pending.length : undefined} />
        {/* Done's count is known once the full listing is. */}
        <ShowLink
          project={project}
          value="done"
          current={show}
          label={PHONE_INBOX_COPY.done}
          count={inbox.loaded && show === "done" ? done.length : undefined}
        />
      </nav>
      <ItemList project={project} show={show} entries={shown} userId={userId} inbox={inbox} />
    </div>
  );
}

/**
 * To review or Done: links (the route-tree guard allows no buttons in the phone page area), the current one marked with
 * aria-current and the platinum line the tabs use. Switching replaces the history entry, as the desktop Inbox does.
 */
function ShowLink({ project, value, current, label, count }: { project: string; value: InboxShow; current: InboxShow; label: string; count?: number }) {
  const active = value === current;
  return (
    <Link
      to="/p/$project/inbox"
      params={{ project }}
      search={(prev) => ({ ...prev, show: value === "done" ? "done" : undefined })}
      replace
      aria-current={active ? "page" : undefined}
      data-testid={`phone-inbox-show-${value}`}
      className={cn(
        "relative flex h-control-height shrink-0 items-center gap-2 px-3 type-label whitespace-nowrap no-underline hover:no-underline",
        active
          ? "text-text-primary after:absolute after:inset-x-3 after:-bottom-px after:border-b-2 after:border-platinum"
          : "text-text-secondary hover:text-text-primary",
      )}
    >
      {label}
      {count !== undefined ? <span className="type-caption text-text-muted tabular-nums">{count}</span> : null}
    </Link>
  );
}

interface ItemListProps {
  project: string;
  show: InboxShow;
  entries: InboxEntry[];
  userId: string | null;
  inbox: ReturnType<typeof usePhoneInbox>;
}

function ItemList({ project, show, entries, userId, inbox }: ItemListProps) {
  if (inbox.proposalsError) {
    const failure = describeError(inbox.proposalsError);
    return (
      <div data-testid="phone-inbox-error">
        <ErrorState sentence={failure.text} details={failure.details ?? undefined} onRetry={inbox.retryProposals} retrying={inbox.retryingProposals} />
      </div>
    );
  }
  if (inbox.loading) {
    return (
      <Loading label={PHONE_INBOX_COPY.loading}>
        {Array.from({ length: SKELETON_ROWS }, (_, i) => (
          <Skeleton key={i} shape="row-two-line" className="w-full" />
        ))}
      </Loading>
    );
  }
  if (entries.length === 0) {
    return (
      <div data-testid="phone-inbox-empty" className="flex min-w-0 flex-col gap-1 rounded-md elev-sunk px-4 py-6">
        <p className="type-label text-text-primary">{show === "done" ? PHONE_INBOX_COPY.emptyDoneTitle : PHONE_INBOX_COPY.emptyPendingTitle}</p>
        <p className="type-body text-text-secondary">{show === "done" ? PHONE_INBOX_COPY.emptyDoneBody : PHONE_INBOX_COPY.emptyPendingBody}</p>
      </div>
    );
  }
  return (
    <ul
      aria-label={show === "done" ? PHONE_INBOX_COPY.doneList : PHONE_INBOX_COPY.pendingList}
      data-testid="phone-inbox-list"
      className="flex min-w-0 flex-col"
    >
      {entries.map((entry) => (
        <li key={entry.id} className="min-w-0 border-b border-border-1 last:border-b-0">
          <ItemRow project={project} entry={entry} row={entryRow(entry, userId, inbox.now)} />
        </li>
      ))}
    </ul>
  );
}

function ItemRow({ project, entry, row }: { project: string; entry: InboxEntry; row: ListRowItem }) {
  const tags = [...(row.status ? [row.status] : []), ...(row.tags ?? [])];
  return (
    <Link
      to="/p/$project/inbox/$itemId"
      params={{ project, itemId: entry.id }}
      search={(prev) => prev}
      data-testid="phone-inbox-row"
      data-item-id={entry.id}
      data-kind={entry.kind}
      className="flex min-w-0 flex-col gap-1 py-3 no-underline hover:no-underline"
    >
      <span className="flex min-w-0 items-start justify-between gap-3">
        <span data-testid="phone-inbox-row-title" className="min-w-0 type-label break-words text-text-primary">
          {row.title}
        </span>
        {row.meta ? (
          <time dateTime={entry.createdAt} className="shrink-0 type-caption text-text-secondary tabular-nums">
            {row.meta}
          </time>
        ) : null}
      </span>
      {row.secondary ? <span className="min-w-0 type-caption break-words text-text-secondary">{row.secondary}</span> : null}
      {tags.length > 0 ? (
        <span data-testid="phone-inbox-row-tags" className="flex min-w-0 flex-wrap gap-1">
          {tags.map((tag) => (
            <Tag key={tag.word} status={tag.status}>
              {tag.word}
            </Tag>
          ))}
        </span>
      ) : null}
    </Link>
  );
}
