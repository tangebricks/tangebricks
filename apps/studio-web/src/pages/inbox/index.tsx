import { RobotIcon } from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo } from "react";
import { APPROVALS_FAILED, INBOX_EMPTY, ITEM_FAILED } from "../../copy/approvals.ts";
import { RISKY_EMPTY } from "../../copy/changes.ts";
import { describeError } from "../../copy/errors.ts";
import type { ApprovalRequestRecord } from "../../api.ts";
import { useApprovalClock, useApprovals, useDecidedApprovals } from "../../data/approvals.ts";
import { useProposals } from "../../data/proposals.ts";
import { navigateToTarget } from "../../shell/navigate-target.ts";
import { sidebarTarget } from "../../shell/sidebar-items.ts";
import { useStudioStore } from "../../store.ts";
import { Callout } from "../../ui/callout.tsx";
import { List } from "../../ui/list-row.tsx";
import type { ListSelectHow } from "../../ui/list-row.tsx";
import type { EmptyStateProps } from "../../ui/empty-state.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { RadioGroup } from "../../ui/radio-group.tsx";
import { Switch } from "../../ui/switch.tsx";
import { ApprovalDetail } from "./approval-detail.tsx";
import { InboxDetail } from "./detail.tsx";
import { entryRow, findEntry, inboxEntries } from "./items.ts";
import type { InboxFilter, InboxKind, InboxShow } from "./items.ts";

// Story 8.1 (EXPERIENCE.md Inbox, Component Patterns list + detail; AD-2, AD-7): the thinnest real Inbox. A list of the
// project's suggested changes, newest first, beside the selected one's detail, like email. What is shown is in the URL:
// the selected item is the path (`/p/$project/inbox/$itemId`, the raw server id) and the filter is the search
// (`?show=done` lists accepted and rejected items; story 8.4 adds `?filter=risky`, the items the server marks risky).
// Rows carry tags: Risky, from the server's risk (AD-9), and the change count. The list is one tab stop; Up and Down move through it and the
// detail follows. The data comes only from the proposals hook (src/data/proposals.ts), which the project WebSocket
// keeps fresh. States: loading skeleton rows, the teaching empty state, an error with Retry, and for a viewer the
// actions disabled with the reason. Story 8.5: approval requests (src/data/approvals.ts) join the list, newest first
// with the suggestions, and the kind filter (`?kind=suggestions|approvals`, all by default) keeps one kind. An id in
// the path is the raw server id of either kind (approval ids are server-made `apr_...`); it is looked up among the
// approval requests, then the suggestions. A request's expiry counts down in whole minutes: the page's clock ticks
// every 30 s and wakes once more exactly when the soonest request expires.
//
// Review fixes: the pending view reads the pending listing the shell's count reads (no extra GET); the full listing is
// read only for Done, or to find an item opened by its address that the pending listing does not hold. A request just
// decided here stays open from the decision's answer. A listing that fails says so with Retry while the suggestions
// stay listed, and an approval opened by its address then says it could not load (not that it is gone). An item the
// kind filter would hide widens the filter to All, so the selection is never hidden.

/** The listing with the decisions this tab made laid over it (the server's answer is newer than the cached row). */
function withDecisions(list: readonly ApprovalRequestRecord[], decided: readonly ApprovalRequestRecord[]): ApprovalRequestRecord[] {
  const byId = new Map(list.map((a) => [a.approvalId, a]));
  for (const a of decided) byId.set(a.approvalId, a);
  return [...byId.values()];
}

export interface InboxPageProps {
  project: string;
  /** The selected item's id, from the path; null when none is selected. */
  itemId: string | null;
  show: InboxShow;
  filter: InboxFilter;
  /** Story 8.5: all items, only suggested changes, or only approval requests. */
  kind?: InboxKind;
}

const KIND_OPTIONS: Array<{ value: InboxKind; label: string }> = [
  { value: "all", label: "All" },
  { value: "suggestions", label: "Suggestions" },
  { value: "approvals", label: "Approvals" },
];

export function InboxPage({ project, itemId, show, filter, kind = "all" }: InboxPageProps) {
  const navigate = useNavigate();
  const userId = useStudioStore((s) => s.user?.id ?? null);
  const environment = useStudioStore((s) => s.view.environment);
  const openReviewFromInbox = useStudioStore((s) => s.openReviewFromInbox);
  const query = useProposals(project);
  const all = useMemo(() => query.data ?? [], [query.data]);
  // The pending requests: the listing the shell's count reads, so the pending view costs no GET of its own.
  const pendingQuery = useApprovals(project, "pending");
  const decided = useDecidedApprovals(project);
  const known = useMemo(() => withDecisions(pendingQuery.data ?? [], decided), [pendingQuery.data, decided]);
  // The full listing, only for Done or to find an item the pending listing and the suggestions do not hold.
  const unresolved =
    itemId !== null &&
    query.isSuccess &&
    pendingQuery.data !== undefined &&
    !known.some((a) => a.approvalId === itemId) &&
    !all.some((p) => p.proposalId === itemId);
  const needFull = show === "done" || unresolved;
  const fullQuery = useApprovals(project, "all", needFull);
  const approvals = useMemo(() => (needFull && fullQuery.data ? withDecisions(fullQuery.data, decided) : known), [needFull, fullQuery.data, decided, known]);
  const approvalsQuery = needFull ? fullQuery : pendingQuery;
  const approvalsError = approvalsQuery.error ?? pendingQuery.error;
  const now = useApprovalClock(approvals);
  const pending = useMemo(() => inboxEntries(all, approvals, "pending", filter, kind, now), [all, approvals, filter, kind, now]);
  const done = useMemo(() => inboxEntries(all, approvals, "done", filter, kind, now), [all, approvals, filter, kind, now]);
  const shown = show === "done" ? done : pending;
  const rows = useMemo(() => shown.map((entry) => entryRow(entry, userId, now)), [shown, userId, now]);
  // The selected item is looked up among all items, so an item just decided stays open after it moves to done.
  const selected = itemId ? findEntry(all, approvals, itemId) : null;
  const loaded = query.isSuccess && approvalsQuery.ready && pendingQuery.ready;
  const itemFailed = itemId !== null && loaded && selected === null && approvalsError !== null;
  const missing = itemId !== null && loaded && selected === null && approvalsError === null;
  // Done's count is known once the full listing is (or when only suggestions are shown).
  const doneKnown = kind === "suggestions" || (needFull && fullQuery.data !== undefined);

  const select = (id: string, how: ListSelectHow) =>
    void navigate({
      to: "/p/$project/inbox/$itemId",
      params: { project, itemId: id },
      search: (prev) => prev,
      // Moving through the list with the arrow keys replaces the entry, so Back leaves the list rather than stepping
      // through every row passed; a click or Enter on a row adds one, so Back returns to the item before.
      replace: how === "move" && itemId !== null,
    });
  const setSearch = (patch: { show?: "done" | undefined; filter?: "risky" | undefined; kind?: "suggestions" | "approvals" | undefined }) => {
    if (itemId) void navigate({ to: "/p/$project/inbox/$itemId", params: { project, itemId }, search: (prev) => ({ ...prev, ...patch }), replace: true });
    else void navigate({ to: "/p/$project/inbox", params: { project }, search: (prev) => ({ ...prev, ...patch }), replace: true });
  };
  const setShow = (value: string) => setSearch({ show: value === "done" ? "done" : undefined });
  const setRiskyOnly = (on: boolean) => setSearch({ filter: on ? "risky" : undefined });
  const setKind = (value: string) => setSearch({ kind: value === "suggestions" || value === "approvals" ? value : undefined });

  // An item the kind filter would hide (opened by its address, or Back to Inbox) widens the filter to All.
  const hiddenByKind = selected !== null && kind !== "all" && (kind === "approvals") !== (selected.kind === "approval");
  useEffect(() => {
    if (!hiddenByKind || !itemId) return;
    void navigate({ to: "/p/$project/inbox/$itemId", params: { project, itemId }, search: (prev) => ({ ...prev, kind: undefined }), replace: true });
  }, [hiddenByKind, itemId, navigate, project]);

  // The teaching empty state (EXPERIENCE.md: suggested change is taught here). Connecting an agent lives on the Agents
  // page (story 11.14): the action opens its Connect an agent sheet, as the sidebar's Agents item would with `connect=1`.
  const agentsTarget = sidebarTarget("agents", { project, org: "", env: environment === "preview" ? undefined : environment });
  const connectTarget: typeof agentsTarget = { ...agentsTarget, search: { ...agentsTarget.search, connect: "1" } };
  const unfiltered = filter === "risky" ? inboxEntries(all, approvals, show, "all", kind, now) : shown;
  const copy = INBOX_EMPTY[kind][show];
  const empty: EmptyStateProps =
    filter === "risky" && unfiltered.length > 0
      ? {
          title: RISKY_EMPTY.title,
          body: RISKY_EMPTY.body,
          action: { label: RISKY_EMPTY.action, onClick: () => setRiskyOnly(false) },
        }
      : show === "done"
        ? {
            title: copy.title,
            body: copy.body,
            action: { label: kind === "approvals" ? "Show requests to review" : "Show changes to review", onClick: () => setShow("pending") },
          }
        : {
            title: copy.title,
            body: copy.body,
            action: {
              label: "Connect your coding agent",
              icon: RobotIcon,
              onClick: () => navigateToTarget(navigate, connectTarget),
            },
          };

  const failure = query.isError ? describeError(query.error) : null;
  const loading = (query.isPending && query.fetchStatus !== "idle") || approvalsQuery.loading;
  // When the list could not load, the list's error (with Retry) is the whole answer: no detail beside it, which could
  // only say "Loading" for an item that is not coming.
  const showDetail = !failure && (itemId !== null || rows.length > 0);

  return (
    <div data-testid="view-inbox" data-show={show} data-filter={filter} data-kind={kind} className="flex min-w-0 flex-col gap-6">
      <PageHeader
        title="Inbox"
        description="Review what your coding agents suggest and ask to do. Nothing changes until you accept, and nothing runs until you approve."
        tabs={{
          label: "Show",
          value: show,
          onValueChange: setShow,
          items: [
            { value: "pending", label: "To review", ...(loaded ? { count: pending.length } : {}) },
            { value: "done", label: "Done", ...(loaded && doneKnown ? { count: done.length } : {}) },
          ],
        }}
      />
      <div className="flex min-w-0 flex-wrap items-end gap-x-8 gap-y-3">
        <RadioGroup label="Kind" orientation="horizontal" options={KIND_OPTIONS} value={kind} onValueChange={setKind} />
        <Switch label="Only risky changes" checked={filter === "risky"} onCheckedChange={setRiskyOnly} />
      </div>
      {approvalsError ? (
        <div data-testid="inbox-approvals-error">
          <Callout
            variant="danger"
            title={APPROVALS_FAILED}
            details={describeError(approvalsError).details ?? undefined}
            action={{
              label: approvalsQuery.fetching || pendingQuery.fetching ? "Retrying" : "Retry",
              onClick: () => {
                pendingQuery.refetch();
                if (needFull) fullQuery.refetch();
              },
            }}
          >
            {kind === "approvals" ? "Try again in a moment." : "Suggested changes are still listed. Approval requests will show once they load."}
          </Callout>
        </div>
      ) : null}
      <div className="flex min-w-0 items-start gap-6">
        <List
          label={show === "done" ? "Done items" : "Items to review"}
          items={rows}
          density="two-line"
          selectedId={itemId}
          onSelect={select}
          loading={loading}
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
          <section aria-label="Selected item" className="flex min-w-0 flex-1 flex-col gap-4">
            {itemFailed ? (
              <div data-testid="inbox-item-failed">
                <Callout variant="danger" title={ITEM_FAILED}>
                  The approval requests could not be listed, so Studio cannot show it yet. Retry above.
                </Callout>
              </div>
            ) : missing ? (
              <div data-testid="inbox-missing">
                <Callout variant="info" title="This item no longer exists.">
                  It may have been removed. Pick another item from the list.
                </Callout>
              </div>
            ) : selected?.kind === "approval" ? (
              <ApprovalDetail key={selected.id} project={project} approval={selected.approval} now={now} />
            ) : selected ? (
              <InboxDetail
                key={selected.id}
                project={project}
                proposal={selected.proposal}
                userId={userId}
                now={now}
                onShowOnCanvas={(workflowId) => {
                  // The review bar offers "Back to Inbox" for a preview opened from here; the chosen changes ride along
                  // as the review draft the detail keeps.
                  openReviewFromInbox(selected.id);
                  void navigate({
                    to: "/p/$project/workflows/$workflowId",
                    params: { project, workflowId },
                    // The canvas opens the proposal preview the URL names (`?proposal=`); its review bar leads back here.
                    search: { proposal: selected.id },
                  });
                }}
              />
            ) : (
              <p data-testid="inbox-no-selection" className="rounded-md elev-sunk px-4 py-6 type-body text-text-secondary">
                {loaded ? "Pick an item to see what it changes." : "Loading the item."}
              </p>
            )}
          </section>
        ) : null}
      </div>
    </div>
  );
}
