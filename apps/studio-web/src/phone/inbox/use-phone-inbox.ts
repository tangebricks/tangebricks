import { useMemo } from "react";
import { useApprovalClock, useApprovals, useDecidedApprovals } from "../../data/approvals.ts";
import { useProposals } from "../../data/proposals.ts";
import { findEntry, inboxEntries } from "../../pages/inbox/items.ts";
import type { InboxEntry, InboxShow } from "../../pages/inbox/items.ts";
import type { ProposalRecord } from "../../types.ts";

// Story 12.4: what the phone Inbox reads, the same listings the desktop Inbox reads (one GET each, shared through the
// query cache with the frame's count and pop-ups). The suggestions; the pending approval requests; and the full listing
// only for Done, or to find an item opened by its address that the pending listing does not hold. The project socket's
// `inbox` frames refresh them (useLiveProjectSync, through the frame's useProjectLoad): no polling. A request's expiry
// counts down on the approval clock.

/** An approval request, as the Inbox lists it (the phone reads api.ts's types through the Inbox's own). */
export type PhoneApproval = Extract<InboxEntry, { kind: "approval" }>["approval"];

export interface PhoneInbox {
  proposals: readonly ProposalRecord[];
  approvals: readonly PhoneApproval[];
  /** Story 12.5: the requests this tab decided (the server's answers), so one just decided stays on its screen. */
  decided: readonly PhoneApproval[];
  now: number;
  /** Both listings answered (or failed). */
  loaded: boolean;
  loading: boolean;
  /** The suggestions listing failed: the list's error, with Retry. */
  proposalsError: Error | null;
  retryProposals: () => void;
  retryingProposals: boolean;
  /** An approvals listing failed: said above the list (the suggestions stay listed). */
  approvalsError: Error | null;
  retryingApprovals: boolean;
  retryApprovals: () => void;
}

export function usePhoneInbox(project: string, show: InboxShow, itemId: string | null): PhoneInbox {
  const query = useProposals(project);
  const proposals = useMemo(() => query.data ?? [], [query.data]);
  const pendingQuery = useApprovals(project, "pending");
  const pending = useMemo(() => pendingQuery.data ?? [], [pendingQuery.data]);
  const decided = useDecidedApprovals(project);
  const unresolved =
    itemId !== null &&
    query.isSuccess &&
    pendingQuery.data !== undefined &&
    !pending.some((a) => a.approvalId === itemId) &&
    !decided.some((a) => a.approvalId === itemId) &&
    !proposals.some((p) => p.proposalId === itemId);
  const needFull = show === "done" || unresolved;
  const fullQuery = useApprovals(project, "all", needFull);
  const approvals = useMemo(() => (needFull && fullQuery.data ? fullQuery.data : pending), [needFull, fullQuery.data, pending]);
  const approvalsQuery = needFull ? fullQuery : pendingQuery;
  const now = useApprovalClock(approvals);
  return {
    proposals,
    approvals,
    decided,
    now,
    loaded: query.isSuccess && approvalsQuery.ready && pendingQuery.ready,
    loading: (query.isPending && query.fetchStatus !== "idle") || approvalsQuery.loading,
    proposalsError: query.isError ? query.error : null,
    retryProposals: () => void query.refetch(),
    retryingProposals: query.isFetching,
    approvalsError: approvalsQuery.error ?? pendingQuery.error,
    retryingApprovals: approvalsQuery.fetching || pendingQuery.fetching,
    retryApprovals: () => {
      pendingQuery.refetch();
      if (needFull) fullQuery.refetch();
    },
  };
}

/** The entries a tab lists, newest first. */
export function phoneEntries(inbox: PhoneInbox, show: InboxShow): InboxEntry[] {
  return inboxEntries(inbox.proposals, inbox.approvals, show, "all", "all", inbox.now);
}

/** The item an address names, among every item of either kind (any status). */
export function phoneEntry(inbox: PhoneInbox, itemId: string): InboxEntry | null {
  const decided = inbox.decided.filter((a) => a.approvalId === itemId);
  return findEntry(inbox.proposals, decided.length > 0 ? decided : inbox.approvals, itemId);
}
