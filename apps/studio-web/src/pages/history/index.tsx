import { GearSixIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { describeError } from "../../copy/errors.ts";
import { timelineChangeNames } from "../../copy/change-names.ts";
import { useTimeline } from "../../data/timeline.ts";
import type { TimelineChange, TimelineFilters, TimelineSince, TimelineType } from "../../data/timeline.ts";
import type { HistorySearch } from "../../navigation.ts";
import { navigateToTarget } from "../../shell/navigate-target.ts";
import { sidebarTarget } from "../../shell/sidebar-items.ts";
import { useStudioStore } from "../../store.ts";
import { Button } from "../../ui/button.tsx";
import { Callout } from "../../ui/callout.tsx";
import type { EmptyStateProps } from "../../ui/empty-state.tsx";
import { Field } from "../../ui/field.tsx";
import { List } from "../../ui/list-row.tsx";
import type { ListSelectHow } from "../../ui/list-row.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { Select } from "../../ui/select.tsx";
import { AuditLogTab } from "./audit.tsx";
import { ApprovalDetail, DeployDetail, RevisionDetail } from "./detail.tsx";
import { useProjectPeople } from "../../data/people.ts";
import { authorKeyName, authorName, latestRevision, selectedRowId, timelineRow } from "./items.ts";

// Story 8.7 (EXPERIENCE.md History, Component Patterns list + detail; AD-2, AD-7, AD-13): History as one timeline. A
// list of the project's changes and deploys, newest first, beside the selected row's detail. What is shown is in the
// URL: the selected revision is the path (`/p/$project/history/$revision`), a selected deploy is `?deploy=<id>`, and the
// tab, the filters (author, type, time) and the compared revision are the search; a reload restores all of it, and a
// value the timeline does not know is dropped from the URL. The list is one tab stop and the arrow keys move through it
// with the detail following. The data comes only from the timeline hook (src/data/timeline.ts), which the project
// WebSocket keeps fresh. The audit log is a tab. Story 11.17: the data retention settings moved to Settings' Retention
// section; History links there (and an old `?tab=retention` link is sent there by the route).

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

/** How long an announcement stays in the live region; it is then cleared, so the same words are announced again. */
const ANNOUNCE_MS = 7_000;

/** A polite live region's text: set, then cleared after a while, so a repeat of the same message is read out again. */
function useAnnouncement(): [string, (message: string) => void] {
  const [text, setText] = useState("");
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((t) => window.clearTimeout(t)), []);
  const announce = (message: string) => {
    timers.current.forEach((t) => window.clearTimeout(t));
    setText("");
    // Emptied first, then filled on the next tick: a region that already says these words would not change.
    timers.current = [window.setTimeout(() => setText(message), 50), window.setTimeout(() => setText(""), ANNOUNCE_MS)];
  };
  return [text, announce];
}

const ANY = "any";

const TYPE_OPTIONS = [
  { value: ANY, label: "Changes and deploys" },
  { value: "changes", label: "Changes" },
  { value: "deploys", label: "Deploys" },
];

const SINCE_OPTIONS = [
  { value: ANY, label: "Any time" },
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
];

export interface HistoryPageProps {
  project: string;
  /** The selected revision, from the path; null when none is selected. */
  revision: string | null;
  search: HistorySearch;
}

export function HistoryPage({ project, revision, search }: HistoryPageProps) {
  const navigate = useNavigate();
  const now = useNow();
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const people = useProjectPeople(project);
  const environment = useStudioStore((s) => s.view.environment);
  const tab = search.tab === "audit" ? "audit" : "timeline";
  const filters: TimelineFilters = useMemo(
    () => ({
      ...(search.author ? { author: search.author } : {}),
      ...(search.type ? { type: search.type as TimelineType } : {}),
      ...(search.since ? { since: search.since as TimelineSince } : {}),
    }),
    [search.author, search.type, search.since],
  );
  const query = useTimeline(project, filters, now);
  const timeline = query.data;
  const all = useMemo(() => timeline?.all ?? [], [timeline]);
  const changes = useMemo(() => all.filter((e): e is TimelineChange => e.kind === "change"), [all]);
  // Story 13.3: the rows name workflows and steps (the project's, else the names the timeline's ops carried).
  const workflows = useStudioStore((s) => s.projectState?.workflows);
  const names = useMemo(() => timelineChangeNames(workflows, all), [workflows, all]);
  const rows = useMemo(() => (timeline?.entries ?? []).map((e) => timelineRow(e, userId, now, people, names)), [timeline, userId, now, people, names]);
  const latest = latestRevision(all);
  const selectedId = selectedRowId(revision, search.deploy, search.approval);
  // Looked up among every entry, so a row a filter hides stays open.
  const selected = selectedId ? (all.find((e) => e.id === selectedId) ?? null) : null;
  const settled = query.isSuccess && !query.isFetching;
  const missing = selectedId !== null && settled && selected === null;
  const compare = search.compare !== undefined ? Number(search.compare) : null;
  const [announcement, announce] = useAnnouncement();
  // The revision whose detail heading takes focus once it shows (after a revert, or "Review the latest change").
  const [focusRevision, setFocusRevision] = useState<number | null>(null);
  // An author in the URL the loaded timeline doesn't list (older than it, or a typo) is kept, and says so.
  const unlistedAuthor = Boolean(search.author && timeline && !timeline.authors.some((a) => a.key === search.author));

  /** Goes to the timeline with `revision` selected (or none), the search changed by `patch`. */
  const go = (to: string | null, patch: Partial<HistorySearch>, replace = false) => {
    if (to !== null)
      void navigate({ to: "/p/$project/history/$revision", params: { project, revision: to }, search: (prev) => ({ ...prev, ...patch }), replace });
    else void navigate({ to: "/p/$project/history", params: { project }, search: (prev) => ({ ...prev, ...patch }), replace });
  };

  const select = (id: string, how: ListSelectHow) => {
    // Moving through the list with the arrow keys replaces the entry, so Back leaves the list rather than stepping
    // through every row passed; a click or Enter adds one.
    const replace = how === "move" && selectedId !== null;
    if (id.startsWith("rev:")) go(id.slice(4), { deploy: undefined, approval: undefined, compare: undefined }, replace);
    else if (id.startsWith("approval:")) go(null, { approval: id.slice(9), deploy: undefined, compare: undefined }, replace);
    else go(null, { deploy: id.slice(7), approval: undefined, compare: undefined }, replace);
  };

  // A URL the timeline does not know is corrected once the timeline has loaded: a compared revision that is the selected
  // one or not listed, a deploy beside a selected revision. An author it doesn't list is kept (see `unlistedAuthor`).
  useEffect(() => {
    if (!settled || !timeline) return;
    const patch: Partial<HistorySearch> = {};
    if (search.compare !== undefined && (revision === null || search.compare === revision || !changes.some((c) => String(c.revision) === search.compare)))
      patch.compare = undefined;
    if (search.deploy && revision !== null) patch.deploy = undefined;
    if (search.approval && (revision !== null || search.deploy)) patch.approval = undefined;
    if (Object.keys(patch).length > 0) go(revision, patch, true);
    // `go` is rebuilt each render; the inputs it reads are listed.
  }, [settled, timeline, search.compare, search.deploy, search.approval, revision, changes]);

  /** After a refusal: the timeline is read again and its latest change is shown, with nothing sent again. */
  const reviewLatest = async () => {
    const fresh = await query.refetch();
    const newest = fresh.data ? latestRevision(fresh.data.all) : null;
    if (newest === null) return;
    go(String(newest), { compare: undefined, deploy: undefined });
    setFocusRevision(newest);
    announce(`Revision ${newest} is the latest change.`);
  };

  const setFilter = (key: "author" | "type" | "since", value: string | null) => go(revision, { [key]: value && value !== ANY ? value : undefined }, true);
  const setTab = (value: string) => go(revision, { tab: value === "timeline" ? undefined : (value as HistorySearch["tab"]) }, true);

  const authorOptions = useMemo(
    () => [
      { value: ANY, label: "Anyone" },
      ...(timeline?.authors ?? []).map((a) => ({ value: a.key, label: authorName(a.actor, userId, people) })),
      ...(unlistedAuthor && search.author ? [{ value: search.author, label: authorKeyName(search.author, userId, people) }] : []),
    ],
    [timeline, userId, people, unlistedAuthor, search.author],
  );

  const filtered = Boolean(search.author || search.type || search.since);
  const overview = sidebarTarget("overview", { project, org: "", env: environment === "preview" ? undefined : environment });
  const span = timeline?.hasOlder ? `the latest ${changes.length} ${changes.length === 1 ? "change" : "changes"}` : "the history";
  // The teaching empty state (EXPERIENCE.md: History teaches that every change is a revision you can go back to).
  const empty: EmptyStateProps = filtered
    ? {
        title:
          unlistedAuthor && search.author
            ? `${authorKeyName(search.author, userId, people)} has no changes or deploys in ${span}.`
            : "Nothing in the history matches these filters.",
        body: "Clear the filters to see every change and deploy.",
        action: { label: "Clear filters", onClick: () => go(revision, { author: undefined, type: undefined, since: undefined }, true) },
      }
    : {
        title: "Every change to your app and every deploy shows here.",
        body: "Change something by hand or accept a suggested change, and it appears here. You can undo it from here too.",
        action: { label: "Go to Overview", onClick: () => navigateToTarget(navigate, overview) },
      };

  const failure = query.isError ? describeError(query.error) : null;
  const showDetail = !failure && (selectedId !== null || rows.length > 0);

  const timelinePanel = (
    <div className="flex min-w-0 flex-col gap-4">
      <div data-testid="history-filters" className="flex min-w-0 flex-wrap items-start gap-4">
        <Field label="Author" className="w-56">
          <Select
            options={authorOptions}
            value={search.author ?? ANY}
            loading={query.isPending && query.fetchStatus !== "idle"}
            onValueChange={(value) => setFilter("author", value)}
          />
        </Field>
        <Field label="Type" className="w-56">
          <Select options={TYPE_OPTIONS} value={search.type ?? ANY} onValueChange={(value) => setFilter("type", value)} />
        </Field>
        <Field label="Time" className="w-56">
          <Select options={SINCE_OPTIONS} value={search.since ?? ANY} onValueChange={(value) => setFilter("since", value)} />
        </Field>
      </div>

      <div className="flex min-w-0 items-start gap-6">
        <List
          label="Changes and deploys"
          items={rows}
          density="two-line"
          selectedId={selectedId}
          onSelect={select}
          loading={query.isPending && query.fetchStatus !== "idle"}
          error={
            failure
              ? {
                  sentence: failure.text,
                  ...(failure.details ? { details: failure.details } : {}),
                  onRetry: () => void query.refetch(),
                  retrying: query.isFetching,
                }
              : undefined
          }
          empty={empty}
          className={showDetail ? "w-inspector-width shrink-0" : "flex-1"}
        />
        {showDetail ? (
          <section aria-label="Selected change or deploy" className="flex min-w-0 flex-1 flex-col gap-4">
            {missing ? (
              <div data-testid="history-missing">
                <Callout variant="info" title="This change no longer exists.">
                  It may be older than the history Studio shows. Pick another change from the list.
                </Callout>
              </div>
            ) : selected?.kind === "change" && latest !== null ? (
              <RevisionDetail
                key={selected.id}
                project={project}
                change={selected}
                changes={changes}
                latest={latest}
                compare={compare}
                onCompare={(rev) => go(String(selected.revision), { compare: rev !== null ? String(rev) : undefined }, true)}
                onReverted={(rev) => {
                  go(String(rev), { compare: undefined, deploy: undefined });
                  setFocusRevision(rev);
                  announce(`Revision ${rev} created.`);
                }}
                onReviewLatest={() => void reviewLatest()}
                focusHeading={focusRevision === selected.revision}
                onHeadingFocused={() => setFocusRevision(null)}
                userId={userId}
                people={people}
                now={now}
              />
            ) : selected?.kind === "deploy" ? (
              <DeployDetail
                key={selected.id}
                deploy={selected}
                onShowRevision={
                  selected.revision !== null && changes.some((c) => c.revision === selected.revision)
                    ? (rev) => go(String(rev), { deploy: undefined, compare: undefined })
                    : null
                }
                userId={userId}
                people={people}
                now={now}
              />
            ) : selected?.kind === "approval" ? (
              <ApprovalDetail
                key={selected.id}
                approval={selected}
                onShowRevision={
                  changes.some((c) => c.revision === selected.revision) ? (rev) => go(String(rev), { approval: undefined, compare: undefined }) : null
                }
                userId={userId}
                people={people}
                now={now}
              />
            ) : (
              <p data-testid="history-no-selection" className="rounded-md elev-sunk px-4 py-6 type-body text-text-secondary">
                {query.isSuccess ? "Pick a change, a deploy or a decision to see what it did." : "Loading the history."}
              </p>
            )}
            {timeline?.hasOlder ? (
              <p data-testid="history-older" className="type-caption text-text-secondary">
                Studio shows the latest {changes.length} {changes.length === 1 ? "change" : "changes"} and the deploys made since then. Older history isn't
                listed here.
              </p>
            ) : null}
          </section>
        ) : null}
      </div>
    </div>
  );

  return (
    <div data-testid="view-history" data-tab={tab} className="flex min-w-0 flex-col gap-6">
      <p role="status" data-testid="history-announcement" className="sr-only">
        {announcement}
      </p>
      <PageHeader
        title="History"
        description="Every change to your app and every deploy, newest first. Undo the latest change, or go back to an earlier one."
        actions={
          // Story 11.17: how long runs and logs are kept is in Settings now.
          <Button
            data-testid="history-retention-settings-link"
            variant="secondary"
            icon={GearSixIcon}
            onClick={() =>
              void navigate({
                to: "/p/$project/settings",
                params: { project },
                search: { section: "retention", ...(environment === "preview" ? {} : { env: environment }) },
              })
            }
          >
            Data retention settings
          </Button>
        }
        tabs={{
          label: "History",
          value: tab,
          onValueChange: setTab,
          items: [
            { value: "timeline", label: "Timeline" },
            { value: "audit", label: "Audit log" },
          ],
          // The selected tab's content, as the tab panel the tabs control.
          panel: tab === "audit" ? <AuditLogTab project={project} userId={userId} now={now} /> : timelinePanel,
        }}
      />
    </div>
  );
}
