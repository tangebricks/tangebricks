import type { ApprovalRequestRecord } from "../../api.ts";
import { changeCount } from "../../copy/changes.ts";
import type { ProposalRecord } from "../../types.ts";
import type { ListRowItem } from "../../ui/list-row.tsx";
import { approvalRow, isApprovalPending } from "./approvals.ts";
import { relativeAge } from "../../copy/time.ts";

// Story 8.1: the Inbox's page logic, kept pure so it is unit tested. Which items a filter shows and in what order
// (newest first), and what a row says: the title, the agent, the change count and the age. Story 8.4: the Risky tag
// and the risky filter, both read from the risk the server put on the item (AD-9; the UI never works risk out). Story
// 8.5: approval requests join the list (`inboxEntries`), and the kind filter keeps all, only suggestions or only
// approvals.

export type InboxShow = "pending" | "done";
export type InboxFilter = "all" | "risky";
export type InboxKind = "all" | "suggestions" | "approvals";

/** True when the server marked the item risky. */
export function isRisky(proposal: ProposalRecord): boolean {
  return proposal.risk?.level === "risky";
}

/** The risk as a tag: Risky (danger) or Normal; null when the server gave none. */
export function riskTag(proposal: ProposalRecord): { status: "danger" | "neutral"; word: string } | null {
  const level = proposal.risk?.level;
  if (level === "risky") return { status: "danger", word: "Risky" };
  if (level === "normal") return { status: "neutral", word: "Normal" };
  return null;
}

export function isPending(proposal: ProposalRecord): boolean {
  return proposal.status === "pending";
}

/**
 * The items a filter shows, newest first: pending ones, or (`show=done`) the accepted and rejected ones; with
 * `filter=risky`, only those the server marked risky.
 */
export function inboxItems(proposals: readonly ProposalRecord[], show: InboxShow, filter: InboxFilter = "all"): ProposalRecord[] {
  return proposals
    .filter((p) => (show === "done" ? !isPending(p) : isPending(p)))
    .filter((p) => filter === "all" || isRisky(p))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

/** The title: the summary's first line (the full summary shows in the detail). */
export function proposalTitle(proposal: ProposalRecord): string {
  const first = (proposal.summary ?? "").split(/\r?\n/)[0]?.trim() ?? "";
  return first.length > 0 ? first : "Suggested change";
}

/** Who suggested it: the agent's name, "You" for the signed-in person, or the person's id. */
export function proposerName(proposal: ProposalRecord, userId: string | null): string {
  const actor = proposal.actor;
  if (actor.type === "agent") return (actor.client ?? actor.id).replace(/^agent:/, "") || "Coding agent";
  return userId !== null && actor.id === userId ? "You" : actor.id;
}

/** What happened to a done item, as its status word. */
export function outcome(proposal: ProposalRecord): { status: "ok" | "neutral"; word: string } | null {
  switch (proposal.status) {
    case "accepted":
      return { status: "ok", word: "Accepted" };
    case "partially_accepted":
      return { status: "ok", word: "Partly accepted" };
    case "rejected":
      return { status: "neutral", word: "Rejected" };
    default:
      return null;
  }
}

/**
 * A list row: the title, then the agent; tags for the risk (only when risky) and the change count; the age at the end.
 * Done items lead with what happened.
 */
export function inboxRow(proposal: ProposalRecord, userId: string | null, now: number): ListRowItem {
  const done = outcome(proposal);
  const risk = riskTag(proposal);
  return {
    id: proposal.proposalId,
    title: proposalTitle(proposal),
    secondary: proposerName(proposal, userId),
    meta: relativeAge(proposal.createdAt, now),
    tags: [...(risk && isRisky(proposal) ? [risk] : []), { status: "neutral" as const, word: changeCount(proposal.ops.length) }],
    ...(done ? { status: done } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Story 8.5: suggested changes and approval requests in one list.

/** One Inbox item: a suggested change or an approval request. */
export type InboxEntry =
  | { kind: "proposal"; id: string; createdAt: string; proposal: ProposalRecord }
  | { kind: "approval"; id: string; createdAt: string; approval: ApprovalRequestRecord };

const proposalEntry = (proposal: ProposalRecord): InboxEntry => ({ kind: "proposal", id: proposal.proposalId, createdAt: proposal.createdAt, proposal });
const approvalEntry = (approval: ApprovalRequestRecord): InboxEntry => ({ kind: "approval", id: approval.approvalId, createdAt: approval.createdAt, approval });

/**
 * The items a view shows, newest first: suggested changes and approval requests (or one kind of them), pending ones or
 * (`show=done`) those decided, used or expired; with `filter=risky`, only those the server marked risky. A pending
 * request whose expiry has passed (`now`) counts as done.
 */
export function inboxEntries(
  proposals: readonly ProposalRecord[],
  approvals: readonly ApprovalRequestRecord[],
  show: InboxShow,
  filter: InboxFilter,
  kind: InboxKind,
  now: number,
): InboxEntry[] {
  const entries: InboxEntry[] = [];
  if (kind !== "approvals") entries.push(...inboxItems(proposals, show, filter).map(proposalEntry));
  if (kind !== "suggestions") {
    for (const a of approvals) {
      if ((show === "done") === isApprovalPending(a, now)) continue;
      if (filter === "risky" && a.risk?.level !== "risky") continue;
      entries.push(approvalEntry(a));
    }
  }
  return entries.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

/** The selected item among every item (any status), by its raw server id: approval requests first, then suggestions. */
export function findEntry(proposals: readonly ProposalRecord[], approvals: readonly ApprovalRequestRecord[], id: string): InboxEntry | null {
  const approval = approvals.find((a) => a.approvalId === id);
  if (approval) return approvalEntry(approval);
  const proposal = proposals.find((p) => p.proposalId === id);
  return proposal ? proposalEntry(proposal) : null;
}

/** A row of the mixed list: the kind joins the agent on the second line. */
export function entryRow(entry: InboxEntry, userId: string | null, now: number): ListRowItem {
  if (entry.kind === "approval") return approvalRow(entry.approval, now, relativeAge);
  const row = inboxRow(entry.proposal, userId, now);
  return { ...row, secondary: `${row.secondary ?? ""} · Suggested change` };
}
