import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import type { Op } from "@tangebricks/blueprint";
import { fetchActivityEvents, fetchProjectApprovals, fetchRevisionHistory, listProjectProposals } from "../api.ts";
import type { ActivityFeedEventPayload, ApprovalRequestRecord } from "../api.ts";
import type { ProposalRecord } from "@tangebricks/blueprint";
import type { RevisionSummary } from "../types.ts";
import { proposalsKey } from "./proposals.ts";

// Story 8.7 (AD-7; EXPERIENCE.md History): a project's history as one timeline. The changes (revisions, from the
// revisions endpoint, with their ops) and the deploys (the activity endpoint's deploy events) are merged into one list,
// newest first, and cached once per project under `['p', projectId, 'timeline']`. The filters (author, type, time) are
// derived from that one cached list when it is read (`select`), with the clock the caller passes, so a filter change
// never refetches and no time is baked into the cache; every filtered view also knows the full list (the author
// choices, a selected row a filter hides). No polling: the project WebSocket's frames invalidate it
// (`invalidateTimelineOnFrame`). History reads it, and Overview's Recent activity reuses it (story 8.8).
// Story 12.15: decided approval requests (approved, used or rejected) are entries too, by whoever decided them, under the
// Deploys type; and a change that came from an accepted suggestion names the person who accepted it (`acceptedBy`).

/** The most revisions the server returns in one request: blueprint-do clamps `limit` to 100. */
export const TIMELINE_REVISIONS = 100;
/** The most deploys the activity endpoint returns: it reads the newest 100 deployments. */
const TIMELINE_DEPLOYS = 100;

export interface TimelineActor {
  type: "human" | "agent";
  id: string;
  client?: string;
}

interface TimelineEntryBase {
  /** `rev:<n>` or `deploy:<deployId>`: unique across both kinds. */
  id: string;
  /** ISO time. */
  at: string;
  actor: TimelineActor;
  /** Who did it, as one key (`agent:<name>`, `user:<id>`): the author filter's value. */
  authorKey: string;
}

/** A change: one revision of the project. */
export interface TimelineChange extends TimelineEntryBase {
  kind: "change";
  revision: number;
  parentRevision: number;
  /** What the author wrote; plain titles come from the ops (src/pages/history). */
  summary: string;
  ops: Op[];
  /** Story 12.15: the change is an accepted suggestion; who accepted it (the author is the agent who suggested it). */
  acceptedBy?: TimelineActor;
}

/** A deploy (or a rollback) of a revision to an environment. */
export interface TimelineDeploy extends TimelineEntryBase {
  kind: "deploy";
  deployId: string;
  revision: number | null;
  env: string;
  /** The server's status word (succeeded, failed, ...). */
  status: string;
  /** The server's action (environment.deploy, deploy.rollback, ...). */
  action: string;
}

/** Story 12.15: an approval request someone decided: approved (and maybe already used) or rejected. */
export interface TimelineApproval extends TimelineEntryBase {
  kind: "approval";
  approvalId: string;
  decision: "approved" | "rejected";
  /** What the agent asked to do (deploy, promote, rollback, ...). */
  action: ApprovalRequestRecord["action"];
  env: string | null;
  revision: number;
  /** The agent that asked, by its name; null when the request names none. */
  requestedBy: string | null;
}

export type TimelineEntry = TimelineChange | TimelineDeploy | TimelineApproval;

export type TimelineType = "changes" | "deploys";
export type TimelineSince = "24h" | "7d" | "30d";

export interface TimelineFilters {
  /** An author key (`agent:<name>`, `user:<id>`). */
  author?: string;
  type?: TimelineType;
  since?: TimelineSince;
}

/** What is cached: the merged list, unfiltered. */
export interface TimelineData {
  /** Every entry loaded, newest first: only from the span both the revisions and the deploys cover. */
  all: TimelineEntry[];
  /** True when the project has history older than the entries loaded. */
  hasOlder: boolean;
}

export interface Timeline extends TimelineData {
  /** The entries the filters keep, newest first. */
  entries: TimelineEntry[];
  /** Everyone who appears in the timeline, in order of their newest entry. */
  authors: Array<{ key: string; actor: TimelineActor }>;
}

/** The author filter's key: an agent by its name, a person by their id. */
export function authorKeyOf(actor: TimelineActor): string {
  if (actor.type === "agent") return `agent:${(actor.client ?? actor.id).replace(/^agent:/, "")}`;
  return `user:${actor.id.replace(/^user:/, "")}`;
}

function actorOf(author: { type: "human" | "agent"; id: string; client?: string }): TimelineActor {
  const id = author.type === "human" ? author.id.replace(/^user:/, "") : author.id;
  return { type: author.type, id, ...(author.client ? { client: author.client } : {}) };
}

export function changeEntry(rev: RevisionSummary): TimelineChange {
  const actor = actorOf(rev.author);
  return {
    kind: "change",
    id: `rev:${rev.revision}`,
    at: rev.createdAt,
    actor,
    authorKey: authorKeyOf(actor),
    revision: rev.revision,
    parentRevision: typeof rev.parentRevision === "number" ? rev.parentRevision : Math.max(0, rev.revision - 1),
    summary: rev.summary ?? "",
    ops: (rev.ops ?? []) as unknown as Op[],
  };
}

/** A decided approval request as an entry; null for one nobody decided (pending, or expired undecided). */
export function approvalEntry(approval: ApprovalRequestRecord): TimelineApproval | null {
  const decision = approval.status === "rejected" ? "rejected" : approval.status === "approved" || approval.status === "consumed" ? "approved" : null;
  if (!decision || !approval.decidedAt) return null;
  const actor = actorOf({ type: "human", id: approval.decidedBy ?? "" });
  return {
    kind: "approval",
    id: `approval:${approval.approvalId}`,
    at: approval.decidedAt,
    actor,
    authorKey: authorKeyOf(actor),
    approvalId: approval.approvalId,
    decision,
    action: approval.action,
    env: approval.env,
    revision: approval.blueprintRev,
    requestedBy: approval.requestedBy.clientName,
  };
}

/** The changes with the person who accepted each suggested one (a proposal's `acceptedRev` and `reviewedBy`). */
export function withAcceptedBy(changes: readonly TimelineChange[], proposals: readonly Pick<ProposalRecord, "acceptedRev" | "reviewedBy">[]): TimelineChange[] {
  const reviewers = new Map<number, TimelineActor>();
  for (const p of proposals) {
    if (typeof p.acceptedRev === "number" && p.reviewedBy?.id) reviewers.set(p.acceptedRev, actorOf(p.reviewedBy));
  }
  return changes.map((c) => {
    const acceptedBy = c.actor.type === "agent" ? reviewers.get(c.revision) : undefined;
    return acceptedBy ? { ...c, acceptedBy } : c;
  });
}

export function deployEntry(event: ActivityFeedEventPayload): TimelineDeploy {
  const details = event.details ?? {};
  const actor = actorOf(event.actor);
  const deployId = typeof details.deployId === "string" && details.deployId ? details.deployId : event.id.replace(/^deploy_/, "");
  const env = typeof details.env === "string" ? details.env : typeof details.envName === "string" ? details.envName : "preview";
  return {
    kind: "deploy",
    id: `deploy:${deployId}`,
    at: event.timestamp,
    actor,
    authorKey: authorKeyOf(actor),
    deployId,
    revision: typeof event.revision === "number" ? event.revision : null,
    env,
    status: typeof details.status === "string" ? details.status : "",
    action: event.action,
  };
}

function timeOf(entry: TimelineEntry): number {
  const t = Date.parse(entry.at);
  return Number.isNaN(t) ? 0 : t;
}

const KIND_ORDER: Record<TimelineEntry["kind"], number> = { deploy: 0, approval: 1, change: 2 };

/**
 * Newest first; at the same moment a deploy comes before the approval that allowed it, and both before the change it
 * shipped; later revisions first.
 */
export function mergeTimeline(changes: readonly TimelineChange[], deploys: readonly (TimelineDeploy | TimelineApproval)[]): TimelineEntry[] {
  return [...changes, ...deploys].sort((a, b) => {
    const dt = timeOf(b) - timeOf(a);
    if (dt !== 0) return dt;
    if (a.kind !== b.kind) return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (a.kind === "change" && b.kind === "change") return b.revision - a.revision;
    return 0;
  });
}

const HOUR = 3_600_000;
const SINCE_MS: Record<TimelineSince, number> = { "24h": 24 * HOUR, "7d": 7 * 24 * HOUR, "30d": 30 * 24 * HOUR };

/** The entries the filters keep. `now` decides the time window. */
export function filterTimeline(entries: readonly TimelineEntry[], filters: TimelineFilters, now: number): TimelineEntry[] {
  const since = filters.since ? now - SINCE_MS[filters.since] : null;
  return entries.filter((e) => {
    if (filters.type === "changes" && e.kind !== "change") return false;
    if (filters.type === "deploys" && e.kind === "change") return false;
    if (filters.author && e.authorKey !== filters.author) return false;
    if (since !== null) {
      const t = Date.parse(e.at);
      if (!Number.isNaN(t) && t < since) return false;
    }
    return true;
  });
}

export function timelineAuthors(entries: readonly TimelineEntry[]): Timeline["authors"] {
  const seen = new Map<string, TimelineActor>();
  for (const e of entries) if (!seen.has(e.authorKey)) seen.set(e.authorKey, e.actor);
  return [...seen.entries()].map(([key, actor]) => ({ key, actor }));
}

/**
 * The merged list, kept to the span both sources cover. When the server has older revisions than the ones returned (or
 * returned as many deploys as it reads), an entry older than the oldest one loaded from that source is dropped, so the
 * list never shows deploys with no changes around them (or the reverse).
 */
export function windowTimeline(
  changes: readonly TimelineChange[],
  deploys: readonly TimelineDeploy[],
  older: { changes: boolean; deploys: boolean },
  approvals: readonly TimelineApproval[] = [],
): TimelineData {
  const oldest = (entries: readonly TimelineEntry[]) => (entries.length > 0 ? Math.min(...entries.map(timeOf)) : null);
  const floors = [older.changes ? oldest(changes) : null, older.deploys ? oldest(deploys) : null].filter((t): t is number => t !== null);
  const floor = floors.length > 0 ? Math.max(...floors) : null;
  const all = mergeTimeline(changes, [...deploys, ...approvals]).filter((e) => floor === null || timeOf(e) >= floor);
  return { all, hasOlder: older.changes || older.deploys };
}

/**
 * Loads the newest revisions and deploys, the approval requests and the suggested changes, and merges them. Any request
 * failing fails the timeline (it says so, with Retry), so a decision or an acceptor is never silently missing. The
 * suggested changes go through the shared proposals key, so a listing already in flight (the Inbox pop-up's, the
 * sidebar count's) is joined rather than sent twice.
 */
async function loadTimeline(client: QueryClient, projectId: string): Promise<TimelineData> {
  const [page, deploys, approvals, proposals] = await Promise.all([
    fetchRevisionHistory(projectId, { limit: TIMELINE_REVISIONS }),
    fetchActivityEvents(projectId, { type: "deploy", limit: TIMELINE_DEPLOYS }),
    fetchProjectApprovals(projectId),
    client.fetchQuery({ queryKey: proposalsKey(projectId), queryFn: () => listProjectProposals(projectId) }),
  ]);
  const shipped = deploys.filter((e) => e.type === "deploy").map(deployEntry);
  const decided = approvals.map(approvalEntry).filter((e): e is TimelineApproval => e !== null);
  const changes = withAcceptedBy(page.revisions.map(changeEntry), proposals);
  return windowTimeline(changes, shipped, { changes: page.hasMore, deploys: shipped.length >= TIMELINE_DEPLOYS }, decided);
}

/** `['p', projectId, 'timeline']`: one cached list per project, whatever the filters. */
export function timelineKey(projectId: string) {
  return ["p", projectId, "timeline"] as const;
}

/** The filtered view of the cached list, at `now` (the caller's clock, so the time filter moves with it). */
export function selectTimeline(data: TimelineData, filters: TimelineFilters, now: number): Timeline {
  return { ...data, entries: filterTimeline(data.all, filters, now), authors: timelineAuthors(data.all) };
}

/** The project's timeline, filtered at `now`. One request pair per project: a filter is applied to the cached list. */
export function useTimeline(projectId: string | null, filters: TimelineFilters, now: number) {
  const { author, type, since } = filters;
  const select = useCallback(
    (data: TimelineData) => selectTimeline(data, { ...(author ? { author } : {}), ...(type ? { type } : {}), ...(since ? { since } : {}) }, now),
    [author, type, since, now],
  );
  const client = useQueryClient();
  return useQuery({
    queryKey: timelineKey(projectId ?? ""),
    queryFn: () => loadTimeline(client, projectId ?? ""),
    enabled: Boolean(projectId),
    select,
  });
}

/** The audit log's prefix (src/data/audit.ts), kept here so a frame refreshes both. */
const auditPrefix = (projectId: string) => ["p", projectId, "audit"] as const;

/** Revisions this tab made itself (a revert), per project: their `revision` frame needs no second refresh. */
const ownRevisions = new Map<string, Set<number>>();

function hasRevision(client: QueryClient, projectId: string, revision: number): boolean {
  const data = client.getQueryData<TimelineData>(timelineKey(projectId));
  return Boolean(data?.all.some((e) => e.kind === "change" && e.revision === revision));
}

/** Refreshes the timeline and the audit log; `join` joins a load already in flight instead of restarting it. */
function refresh(client: QueryClient, projectId: string, join: boolean): void {
  const options = join ? { cancelRefetch: false } : {};
  void client.invalidateQueries({ queryKey: timelineKey(projectId) }, options);
  void client.invalidateQueries({ queryKey: auditPrefix(projectId) }, options);
}

/**
 * The person's own change made `revision`: the timeline is refreshed once. When its `revision` frame already refreshed
 * it, nothing more happens; when the frame comes after, it is skipped (`invalidateTimelineOnFrame`). A load in flight
 * is joined, never restarted.
 */
export function refreshAfterOwnRevision(client: QueryClient, projectId: string, revision: number): void {
  if (hasRevision(client, projectId, revision)) return;
  const mine = ownRevisions.get(projectId) ?? new Set<number>();
  mine.add(revision);
  ownRevisions.set(projectId, mine);
  refresh(client, projectId, true);
}

/**
 * The project WebSocket's frame handler calls this with each frame (useLiveProjectSync); kept apart from the handler's
 * branches, so it is one line there. A new revision or a deploy refreshes the timeline and the audit log. A reconnect
 * (`connected`) refreshes them once, joining a load already in flight; its `catchup` frame only lists revisions the
 * server had when it sent `connected`, so it adds nothing. The `revision` frame of this tab's own revert is skipped:
 * the revert already refreshed.
 */
export function invalidateTimelineOnFrame(client: QueryClient | null | undefined, projectId: string, frame: unknown): void {
  if (!client || !projectId || typeof frame !== "object" || frame === null) return;
  const { type, revision } = frame as { type?: unknown; revision?: unknown };
  if (type === "revision") {
    if (typeof revision === "number" && ownRevisions.get(projectId)?.delete(revision)) return;
    refresh(client, projectId, false);
  } else if (type === "deploy") {
    refresh(client, projectId, false);
  } else if (type === "inbox" && (frame as { kind?: unknown; event?: unknown }).kind === "approval" && (frame as { event?: unknown }).event === "decided") {
    // Story 12.15: a decided approval request is in the timeline. (An accepted suggestion makes a revision, whose own
    // frame refreshes it.)
    refresh(client, projectId, false);
  } else if (type === "connected") {
    // Nothing cached yet: the first load is still to come (or in flight), and it reads the current history.
    if (client.getQueryData(timelineKey(projectId)) === undefined) return;
    refresh(client, projectId, true);
  }
}
