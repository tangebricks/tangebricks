import { DesktopIcon } from "@phosphor-icons/react";
import { summarizeDiff } from "@tangebricks/blueprint";
import { useId, useMemo } from "react";
import type { ReactNode } from "react";
import { describeError } from "../../copy/errors.ts";
import { PHONE_HISTORY_COPY as COPY } from "../../copy/phone-history.ts";
import { useRevisionDiff } from "../../data/revisions.ts";
import type { TimelineChange, TimelineDeploy } from "../../data/timeline.ts";
import { absoluteTime, authorName, changeCredit, changeTitle, deployOutcome, deployTitle, envWords, relativeAge } from "../../pages/_shared/history-items.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { Link } from "../../ui/link.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";
import { usePageLink } from "../open-on-desktop.tsx";
import type { People } from "../../data/people.ts";

// Story 12.9 (EXPERIENCE.md History; AD-12): a change or a deploy on the phone, each as its own screen. A change says who
// made it and when, and what it changed in plain words (the plain summary of its diff and its changed items). Where the
// desktop page offers Undo, Revert to this or Compare, the phone says to open the revision on a computer and shows its
// link. A deploy says where it went and how it ended, and links to its revision. Nothing here changes anything; the one
// control is Retry after a failed read (a refetch, marked for the phone route guard).

/** The phone's Retry: a refetch, which the route guard allows. */
export const RETRY = { "data-phone-action": "retry" } as const;

function Meta({ children }: { children: ReactNode }) {
  return <p className="type-caption text-text-secondary">{children}</p>;
}

function When({ at, now }: { at: string; now: number }) {
  return (
    <time dateTime={at} title={absoluteTime(at)} className="tabular-nums">
      {relativeAge(at, now)}
    </time>
  );
}

/** The plain summary of what a revision changed, with its loading and error states. */
function WhatChanged({ project, from, to }: { project: string; from: number; to: number }) {
  const diff = useRevisionDiff(project, from, to);
  const summary = useMemo(() => (diff.data ? summarizeDiff(diff.data.diff) : null), [diff.data]);
  if (diff.isError) {
    const details = describeError(diff.error).details;
    return (
      <ErrorState
        sentence={COPY.changedError}
        onRetry={() => void diff.refetch()}
        retrying={diff.isFetching}
        retryData={RETRY}
        {...(details ? { details } : {})}
      />
    );
  }
  if (!summary) {
    return (
      <Loading label={COPY.changedLoading}>
        <Skeleton className="w-2/3" />
        <Skeleton className="w-1/2" />
      </Loading>
    );
  }
  return (
    <div data-testid="phone-history-diff" className="flex min-w-0 flex-col gap-2">
      <p className="type-body text-text-primary">{summary.sentence}.</p>
      {summary.details.length > 0 ? (
        <ul aria-label={COPY.changed} className="flex min-w-0 flex-col gap-px rounded-md elev-sunk p-1">
          {summary.details.map((line) => (
            <li key={line} className="min-w-0 rounded px-3 py-2 type-body break-words text-text-secondary">
              {line}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** Where the desktop page has Undo, Revert to this and Compare: the revision's link, to open on a computer. */
function OnDesktop({ latest }: { latest: boolean }) {
  const link = usePageLink();
  const id = useId();
  return (
    <section aria-labelledby={id} data-testid="phone-history-on-desktop" className="flex min-w-0 flex-col gap-2 rounded-md elev-sunk px-3 py-3">
      <h2 id={id} className="flex items-center gap-2 type-label text-text-primary">
        <DesktopIcon size={16} aria-hidden="true" className="shrink-0 text-text-muted" />
        {COPY.desktop.title}
      </h2>
      <p className="type-body text-text-secondary">{latest ? COPY.desktop.undo : COPY.desktop.revert}</p>
      <p aria-label={COPY.desktop.linkLabel} className="min-w-0 rounded px-2 py-1 type-mono break-all text-text-primary select-all">
        {link}
      </p>
    </section>
  );
}

/** The back link: History, with the filters the person came from. */
function BackLink({ project, search }: { project: string; search: HistoryFilters }) {
  return (
    <Link to="/p/$project/history" params={{ project }} search={search} data-testid="phone-history-back" className="w-fit type-body">
      {COPY.back}
    </Link>
  );
}

export interface HistoryFilters {
  author?: string;
  type?: "changes" | "deploys";
  since?: "24h" | "7d" | "30d";
}

export function RevisionScreen({
  project,
  change,
  latest,
  search,
  userId,
  people,
  now,
}: {
  project: string;
  change: TimelineChange;
  latest: boolean;
  search: HistoryFilters;
  userId: string | null;
  people?: People;
  now: number;
}) {
  const headingId = useId();
  return (
    <article aria-labelledby={headingId} data-testid="phone-history-revision" data-revision={change.revision} className="flex min-w-0 flex-col gap-5 px-4 py-4">
      <BackLink project={project} search={search} />
      <header className="flex min-w-0 flex-col gap-2">
        <Meta>
          <span data-testid="phone-history-credit">{changeCredit(change, userId, people)}</span>
          {" · "}
          <When at={change.at} now={now} />
          {" · "}
          <span className="tabular-nums">revision {change.revision}</span>
        </Meta>
        <h1 id={headingId} className="type-h1 break-words text-text-primary">
          {changeTitle(change)}
        </h1>
        {latest ? (
          <p>
            <Tag status="info">{COPY.latest}</Tag>
          </p>
        ) : null}
      </header>
      <section aria-labelledby={`${headingId}-changed`} className="flex min-w-0 flex-col gap-2">
        <h2 id={`${headingId}-changed`} className="type-h2 text-text-primary">
          {COPY.changed}
        </h2>
        {change.revision > 0 ? <WhatChanged project={project} from={change.parentRevision} to={change.revision} /> : null}
      </section>
      <OnDesktop latest={latest} />
    </article>
  );
}

export function DeployScreen({
  project,
  deploy,
  hasRevision,
  search,
  userId,
  people,
  now,
}: {
  project: string;
  deploy: TimelineDeploy;
  /** The deployed revision is in the timeline, so it can be opened. */
  hasRevision: boolean;
  search: HistoryFilters;
  userId: string | null;
  people?: People;
  now: number;
}) {
  const headingId = useId();
  const outcome = deployOutcome(deploy);
  return (
    <article aria-labelledby={headingId} data-testid="phone-history-deploy" data-deploy-id={deploy.deployId} className="flex min-w-0 flex-col gap-5 px-4 py-4">
      <BackLink project={project} search={search} />
      <header className="flex min-w-0 flex-col gap-2">
        <Meta>
          <span>{authorName(deploy.actor, userId, people)}</span>
          {" · "}
          <When at={deploy.at} now={now} />
        </Meta>
        <h1 id={headingId} className="type-h1 break-words text-text-primary">
          {deployTitle(deploy)}
        </h1>
        <p className="flex items-center gap-2 type-body text-text-secondary">
          {outcome ? <Tag status={outcome.status}>{outcome.word}</Tag> : <Tag status="ok">{COPY.deploy.done}</Tag>}
          <span>{COPY.deploy.to(envWords(deploy.env))}</span>
        </p>
      </header>
      {deploy.revision !== null && hasRevision ? (
        <Link
          to="/p/$project/history/$revision"
          params={{ project, revision: String(deploy.revision) }}
          search={search}
          data-testid="phone-history-show-revision"
          className="w-fit type-body"
        >
          {COPY.deploy.showRevision(deploy.revision)}
        </Link>
      ) : null}
    </article>
  );
}

/** A revision or deploy the timeline doesn't have. */
export function MissingScreen({ project, search }: { project: string; search: HistoryFilters }) {
  return (
    <div data-testid="phone-history-missing" className="flex min-w-0 flex-col gap-3 px-4 py-4">
      <BackLink project={project} search={search} />
      <h1 className="type-h2 text-text-primary">{COPY.missing.title}</h1>
      <p className="type-body text-text-secondary">{COPY.missing.body}</p>
    </div>
  );
}
