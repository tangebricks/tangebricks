import { QueryClient, QueryClientContext, useMutation, useMutationState, useQueries } from "@tanstack/react-query";
import type { UseQueryOptions } from "@tanstack/react-query";
import { useContext, useEffect, useState } from "react";
import { decideProjectApproval, fetchProjectApprovals } from "../api.ts";
import type { ApprovalRequestRecord, ApprovalRequestStatus } from "../api.ts";
import { useStudioStore } from "../store.ts";

// Story 8.3 (AD-7): a project's approval requests (destructive actions an MCP agent asked for) as server state. One hook
// module per resource: keys are `['p', projectId, 'approvals', status]`, and the project WebSocket's `inbox` frames of
// kind approval invalidate them (useLiveProjectSync), as does a socket reconnect. Nothing polls: an approval that is
// asked for, decided, used or expires reaches open tabs as a frame.
//
// Story 8.5 (review fix 10): the shell's Inbox count reads only the pending listing; the full listing (`all`, every
// status) is read only by the Inbox's Done view, or to find an item the pending listing does not hold. While the full
// listing is open it is the one that reloads on a frame and the pending listing is written from it, so a decision still
// costs one GET. Review fix 2: a listing that fails is an error the views show (the fetch throws), never an empty list.
// Review fixes 6 and 8: a request's status as the reader sees it now (`effectiveStatus`) matches the server's
// `rowStatus`, and the count and the Inbox both use it.

/** What a request's status now is worked out from. */
export type ApprovalTiming = { status: string; expiresAt?: string; consumedAt?: string | null };

/**
 * A request's status now, as the server's `rowStatus` works it out: used, rejected, then expired past `expiresAt`.
 * Story 13.4: a status Studio does not know is "unknown", never pending, so no Approve or Reject is offered on it.
 */
export function effectiveStatus(approval: ApprovalTiming, now: number): ApprovalRequestStatus | "unknown" {
  if (approval.status === "consumed" || approval.consumedAt) return "consumed";
  if (approval.status === "rejected") return "rejected";
  if (approval.status === "expired") return "expired";
  if (approval.status !== "pending" && approval.status !== "approved") return "unknown";
  const at = Date.parse(approval.expiresAt ?? "");
  if (!Number.isNaN(at) && at <= now) return "expired";
  return approval.status;
}

/** When the soonest request that can still expire (pending or approved) expires (ms); null when none can. */
export function nextExpiry(approvals: readonly ApprovalRequestRecord[], now: number): number | null {
  let soonest: number | null = null;
  for (const a of approvals) {
    const status = effectiveStatus(a, now);
    if (status !== "pending" && status !== "approved") continue;
    const at = Date.parse(a.expiresAt);
    if (Number.isNaN(at) || at <= now) continue;
    if (soonest === null || at < soonest) soonest = at;
  }
  return soonest;
}

/** How often ages and countdowns are worked out again; a clock, not a data poll. */
const CLOCK_TICK_MS = 30_000;

/** A clock for approval requests: it ticks every 30 s and once more exactly when the soonest request expires. */
export function useApprovalClock(approvals: readonly ApprovalRequestRecord[]): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS);
    return () => clearInterval(timer);
  }, []);
  const wakeAt = nextExpiry(approvals, now);
  useEffect(() => {
    if (wakeAt === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, wakeAt - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [wakeAt]);
  return now;
}

/** The key prefix of every approvals query of a project (what a frame invalidates). */
export function approvalsKey(projectId: string) {
  return ["p", projectId, "approvals"] as const;
}

/** The key of one listing: all approvals, or those with one status. */
export function approvalsListKey(projectId: string, status: ApprovalRequestStatus | "all") {
  return [...approvalsKey(projectId), status] as const;
}

/**
 * Shells rendered without a query client (some unit tests) observe no query on this client: no request, no data.
 */
const IDLE_CLIENT = new QueryClient();

/**
 * The project's approval requests with `status` (pending by default), newest first, as the server lists them. Signed
 * out, with no project or without a query client there is no query at all (not even an idle cache entry, so a sign-out
 * that clears the cache stays cleared while the shell unmounts).
 */
export interface ApprovalsResult {
  data: ApprovalRequestRecord[] | undefined;
  /** Story 8.5: the listing has answered, or there is no listing to wait for (signed out, no project, no client). */
  ready: boolean;
  /** Still loading the first answer (story 8.5's name). */
  loading: boolean;
  /** Story 8.8: still loading the first answer; no query, no wait (Overview's next action waits on it). */
  isPending: boolean;
  /** Story 8.8: the listing failed (Overview says "Studio couldn't check your Inbox."). */
  isError: boolean;
  /** The listing's failure, or null. */
  error: Error | null;
  /** Loading again (a Retry in flight). */
  fetching: boolean;
  /** Loads the listing again (the Inbox's Retry). */
  refetch: () => void;
}

export function useApprovals(projectId: string | null, status: ApprovalRequestStatus | "all" = "pending", enabled = true): ApprovalsResult {
  const client = useContext(QueryClientContext);
  const signedIn = useStudioStore((s) => Boolean(s.user));
  const active = enabled && Boolean(projectId) && signedIn && Boolean(client);
  const queries: UseQueryOptions<ApprovalRequestRecord[], Error, ApprovalRequestRecord[], ReturnType<typeof approvalsListKey>>[] = active
    ? [
        {
          queryKey: approvalsListKey(projectId ?? "", status),
          queryFn: async () => {
            const list = await fetchProjectApprovals(projectId ?? "", status === "all" ? undefined : status);
            // The full listing holds the pending one: written from it, the count needs no GET of its own.
            if (status === "all" && client) {
              client.setQueryData(
                approvalsListKey(projectId ?? "", "pending"),
                list.filter((a) => a.status === "pending"),
              );
            }
            return list;
          },
        },
      ]
    : [];
  const results = useQueries({ queries }, client ?? IDLE_CLIENT);
  const result = results[0];
  const pending = Boolean(result?.isPending && result.fetchStatus !== "idle");
  return {
    data: result?.data,
    ready: !result || result.isSuccess || result.isError,
    loading: pending,
    isPending: pending,
    isError: result?.isError ?? false,
    error: result?.isError ? result.error : null,
    fetching: Boolean(result?.isFetching),
    refetch: () => void result?.refetch(),
  };
}

/**
 * Marks the project's approvals stale, so open views load them again (an `inbox` frame, or a reconnect). While the full
 * listing is open only it reloads, and it writes the pending listing: one GET either way.
 */
export function invalidateApprovals(client: QueryClient | null | undefined, projectId: string): void {
  if (!client || !projectId) return;
  const full = client.getQueryCache().find({ queryKey: approvalsListKey(projectId, "all"), exact: true });
  if (full && full.getObserversCount() > 0) {
    void client.invalidateQueries({ queryKey: approvalsKey(projectId), refetchType: "none" });
    void client.refetchQueries({ queryKey: approvalsListKey(projectId, "all"), exact: true });
    return;
  }
  void client.invalidateQueries({ queryKey: approvalsKey(projectId) });
}

export type ApprovalDecisionResult = Awaited<ReturnType<typeof decideProjectApproval>>;

/** Puts the server's answer for one approval into every cached listing of the project, so the Inbox moves it at once. */
function replaceCachedApproval(client: QueryClient, projectId: string, approval: ApprovalRequestRecord): void {
  client.setQueriesData<ApprovalRequestRecord[]>({ queryKey: approvalsKey(projectId) }, (list) => {
    if (!Array.isArray(list)) return list;
    return list.map((a) => (a.approvalId === approval.approvalId ? approval : a));
  });
  // A listing of one status no longer holds an approval that left it.
  for (const query of client.getQueryCache().findAll({ queryKey: approvalsKey(projectId) })) {
    const status = query.queryKey[3];
    if (typeof status !== "string" || status === "all" || status === approval.status) continue;
    client.setQueryData<ApprovalRequestRecord[]>(query.queryKey, (list) =>
      Array.isArray(list) ? list.filter((a) => a.approvalId !== approval.approvalId) : list,
    );
  }
}

/**
 * Approves or rejects a pending request as the signed-in Studio user (the server refuses agents and viewers).
 *
 * Review fix 1: a decision costs one approvals request in the deciding tab. The server's answer goes straight into the
 * cache, and the `inbox` frame the decision causes (in this tab as in every other) is what refetches. Only a refused or
 * failed decision, which sends no frame, refetches here. Review fix 7: an answer that lands after a sign-out (the
 * store's session epoch moved on) is dropped: nothing is cached or announced.
 */
export function useDecideApproval(projectId: string | null, onDecided?: (decision: "approve" | "reject", result: ApprovalDecisionResult) => void) {
  const client = useContext(QueryClientContext);
  return useMutation(
    {
      mutationKey: [...approvalsKey(projectId ?? ""), "decide"],
      // Story 12.5: the phone marks its decisions, so studio-api refuses an approve of a risky request.
      mutationFn: ({ approvalId, decision, fromPhone = false }: { approvalId: string; decision: "approve" | "reject"; fromPhone?: boolean }) =>
        decideProjectApproval(projectId ?? "", approvalId, decision, fromPhone),
      onMutate: () => ({ epoch: useStudioStore.getState().sessionEpoch }),
      onSuccess: (result, { decision }, context) => {
        if (context && useStudioStore.getState().sessionEpoch !== context.epoch) return;
        if (result.ok && client && projectId) replaceCachedApproval(client, projectId, result.approval);
        else invalidateApprovals(client, projectId ?? "");
        onDecided?.(decision, result);
      },
      onError: (_error, _variables, context) => {
        if (context && useStudioStore.getState().sessionEpoch !== context.epoch) return;
        invalidateApprovals(client, projectId ?? "");
      },
    },
    client ?? IDLE_CLIENT,
  );
}

/**
 * Story 8.5: the ids of the requests whose decision is still saving, read from the query client's mutation cache (not a
 * component), so a request opened again while its decision saves still shows it saving.
 */
export function useDecidingApprovals(projectId: string | null): string[] {
  const client = useContext(QueryClientContext);
  return useMutationState(
    {
      filters: { mutationKey: [...approvalsKey(projectId ?? ""), "decide"], status: "pending" },
      select: (mutation) => (mutation.state.variables as { approvalId?: string } | undefined)?.approvalId ?? "",
    },
    client ?? IDLE_CLIENT,
  ).filter((id) => id.length > 0);
}

/**
 * Story 8.5: the requests this tab decided (the server's answers, from the mutation cache), so a request just decided
 * stays open in the Inbox after it leaves the pending listing, without a GET of the full listing. Answers from an
 * earlier session are left out.
 */
export function useDecidedApprovals(projectId: string | null): ApprovalRequestRecord[] {
  const client = useContext(QueryClientContext);
  const epoch = useStudioStore((s) => s.sessionEpoch);
  return useMutationState(
    {
      filters: { mutationKey: [...approvalsKey(projectId ?? ""), "decide"], status: "success" },
      select: (mutation) => {
        const context = mutation.state.context as { epoch?: number } | undefined;
        const data = mutation.state.data as ApprovalDecisionResult | undefined;
        return context?.epoch === epoch && data?.ok ? data.approval : null;
      },
    },
    client ?? IDLE_CLIENT,
  ).filter((a): a is ApprovalRequestRecord => a !== null);
}
