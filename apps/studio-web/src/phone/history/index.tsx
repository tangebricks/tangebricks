import { useParams, useSearch } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { describeError } from "../../copy/errors.ts";
import { PHONE_HISTORY_COPY as COPY } from "../../copy/phone-history.ts";
import { useProjectPeople } from "../../data/people.ts";
import { useTimeline } from "../../data/timeline.ts";
import type { TimelineChange, TimelineFilters } from "../../data/timeline.ts";
import { authorName, latestRevision, timelineRow } from "../../pages/_shared/history-items.ts";
import { useStudioStore } from "../../store.ts";
import { ErrorState } from "../../ui/error-state.tsx";
import { Link } from "../../ui/link.tsx";
import { Loading, Skeleton } from "../../ui/skeleton.tsx";
import { Tag } from "../../ui/tag.tsx";
import { cn } from "../../ui/lib/utils.ts";
import { DeployScreen, MissingScreen, RETRY, RevisionScreen } from "./screens.tsx";
import type { HistoryFilters } from "./screens.tsx";

// Story 12.9 (EXPERIENCE.md History; Responsive & Platform; AD-12): the phone's History at /p/$project/history and
// /p/$project/history/$revision. The one timeline (changes, accepted suggestions and deploys, with who and when) from the
// same timeline hook as the desktop page, which the project socket keeps fresh. Its filters are in the URL, as links
// (type, time, author). Each row is a link: a change opens its revision as its own screen, a deploy its `?deploy=`.
// Read-only: no Undo, Revert to this, rollback or retention action; where the desktop page offers one, the phone says to
// open it on a computer. Loading, empty, error (Retry refetches) and a viewer (the same page) are each handled.

/** How often the ages ("5 min ago") are worked out again; a clock, not a data poll. */
const AGE_TICK_MS = 30_000;

function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), AGE_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

type Search = HistoryFilters & { deploy?: string };

/** The search the History route validated (src/navigation.ts historySearchSchema), narrowed to what the phone reads. */
function useHistorySearch(): Search {
  const raw = useSearch({ strict: false }) as Record<string, unknown>;
  return useMemo(() => {
    const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    const type = raw.type === "changes" || raw.type === "deploys" ? raw.type : undefined;
    const since = raw.since === "24h" || raw.since === "7d" || raw.since === "30d" ? raw.since : undefined;
    const author = text(raw.author);
    const deploy = text(raw.deploy);
    return { ...(author ? { author } : {}), ...(type ? { type } : {}), ...(since ? { since } : {}), ...(deploy ? { deploy } : {}) };
  }, [raw.type, raw.since, raw.author, raw.deploy]);
}

// inline-flex, not inline: the 44px touch minimum (styles.css, :root[data-touch]) needs a box that takes min-height.
const CHIP = "inline-flex items-center justify-center rounded-full px-3 py-1 type-label no-underline hover:no-underline";

/**
 * One filter value as a link; the chosen one is marked. The router marks a link to the URL shown `aria-current="page"`,
 * which is exactly the chosen value of each row (the link's search equals the current one).
 */
function Chip({ project, search, label, chosen }: { project: string; search: HistoryFilters; label: string; chosen: boolean }) {
  return (
    <li>
      <Link
        to="/p/$project/history"
        params={{ project }}
        search={search}
        // A value cleared (`type: undefined`) is a different URL from one set, so "All" is not current while a type is.
        activeOptions={{ explicitUndefined: true }}
        data-chosen={chosen ? "true" : undefined}
        className={cn(CHIP, chosen ? "elev-1 text-text-primary" : "text-text-secondary")}
      >
        {label}
      </Link>
    </li>
  );
}

function FilterRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p className="type-caption text-text-secondary">{label}</p>
      <ul aria-label={label} className="flex min-w-0 flex-wrap gap-1">
        {children}
      </ul>
    </div>
  );
}

export function PhoneHistory({ project }: { project: string }) {
  const now = useNow();
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const people = useProjectPeople(project);
  const revision = (useParams({ strict: false }) as { revision?: string }).revision ?? null;
  const search = useHistorySearch();
  const filters: HistoryFilters = useMemo(
    () => ({
      ...(search.author ? { author: search.author } : {}),
      ...(search.type ? { type: search.type } : {}),
      ...(search.since ? { since: search.since } : {}),
    }),
    [search.author, search.type, search.since],
  );
  const query = useTimeline(project, filters satisfies TimelineFilters, now);
  const timeline = query.data;
  const all = useMemo(() => timeline?.all ?? [], [timeline]);
  const changes = useMemo(() => all.filter((e): e is TimelineChange => e.kind === "change"), [all]);
  const latest = latestRevision(all);
  const loading = query.isPending && query.fetchStatus !== "idle";

  // A selected change or deploy is its own screen.
  const selectedId = revision !== null ? `rev:${revision}` : search.deploy ? `deploy:${search.deploy}` : null;
  if (selectedId !== null) {
    const selected = all.find((e) => e.id === selectedId) ?? null;
    if (selected?.kind === "change")
      return (
        <RevisionScreen project={project} change={selected} latest={selected.revision === latest} search={filters} userId={userId} people={people} now={now} />
      );
    if (selected?.kind === "deploy")
      return (
        <DeployScreen
          project={project}
          deploy={selected}
          hasRevision={changes.some((c) => c.revision === selected.revision)}
          search={filters}
          userId={userId}
          people={people}
          now={now}
        />
      );
    if (query.isSuccess && !query.isFetching) return <MissingScreen project={project} search={filters} />;
  }

  const rows = (timeline?.entries ?? []).map((e) => ({ entry: e, row: timelineRow(e, userId, now, people) }));
  const filtered = Boolean(filters.author || filters.type || filters.since);
  const failure = query.isError ? describeError(query.error) : null;
  const authors = timeline?.authors ?? [];

  return (
    <div data-testid="phone-history" className="flex min-w-0 flex-col gap-6 py-4">
      <header className="flex min-w-0 flex-col gap-1 px-4">
        <h1 className="type-h1 text-text-primary">{COPY.title}</h1>
        <p className="type-body text-text-secondary">{COPY.description}</p>
      </header>

      <section aria-label={COPY.filters.label} data-testid="phone-history-filters" className="flex min-w-0 flex-col gap-3 px-4">
        <FilterRow label={COPY.filters.type}>
          {COPY.filters.types.map((t) => (
            <Chip key={t.label} project={project} search={{ ...filters, type: t.value }} label={t.label} chosen={filters.type === t.value} />
          ))}
        </FilterRow>
        <FilterRow label={COPY.filters.time}>
          {COPY.filters.times.map((t) => (
            <Chip key={t.label} project={project} search={{ ...filters, since: t.value }} label={t.label} chosen={filters.since === t.value} />
          ))}
        </FilterRow>
        {authors.length > 1 || filters.author ? (
          <FilterRow label={COPY.filters.author}>
            <Chip project={project} search={{ ...filters, author: undefined }} label={COPY.filters.anyone} chosen={!filters.author} />
            {authors.map((a) => (
              <Chip
                key={a.key}
                project={project}
                search={{ ...filters, author: a.key }}
                label={authorName(a.actor, userId, people)}
                chosen={filters.author === a.key}
              />
            ))}
          </FilterRow>
        ) : null}
      </section>

      <section aria-label={COPY.listLabel} data-testid="phone-history-timeline" className="flex min-w-0 flex-col gap-2 px-4">
        {failure ? (
          <ErrorState
            sentence={COPY.error}
            onRetry={() => void query.refetch()}
            retrying={query.isFetching}
            retryData={RETRY}
            {...(failure.details ? { details: failure.details } : {})}
          />
        ) : loading ? (
          <Loading label={COPY.loading}>
            <Skeleton className="w-full" />
            <Skeleton className="w-2/3" />
            <Skeleton className="w-full" />
          </Loading>
        ) : rows.length === 0 ? (
          <div data-testid="phone-history-empty" className="flex min-w-0 flex-col gap-2">
            {filtered ? (
              <>
                <p className="type-body text-text-primary">{COPY.emptyFiltered}</p>
                <Link to="/p/$project/history" params={{ project }} data-testid="phone-history-clear" className="w-fit type-body">
                  {COPY.filters.clear}
                </Link>
              </>
            ) : (
              <>
                <p className="type-label text-text-primary">{COPY.empty.title}</p>
                <p className="type-body text-text-secondary">{COPY.empty.body}</p>
                <Link to="/p/$project/overview" params={{ project }} className="w-fit type-body">
                  {COPY.empty.overview}
                </Link>
              </>
            )}
          </div>
        ) : (
          <ul aria-label={COPY.listLabel} className="flex min-w-0 flex-col divide-y divide-border-1">
            {rows.map(({ entry, row }) => (
              <li key={row.id} data-testid={`phone-history-row-${row.id}`} data-kind={entry.kind} className="flex min-w-0 flex-col gap-0.5 py-3">
                {entry.kind === "change" ? (
                  <Link
                    to="/p/$project/history/$revision"
                    params={{ project, revision: String(entry.revision) }}
                    search={filters}
                    className="min-w-0 type-body break-words"
                  >
                    {row.title}
                  </Link>
                ) : entry.kind === "deploy" ? (
                  <Link to="/p/$project/history" params={{ project }} search={{ ...filters, deploy: entry.deployId }} className="min-w-0 type-body break-words">
                    {row.title}
                  </Link>
                ) : (
                  // Story 12.15: an approval decision reads in full on its row (who decided, who asked); no screen.
                  <span className="min-w-0 type-body break-words text-text-primary">{row.title}</span>
                )}
                <span className="flex min-w-0 flex-wrap items-center gap-2 type-caption text-text-secondary">
                  <span className="min-w-0">{`${row.secondary} · ${row.meta}`}</span>
                  {row.status ? <Tag status={row.status.status}>{row.status.word}</Tag> : null}
                </span>
              </li>
            ))}
          </ul>
        )}
        {timeline?.hasOlder ? <p className="type-caption text-text-secondary">{COPY.older(changes.length)}</p> : null}
      </section>

      <section aria-labelledby="phone-history-retention-title" data-testid="phone-history-retention" className="flex min-w-0 flex-col gap-1 px-4">
        <h2 id="phone-history-retention-title" className="type-label text-text-primary">
          {COPY.retention.title}
        </h2>
        <p className="type-body text-text-secondary">{COPY.retention.body}</p>
        <Link to="/p/$project/settings" params={{ project }} search={{ section: "retention" }} className="w-fit type-body">
          {COPY.retention.link}
        </Link>
      </section>
    </div>
  );
}
