import { QueryClient, QueryClientContext, useIsMutating, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { UseQueryOptions } from "@tanstack/react-query";
import { useContext } from "react";
import { StudioApiError, acceptProjectProposal, listProjectProposals, rejectProjectProposal } from "../api.ts";
import { useStudioStore } from "../store.ts";
import type { ProposalRecord } from "../types.ts";

// Story 8.1 (AD-7): a project's suggested changes (proposals) as server state. One hook module per resource: the list
// is one react-query key, `['p', projectId, 'proposals']`, and the project WebSocket's `inbox` frames invalidate it
// (useLiveProjectSync), so a change an agent suggests reaches an open Inbox with no polling. Accept all and Reject call
// the existing studio-api endpoints; the server stays the authority (agent callers are refused there). The store keeps
// its own copy of the proposals for the legacy review bar until story 8.5 removes it; the Inbox reads only this module.

/** The query key of a project's suggested changes. */
export function proposalsKey(projectId: string) {
  return ["p", projectId, "proposals"] as const;
}

/**
 * The mutation key of a review choice (accept or reject) on one suggested change. It lives in the query client's
 * mutation cache, not in a component, so a choice still saving is seen by any view of that item (useReviewSaving).
 */
function reviewKey(projectId: string, proposalId: string, choice?: "accept" | "reject") {
  return choice ? ([...proposalsKey(projectId), proposalId, choice] as const) : ([...proposalsKey(projectId), proposalId] as const);
}

/** Which review choice on this suggested change is still saving, if any; survives switching items and back. */
export function useReviewSaving(projectId: string, proposalId: string): "accept" | "reject" | null {
  const accepting = useIsMutating({ mutationKey: reviewKey(projectId, proposalId, "accept") });
  const rejecting = useIsMutating({ mutationKey: reviewKey(projectId, proposalId, "reject") });
  return accepting > 0 ? "accept" : rejecting > 0 ? "reject" : null;
}

/**
 * Story 8.4: the changes chosen in a review of a suggested change, kept for this tab as a draft (not navigation). The key
 * is the one the canvas preview (store `startProposalReview`, `toggleProposalOp`) reads and writes, so Inbox and the
 * canvas carry the same choice both ways. Null when there is no draft or none of its ids belong to the item.
 */
export function readChosenChanges(projectId: string, proposalId: string, opIds: readonly string[]): string[] | null {
  try {
    const raw = typeof window === "undefined" ? null : window.sessionStorage.getItem(draftKey(projectId, proposalId));
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!Array.isArray(parsed)) return null;
    const valid = opIds.filter((id) => parsed.includes(id));
    return valid.length > 0 ? valid : null;
  } catch {
    return null;
  }
}

/** Story 8.4: keeps the chosen changes as the review draft (see readChosenChanges). */
export function writeChosenChanges(projectId: string, proposalId: string, opIds: readonly string[]): void {
  try {
    if (typeof window !== "undefined") window.sessionStorage.setItem(draftKey(projectId, proposalId), JSON.stringify(opIds));
  } catch {
    // Storage may be unavailable; the choice then lives only in the page.
  }
}

const draftKey = (projectId: string, proposalId: string) => `studio:proposalOps:${projectId}:${proposalId}`;

/** Every suggested change of the project, any status, as the server lists them. */
export function useProposals(projectId: string | null) {
  return useQuery({
    queryKey: proposalsKey(projectId ?? ""),
    queryFn: () => listProjectProposals(projectId ?? ""),
    enabled: Boolean(projectId),
  });
}

/** Shells rendered without a query client (some unit tests) observe no query on this client: no request, no data. */
const IDLE_CLIENT = new QueryClient();

/**
 * Story 8.6: the same listing as `useProposals` (one key, so one GET however many read it), for the shell, which some
 * unit tests render without a query client: then, signed out or with no project, there is no query at all. The
 * sidebar count and the notifications read it, so both move with the `inbox` frames that refresh the key.
 */
export function useProposalList(projectId: string | null): { data: ProposalRecord[] | undefined; isError: boolean } {
  const client = useContext(QueryClientContext);
  const signedIn = useStudioStore((s) => Boolean(s.user));
  const active = Boolean(projectId) && signedIn && Boolean(client);
  const queries: UseQueryOptions<ProposalRecord[], Error, ProposalRecord[], ReturnType<typeof proposalsKey>>[] = active
    ? [{ queryKey: proposalsKey(projectId ?? ""), queryFn: () => listProjectProposals(projectId ?? "") }]
    : [];
  const results = useQueries({ queries }, client ?? IDLE_CLIENT);
  // Story 8.6 review fix 3: a failed listing is said, so the count is marked unknown rather than under-counted.
  return { data: results[0]?.data, isError: results[0]?.isError ?? false };
}

/** Marks the project's suggested changes stale, so an open Inbox loads them again (a WebSocket `inbox` frame, story 8.3). */
export function invalidateProposals(client: QueryClient | null | undefined, projectId: string): void {
  if (!client || !projectId) return;
  void client.invalidateQueries({ queryKey: proposalsKey(projectId) });
}

/** Puts the server's newer copy of one suggested change into the cached list, so the Inbox moves it at once. */
function replaceCached(client: QueryClient, projectId: string, proposal: ProposalRecord | undefined): void {
  if (!proposal?.proposalId) return;
  client.setQueryData<ProposalRecord[]>(proposalsKey(projectId), (list) =>
    list ? list.map((p) => (p.proposalId === proposal.proposalId ? proposal : p)) : list,
  );
}

/** One reason the server gave for refusing an accept (a validation issue or a readiness need, with its path). */
export interface AcceptRefusalIssue {
  code: string;
  path: string;
  message: string;
}

/**
 * Story 8.4: an accept the server refused, with the issues it listed. A partial accept that would add a blocking need
 * comes back as `VALIDATION_FAILED` with that need's code and path, so the page can say which one (AD-10).
 */
export class AcceptRefusedError extends StudioApiError {
  readonly issues: AcceptRefusalIssue[];
  constructor(status: number, code: string, message: string, issues: AcceptRefusalIssue[] = []) {
    super(status, code, message);
    this.name = "AcceptRefusedError";
    this.issues = issues;
  }
}

/** Accepts all changes (`opIds` absent) or the chosen ones; a refusal keeps its wire code and issues (AD-10). */
async function acceptOrThrow(projectId: string, proposalId: string, opIds?: string[], fromPhone = false) {
  const result = await acceptProjectProposal(projectId, proposalId, opIds, fromPhone);
  if (!result.ok) {
    const issues = (result.issues ?? []).map((i) => ({ code: String(i.code ?? ""), path: String(i.path ?? ""), message: String(i.message ?? "") }));
    throw new AcceptRefusedError(result.status, result.code ?? "REQUEST_FAILED", result.message, issues);
  }
  return result;
}

/** Accepts every change of a suggested change (no op selection: the server applies them all as one revision). */
export function useAcceptProposal(projectId: string, proposalId: string, { fromPhone = false }: { fromPhone?: boolean } = {}) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: reviewKey(projectId, proposalId, "accept"),
    // A refusal keeps its wire code, so the page shows the copy module's sentence for it (AD-10). Story 12.5: the phone
    // marks its accept, so studio-api refuses a risky one.
    mutationFn: () => acceptOrThrow(projectId, proposalId, undefined, fromPhone),
    onSuccess: (result) => replaceCached(client, projectId, result.proposal),
    // Story 8.3 review fix 1: the inbox frame of the write refetches; only a failure (no frame) refetches here.
    onError: () => invalidateProposals(client, projectId),
  });
}

/**
 * Story 8.4: accepts only the chosen changes (the existing partial accept, `opIds`). The server applies them as one
 * revision and marks the item partly accepted, or refuses a choice that would leave the project broken, and the item
 * then stays pending. It shares Accept all's mutation key, so `useReviewSaving` sees either one saving.
 */
export function useAcceptSelectedProposal(projectId: string, proposalId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: reviewKey(projectId, proposalId, "accept"),
    mutationFn: (opIds: string[]) => acceptOrThrow(projectId, proposalId, opIds),
    onSuccess: (result) => replaceCached(client, projectId, result.proposal),
    // Story 8.3 review fix 1: the inbox frame of the write refetches; only a failure (no frame) refetches here.
    onError: () => invalidateProposals(client, projectId),
  });
}

/** Rejects a suggested change; nothing in the project changes. */
export function useRejectProposal(projectId: string, proposalId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: reviewKey(projectId, proposalId, "reject"),
    mutationFn: () => rejectProjectProposal(projectId, proposalId),
    onSuccess: (result) => replaceCached(client, projectId, result.proposal),
    // Story 8.3 review fix 1: the inbox frame of the write refetches; only a failure (no frame) refetches here.
    onError: () => invalidateProposals(client, projectId),
  });
}
