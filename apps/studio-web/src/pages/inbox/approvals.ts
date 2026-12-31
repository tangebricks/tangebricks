import type { ApprovalRequestRecord } from "../../api.ts";
import { effectiveStatus } from "../../data/approvals.ts";
import { approvalTitle, envLabel, expiryLabel } from "../../copy/approvals.ts";
import { describeRestoreWindow } from "../../copy/restore.ts";
import type { BoundPlanItem, BoundPlanMigration, BoundPlanProps } from "../../ui/bound-plan.tsx";
import type { ListRowItem } from "../../ui/list-row.tsx";
import type { Status } from "../../ui/tag.tsx";
import { statusFace } from "../_shared/status-map.ts";

// Story 8.5 (EXPERIENCE.md Inbox, approval-request detail; AD-9): an approval request's page logic, kept pure so it is
// unit tested. What its row says (agent, kind, title, age, the server's Risky tag, the expiry countdown), its status as
// the reader sees it now (a pending request whose `expiresAt` has passed reads Expired before the server's frame says
// so), and the read-only plan it is bound to, built only from the summary the server stored with the request when the
// agent asked: nothing is planned again.

export function isApprovalPending(approval: ApprovalRequestRecord, now: number): boolean {
  return effectiveStatus(approval, now) === "pending";
}

/** Who asked: the agent's client name, else "Coding agent". */
export function requesterName(approval: ApprovalRequestRecord): string {
  const name = approval.requestedBy.clientName?.trim();
  return name ? name.replace(/^agent:/, "") : "Coding agent";
}

export function approvalRiskTag(approval: ApprovalRequestRecord): { status: "danger" | "neutral"; word: string } | null {
  const level = approval.risk?.level;
  if (level === "risky") return { status: "danger", word: "Risky" };
  if (level === "normal") return { status: "neutral", word: "Normal" };
  return null;
}

/** A done request's word: Approved, Rejected, Used or Expired; null while it waits. */
export function approvalOutcome(approval: ApprovalRequestRecord, now: number): { status: Status; word: string } | null {
  const status = effectiveStatus(approval, now);
  if (status === "pending") return null;
  // Story 13.4: the shared status table's face; a status Studio doesn't know reads "Unknown".
  const face = statusFace("approval", status);
  return { status: face.status, word: face.word };
}

/** The revision the request is about: the one its summary records, else the one it is bound to. */
export function approvalRevision(approval: ApprovalRequestRecord): number | null {
  const rev = approval.summary.revision;
  if (typeof rev === "number") return rev;
  return Number.isFinite(approval.blueprintRev) ? approval.blueprintRev : null;
}

/**
 * A list row: the title, then the agent and the kind; tags for the risk (only when risky) and, while it waits, the
 * expiry; the age at the end. Done requests lead with what happened.
 */
export function approvalRow(approval: ApprovalRequestRecord, now: number, age: (iso: string, now: number) => string): ListRowItem {
  const done = approvalOutcome(approval, now);
  const risk = approvalRiskTag(approval);
  const tags: ListRowItem["tags"] = [];
  if (risk && risk.status === "danger") tags.push(risk);
  if (!done) tags.push({ status: "neutral", word: expiryLabel(approval.expiresAt, now) });
  return {
    id: approval.approvalId,
    title: approvalTitle(approval.action, approval.env, approval.target),
    secondary: `${requesterName(approval)} · Approval request`,
    meta: age(approval.createdAt, now),
    tags,
    ...(done ? { status: done } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The bound plan, from the stored summary.

const asRecord = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const short = (hash: unknown) => (typeof hash === "string" && hash.length > 0 ? hash.slice(0, 12) : "");

function bytes(n: unknown): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "";
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

/** The areas of a names-only semantic diff (as the server records it) and what each holds, in plain words. */
const DIFF_AREAS: ReadonlyArray<[area: string, kind: string]> = [
  ["bricks", "Brick"],
  ["entities", "Data table"],
  ["workflows", "Workflow"],
  ["secretRefs", "Secret"],
];

interface PlanParts {
  creates: BoundPlanItem[];
  changes: BoundPlanItem[];
  removes: BoundPlanItem[];
}

/** What a recorded semantic diff creates, changes and removes; null when the summary records no diff. */
function partsOfDiff(diff: unknown): PlanParts | null {
  if (!diff || typeof diff !== "object") return null;
  const d = asRecord(diff);
  const parts: PlanParts = { creates: [], changes: [], removes: [] };
  for (const [area, kind] of DIFF_AREAS) {
    const sec = asRecord(d[area]);
    for (const name of strings(sec.added)) parts.creates.push({ kind, name });
    for (const name of strings(sec.updated)) parts.changes.push({ kind, name });
    for (const name of strings(sec.removed)) parts.removes.push({ kind, name });
  }
  const identity = asRecord(d.identity);
  if (typeof identity.from === "string" || typeof identity.to === "string") {
    parts.changes.push({ kind: "Sign-in", name: String(identity.to ?? ""), detail: `was ${String(identity.from ?? "none")}` });
  }
  // Story 3.1: the public page files, by path with size and hash.
  const assets = asRecord(d.assets);
  for (const f of Array.isArray(assets.added) ? assets.added.map(asRecord) : []) {
    parts.creates.push({ kind: "Public file", name: String(f.path ?? ""), detail: [bytes(f.size), short(f.sha256)].filter(Boolean).join(" · ") });
  }
  for (const f of Array.isArray(assets.changed) ? assets.changed.map(asRecord) : []) {
    parts.changes.push({
      kind: "Public file",
      name: String(f.path ?? ""),
      detail: [bytes(f.size), `${short(f.before)} to ${short(f.after)}`].filter(Boolean).join(" · "),
    });
  }
  for (const f of Array.isArray(assets.removed) ? assets.removed.map(asRecord) : []) {
    parts.removes.push({ kind: "Public file", name: String(f.path ?? ""), detail: short(f.sha256) });
  }
  // Story 6.13: imported APIs, with the host each may call.
  const integrations = asRecord(d.integrations);
  for (const i of Array.isArray(integrations.added) ? integrations.added.map(asRecord) : []) {
    parts.creates.push({ kind: "Imported API", name: String(i.app ?? ""), ...(typeof i.baseUrl === "string" ? { detail: `calls ${i.baseUrl}` } : {}) });
  }
  for (const app of strings(integrations.removed)) parts.removes.push({ kind: "Imported API", name: app });
  return parts;
}

/** The migrations the plan runs, with the SQL text when the summary holds it; null when it records none at all. */
function migrationsOf(summary: Record<string, unknown>): BoundPlanMigration[] | null {
  if (Array.isArray(summary.migrations)) {
    return summary.migrations.map(asRecord).map((m) => ({
      name: String(m.name ?? ""),
      sql: typeof m.sql === "string" ? m.sql : null,
      meta: [bytes(m.bytes), short(m.sha256) ? `sha256 ${short(m.sha256)}` : ""].filter(Boolean).join(" · "),
      destructive: m.destructive === true,
    }));
  }
  if (Array.isArray(summary.pendingMigrations)) {
    return strings(summary.pendingMigrations).map((name) => ({ name, sql: null, destructive: false }));
  }
  return null;
}

/** Whether the plan records its migrations (deploys and promotions do); other actions run no SQL. */
const RUNS_SQL = new Set(["deploy", "promote"]);

/** The deployments a rollback moves between, as [label, value] pairs (ids and full hashes). */
function deploymentFacts(approval: ApprovalRequestRecord): Array<[string, string]> {
  const s = approval.summary;
  const from = asRecord(s.from);
  const to = asRecord(s.to);
  const out: Array<[string, string]> = [];
  const fromId = typeof from.deploymentId === "string" ? from.deploymentId : typeof s.rollbackFromDeploymentId === "string" ? s.rollbackFromDeploymentId : null;
  if (fromId) out.push(["Live deployment", fromId]);
  if (typeof from.codeHash === "string") out.push(["Live code", from.codeHash]);
  if (typeof from.buildHash === "string") out.push(["Live build", from.buildHash]);
  const toId = typeof to.deploymentId === "string" ? to.deploymentId : typeof s.targetDeploymentId === "string" ? s.targetDeploymentId : null;
  if (toId) out.push(["Goes back to deployment", toId]);
  if (typeof to.codeHash === "string") out.push(["Code it goes back to", to.codeHash]);
  if (typeof to.buildHash === "string") out.push(["Build it goes back to", to.buildHash]);
  return out;
}

/** Hashes are shown short among the facts; these are the long ones in full, for the detail's Details. */
export function fullHashesOf(approval: ApprovalRequestRecord): Array<{ label: string; value: string }> {
  const hashes = deploymentFacts(approval).filter(([label]) => label !== "Live deployment" && label !== "Goes back to deployment");
  if (typeof approval.summary.buildHash === "string") hashes.push(["Build", approval.summary.buildHash]);
  return hashes.filter(([, value]) => value.length > 12).map(([label, value]) => ({ label, value }));
}

/**
 * The Cloudflare token a move to your own account would use, by its name only: the server binds a saved token by its
 * reference and an inline one by a fingerprint, and never stores the token itself.
 */
export function tokenLabel(token: unknown): string | null {
  if (typeof token !== "string" || token.length === 0) return null;
  if (token.startsWith("ref:")) return token.length > 4 ? `Saved token ${token.slice(4)}` : null;
  return "A token the agent sent (only its fingerprint is kept)";
}

/** What the plan is for, as facts: environment, revisions, plan action, build, and what the action points at. */
function planFacts(approval: ApprovalRequestRecord): Array<{ label: string; value: string }> {
  const s = approval.summary;
  const facts: Array<{ label: string; value: string }> = [];
  if (approval.env) facts.push({ label: "Environment", value: envLabel(approval.env) });
  const rev = approvalRevision(approval);
  if (rev !== null) facts.push({ label: "Revision", value: `Revision ${rev}` });
  if ("deployedRev" in s) facts.push({ label: "Live now", value: typeof s.deployedRev === "number" ? `Revision ${s.deployedRev}` : "Nothing live yet" });
  if (typeof s.targetRevision === "number") facts.push({ label: "Back to", value: `Revision ${s.targetRevision}` });
  if (typeof s.planAction === "string") facts.push({ label: "Plan", value: s.planAction });
  if (typeof s.promotedFromEnv === "string") facts.push({ label: "From", value: envLabel(s.promotedFromEnv) });
  if (typeof s.mode === "string" && approval.action === "import") facts.push({ label: "Import", value: s.mode });
  if (Array.isArray(s.changedMetadata) && s.changedMetadata.length > 0) facts.push({ label: "Also changes", value: s.changedMetadata.map(String).join(", ") });
  const rollbackKind = asRecord(s.rollback).kind;
  if (rollbackKind === "code") facts.push({ label: "Data", value: "Kept (code only)" });
  else if (rollbackKind === "code_and_data") facts.push({ label: "Data", value: "Restored to a snapshot" });
  // Review fix 4: a rollback names the deployment live now and the one it goes back to, with their code and build.
  for (const [label, value] of deploymentFacts(approval)) facts.push({ label, value: label.endsWith("deployment") ? value : short(value) });
  if (typeof s.accountId === "string")
    facts.push({ label: "Cloudflare account", value: typeof s.accountName === "string" ? `${s.accountName} (${s.accountId})` : s.accountId });
  const token = tokenLabel(s.token);
  if (token) facts.push({ label: "Cloudflare token", value: token });
  if (s.deployProduction === true) facts.push({ label: "Production", value: "Also deploys production" });
  if (typeof s.destructiveWarnings === "number" && s.destructiveWarnings > 0) {
    facts.push({
      label: "Destructive migrations",
      value: s.confirmDestructive === true ? `${s.destructiveWarnings}, confirmed by the agent` : String(s.destructiveWarnings),
    });
  }
  if (typeof s.buildHash === "string") facts.push({ label: "Build", value: short(s.buildHash) });
  return facts;
}

/** Each setting an import or a revert changes, before and after. */
function settingsOf(s: Record<string, unknown>): PlanParts["changes"] {
  const text = (value: unknown) => (typeof value === "string" ? value || "empty" : "not set");
  const changed = Array.isArray(s.changedSettings) ? s.changedSettings.map(asRecord) : [];
  const more = typeof s.moreChangedSettings === "number" ? s.moreChangedSettings : 0;
  return [
    ...changed.map((c) => ({ kind: "Setting", name: `${String(c.of)}: ${String(c.setting)}`, detail: `${text(c.before)} → ${text(c.after)}` })),
    ...(more > 0 ? [{ kind: "Setting", name: `and ${more} more`, detail: "too many to list here; ask the agent for a smaller change" }] : []),
  ];
}

/** The bound plan's props (without its label and copy), from what the request recorded. */
export function boundPlanOf(approval: ApprovalRequestRecord): Pick<BoundPlanProps, "facts" | "creates" | "changes" | "removes" | "sql"> {
  const s = approval.summary;
  const parts = partsOfDiff(s.diff);
  // Story 1.19: platform-made secrets a preview deploy generates (names only) are part of what is approved.
  const generated = strings(s.generateSecrets).map((name) => ({ kind: "Secret", name, detail: "generated by Studio" }));
  const fromPreview = strings(s.secretsFromPreview).map((name) => ({ kind: "Secret", name, detail: "Preview's value, used in Production too" }));
  const secrets = [...generated, ...fromPreview];
  const creates = parts ? [...parts.creates, ...secrets] : secrets.length > 0 ? secrets : null;
  const migrations = migrationsOf(s);
  return {
    facts: planFacts(approval),
    creates,
    changes: parts ? [...parts.changes, ...settingsOf(s)] : null,
    removes: parts ? parts.removes : null,
    sql: migrations ?? (RUNS_SQL.has(approval.action) ? null : []),
  };
}

/**
 * Story 6.2: the major brick upgrades the request acknowledges, as the server recorded them: `<brick>: <from> → <to>
 * (major)`. An entry with no matching move is not needed by this plan; an older request recorded only the list. Each
 * line once.
 */
export function acknowledgedMajorLines(approval: ApprovalRequestRecord): string[] {
  const s = approval.summary;
  const lines = Array.isArray(s.acknowledgedMajors)
    ? (s.acknowledgedMajors as Array<{ acknowledge?: unknown; brick?: unknown; from?: unknown; to?: unknown }>).map((m) =>
        typeof m.brick === "string" && typeof m.from === "string" && typeof m.to === "string"
          ? `${m.brick}: ${m.from} → ${m.to} (major)`
          : `${String(m.acknowledge)} (no major in this plan)`,
      )
    : Array.isArray(s.acknowledgeUpgrades)
      ? (s.acknowledgeUpgrades as unknown[]).map((acknowledge) => `${String(acknowledge)} (details not recorded)`)
      : [];
  return [...new Set(lines)];
}

/**
 * Story 6.4: a rollback that restores the data: the loss window, worked out now from the bookmark's time (the request
 * may have waited), and the retention warning the server recorded. Null for a code-only rollback.
 */
export function dataRestoreOf(approval: ApprovalRequestRecord, now: number): { sentence: string; retentionWarning: string | null } | null {
  const s = approval.summary;
  const rollback = asRecord(s.rollback);
  const restore = asRecord(s.dataRestore);
  if (rollback.kind !== "code_and_data" || !s.dataRestore) return null;
  const sentence =
    typeof restore.takenAt === "string"
      ? describeRestoreWindow(restore.takenAt, now).sentence
      : typeof restore.lossWindow === "string"
        ? restore.lossWindow
        : null;
  if (!sentence) return null;
  return { sentence, retentionWarning: typeof restore.retentionWarning === "string" ? restore.retentionWarning : null };
}

/**
 * Story 14.54: the timed jobs that start with the request, each in the words the agent was given: what the approver says yes
 * to is that they run. Empty when none start.
 */
export function timedJobsOf(approval: ApprovalRequestRecord): Array<{ id: string; does: string }> {
  const jobs = approval.summary.timedJobs;
  return Array.isArray(jobs) ? jobs.map(asRecord).map((j) => ({ id: String(j.id ?? ""), does: String(j.does ?? j.id ?? "") })) : [];
}

/** Public page files change: the reviewer should read the code (story 3.1). */
export function asksForCodeReview(approval: ApprovalRequestRecord): boolean {
  return asRecord(asRecord(approval.summary.diff).assets).requiresHumanApproval === true;
}

/** Actions whose public page files are those of the revision they put live. */
const DEPLOYS_A_REVISION = new Set(["deploy", "promote", "sandbox_deploy"]);

/**
 * Review fix 1: the History revision where a request's public page files can be read, compared with the revision live
 * now when the summary records one; null when the request deploys no revision.
 */
export function codeReviewTarget(approval: ApprovalRequestRecord): { revision: number; compare: number | null } | null {
  if (!DEPLOYS_A_REVISION.has(approval.action)) return null;
  const revision = approvalRevision(approval);
  if (revision === null || revision < 1) return null;
  const live = approval.summary.deployedRev;
  return { revision, compare: typeof live === "number" && live !== revision ? live : null };
}
