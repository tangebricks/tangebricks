import type { PlainSummary } from "@tangebricks/blueprint";
import { AUDIT_ACTION_WORDS } from "../../copy/audit.ts";
import { changeCount, describeChange } from "../../copy/changes.ts";
import type { ChangeNames } from "../../copy/change-names.ts";
import type { StudioAuditLogEntry } from "../../api.ts";
import { UNKNOWN_AGENT, authorDisplayName } from "../../data/people.ts";
import type { People } from "../../data/people.ts";
import type { TimelineActor, TimelineApproval, TimelineChange, TimelineDeploy, TimelineEntry } from "../../data/timeline.ts";
import type { ListRowItem } from "../../ui/list-row.tsx";
import type { Status } from "../../ui/tag.tsx";
import { statusFace } from "./status-map.ts";

// Story 8.7: History's page logic, kept pure so it is unit tested. What a timeline row says (a plain title, the type,
// who and when), the words for a deploy and its outcome, who an author is ("You", an agent's name), and what the audit
// log's actions mean in plain words. UI copy uses the plain names (EXPERIENCE.md Voice and Tone); revision numbers and
// raw ids stay as the server sent them.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "Just now", "5 min ago", "3 h ago", "2 d ago"; the absolute time goes in a tooltip. */
export function relativeAge(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const elapsed = Math.max(0, now - at);
  if (elapsed < MINUTE) return "Just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} h ago`;
  return `${Math.floor(elapsed / DAY)} d ago`;
}

/** The absolute time, for a tooltip; nothing for a time that does not parse. */
export function absoluteTime(iso: string): string | undefined {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? undefined : at.toLocaleString();
}

/**
 * Who did it: "You" for the signed-in person, an agent by its name, anyone else by their name or their email's local
 * part (story 12.15: never their id; data/people.ts).
 */
export function authorName(actor: TimelineActor, userId: string | null, people?: People): string {
  return authorDisplayName(actor, userId, people);
}

/** Who an author key (`agent:<name>`, `user:<id>`) names, for an author in the URL the loaded timeline doesn't list. */
export function authorKeyName(key: string, userId: string | null, people?: People): string {
  if (key.startsWith("agent:")) return authorName({ type: "agent", id: key }, userId, people);
  return authorName({ type: "human", id: key }, userId, people);
}

/**
 * Story 12.15: who a change is credited to. An accepted suggestion names both ("Suggested by Claude Desktop, accepted by
 * You"); any other change, its author.
 */
export function changeCredit(change: Pick<TimelineChange, "actor" | "acceptedBy">, userId: string | null, people?: People): string {
  const author = authorName(change.actor, userId, people);
  if (!change.acceptedBy) return author;
  return `Suggested by ${author}, accepted by ${authorName(change.acceptedBy, userId, people)}`;
}

const REVERT = /^Revert to (?:revision |r)(\d+)\b/;

/** A change's plain title: what it does, from its ops ("Add the invoices data table and 1 more change"). */
export function changeTitle(change: Pick<TimelineChange, "summary" | "ops">, names?: ChangeNames): string {
  const revert = REVERT.exec(change.summary);
  if (revert) return `Went back to revision ${revert[1]}`;
  const [first] = change.ops;
  if (!first) return change.summary.trim() || "Changed nothing";
  const rest = change.ops.length - 1;
  return rest === 0 ? describeChange(first, names) : `${describeChange(first, names)} and ${rest} more ${rest === 1 ? "change" : "changes"}`;
}

/** An environment in a sentence: "production", "preview", "the sandbox". */
export function envWords(env: string): string {
  if (env === "sandbox") return "the sandbox";
  return env || "an environment";
}

/**
 * How a deploy ended, as a status tag, from the shared status table (story 13.4): failed, running, cancelled, timed out
 * or unknown each get their tag; only a deploy that succeeded needs none.
 */
export function deployOutcome(deploy: Pick<TimelineDeploy, "status">): { status: Status; word: string } | null {
  const face = statusFace("deploy", deploy.status);
  return face.success ? null : { status: face.status, word: face.word };
}

/** A deploy's result as a tag, success included: the detail pages show it in every case, as Deploys does. */
export function deployResult(deploy: Pick<TimelineDeploy, "status">): { status: Status; word: string } {
  const face = statusFace("deploy", deploy.status);
  return { status: face.status, word: face.word };
}

function isRollback(deploy: Pick<TimelineDeploy, "action">): boolean {
  return deploy.action.includes("rollback");
}

/**
 * A deploy's plain title, true to how it ended: "Deployed revision 4 to production" only when it succeeded; "Deploying
 * revision 4 to production failed", "... was refused" (not allowed, or turned down by its checks), "... was cancelled",
 * "... timed out", "Deploying revision 4 to production" while it runs, and "... ended in an unknown state" when Studio
 * can't tell. Rollbacks read the same way.
 */
export function deployTitle(deploy: Pick<TimelineDeploy, "revision" | "env" | "status" | "action">): string {
  const rev = deploy.revision !== null ? `revision ${deploy.revision}` : "the project";
  const env = envWords(deploy.env);
  const face = statusFace("deploy", deploy.status);
  const rollback = isRollback(deploy);
  if (face.success) return rollback ? `Rolled back ${env} to ${rev}` : `Deployed ${rev} to ${env}`;
  const doing = rollback ? `Rolling back ${env} to ${rev}` : `Deploying ${rev} to ${env}`;
  if (!face.known) return `${doing} ended in an unknown state`;
  if (face.status === "info") return doing;
  if (face.key === "forbidden" || face.key === "validation_failed") return `${doing} was refused`;
  if (face.status === "danger") return `${doing} failed`;
  if (face.key === "timed_out" || face.key === "timeout") return `${doing} timed out`;
  return `${doing} was cancelled`;
}

/** What an approval request asked for, after "Approved" or "Rejected" ("deploying revision 4 to production"). */
function approvalAsk(approval: Pick<TimelineApproval, "action" | "env" | "revision">): string {
  const rev = `revision ${approval.revision}`;
  const env = approval.env ? envWords(approval.env) : null;
  switch (approval.action) {
    case "deploy":
      return env ? `deploying ${rev} to ${env}` : `deploying ${rev}`;
    case "promote":
      return env ? `promoting ${rev} to ${env}` : `promoting ${rev}`;
    case "rollback":
      return env ? `rolling back ${env}` : "a rollback";
    case "revert":
      return `going back to ${rev}`;
    case "sandbox_deploy":
      return `deploying ${rev} to the sandbox`;
    case "promote_to_byoc":
      return "moving the sandbox to your Cloudflare account";
    case "import":
      return "importing a blueprint over this project";
    default:
      return `a request to ${String(approval.action).replace(/_/g, " ")}`;
  }
}

/** Story 12.15: a decided approval request's plain title ("Approved deploying revision 4 to production"). */
export function approvalTitle(approval: Pick<TimelineApproval, "decision" | "action" | "env" | "revision">): string {
  return `${approval.decision === "approved" ? "Approved" : "Rejected"} ${approvalAsk(approval)}`;
}

/** Who asked for an approval: the agent's name, or "A coding agent". */
export function approvalRequester(approval: Pick<TimelineApproval, "requestedBy">): string {
  return approval.requestedBy?.trim() || UNKNOWN_AGENT;
}

function entryTitle(entry: TimelineEntry, names?: ChangeNames): string {
  if (entry.kind === "change") return changeTitle(entry, names);
  if (entry.kind === "approval") return approvalTitle(entry);
  return deployTitle(entry);
}

function entrySecondary(entry: TimelineEntry, userId: string | null, people: People | undefined): string {
  if (entry.kind === "change") return `Change · ${changeCredit(entry, userId, people)} · revision ${entry.revision}`;
  const who = authorName(entry.actor, userId, people);
  if (entry.kind === "approval") return `Approval · ${who} · asked by ${approvalRequester(entry)}`;
  return `Deploy · ${who}`;
}

/** A decided approval's tag, from the shared status table (story 13.4), so History and the Inbox word it alike. */
export function approvalResult(approval: Pick<TimelineApproval, "decision">): { status: Status; word: string } {
  const face = statusFace("approval", approval.decision);
  return { status: face.status, word: face.word };
}

/** A timeline row: the plain title; the type, who (and who accepted or asked) and the revision; the age at the end. */
export function timelineRow(entry: TimelineEntry, userId: string | null, now: number, people?: People, names?: ChangeNames): ListRowItem {
  const outcome = entry.kind === "deploy" ? deployOutcome(entry) : entry.kind === "approval" && entry.decision === "rejected" ? approvalResult(entry) : null;
  return {
    id: entry.id,
    title: entryTitle(entry, names),
    secondary: entrySecondary(entry, userId, people),
    meta: relativeAge(entry.at, now),
    ...(outcome ? { status: outcome } : {}),
  };
}

/** The list row id of a selection: a revision (the path), a deploy (`?deploy=`) or an approval (`?approval=`). */
export function selectedRowId(revision: string | null, deploy: string | undefined, approval?: string): string | null {
  if (revision !== null) return `rev:${revision}`;
  if (deploy) return `deploy:${deploy}`;
  return approval ? `approval:${approval}` : null;
}

/** The newest revision in the timeline: the only one Undo is offered on. */
export function latestRevision(entries: readonly TimelineEntry[]): number | null {
  let latest: number | null = null;
  for (const e of entries) if (e.kind === "change" && (latest === null || e.revision > latest)) latest = e.revision;
  return latest;
}

/** A plain summary as one sentence ("Adds the table Invoices"), lower-cased to follow "This ...". */
function lowerFirst(sentence: string): string {
  return sentence.length === 0 ? sentence : sentence.charAt(0).toLowerCase() + sentence.slice(1);
}

/** What a revert to `target` does, for its confirm: the plain summary of the change from the latest revision to it. */
export function revertConsequence(target: number, latest: number, summary: PlainSummary | null): string {
  const after = latest - target;
  const kept = `The ${changeCount(after)} made after revision ${target} ${after === 1 ? "stays" : "stay"} in History.`;
  if (!summary || summary.sentence === "Changes nothing") return `Studio makes a new revision that puts your app back as it was at revision ${target}. ${kept}`;
  return `Studio makes a new revision that ${lowerFirst(summary.sentence)}. ${kept}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// The audit log.

/** What an audit entry's action means, in plain words; an action we have no words for is read out from its name. */
export function auditActionWords(action: string): string {
  const known = AUDIT_ACTION_WORDS.find(([prefix]) => action.startsWith(prefix));
  if (known) return known[1];
  const words = action.replace(/[._]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Recorded an action";
}

/** Who an audit entry names: "You", an agent by its name, anyone else by their name (story 12.15: never their id). */
export function auditActorName(entry: Pick<StudioAuditLogEntry, "actor" | "actorId" | "actorType">, userId: string | null, people?: People): string {
  const raw = entry.actor || entry.actorId || "";
  if (entry.actorType === "agent" || raw.startsWith("agent:")) return authorDisplayName({ type: "agent", id: raw }, userId, people);
  if (userId !== null && entry.actorId === userId) return "You";
  return authorDisplayName({ type: "human", id: entry.actorId || raw }, userId, people);
}
