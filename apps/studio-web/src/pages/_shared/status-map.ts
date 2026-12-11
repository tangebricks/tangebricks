import { APPROVAL_OUTCOME } from "../../copy/approvals.ts";
import { STATUS_WORDS } from "../../copy/connections.ts";
import { DEPLOYS_COPY, HEALTH_WORDS } from "../../copy/deploys.ts";
import { PHONE_WORKFLOWS_COPY } from "../../copy/phone.ts";
import { RUNS_COPY } from "../../copy/workflows.ts";
import type { Status } from "../../ui/tag.tsx";

// Story 13.4 (EXPERIENCE.md, honest UI): the one table of statuses Studio shows. For each kind of thing that has a
// status (a deploy, the sandbox, the Cloudflare token, an approval request, a workflow run and a run's step), each status
// the server can send maps to its word, its tone, and whether it counts as live (serving now) or as a success. A status
// the table does not know (or an empty one) is "Unknown" with a neutral tone, never live and never a success: Studio
// never claims more than it knows. Pages read faces from here; none keeps its own copy of the table.

export type StatusKind = "deploy" | "sandbox" | "token" | "approval" | "run" | "step";

export interface StatusFace {
  /** The status as the table knows it ("succeeded"), or "unknown". */
  key: string;
  /** The tag's tone. */
  status: Status;
  /** The word beside the tone. */
  word: string;
  /** False for a status the table does not know. */
  known: boolean;
  /** It is serving or running now (a live sandbox, an active token); a deploy is live only through `liveDeployIndex`. */
  live: boolean;
  /** It ended well (a deploy or run that succeeded, an approval that was approved or used). */
  success: boolean;
}

type Row = Omit<StatusFace, "key" | "known">;

const row = (status: Status, word: string, flags: { live?: boolean; success?: boolean } = {}): Row => ({
  status,
  word,
  live: flags.live ?? false,
  success: flags.success ?? false,
});

/** The word for a status Studio does not know. */
const UNKNOWN_STATUS_WORD = "Unknown";

const R = DEPLOYS_COPY.results;

/** Every status the server sends for each kind, with its face. Aliases the server has used are listed as their own rows. */
export const STATUS_TABLE: Record<StatusKind, Readonly<Record<string, Row>>> = {
  deploy: {
    pending: row("info", R.pending!),
    queued: row("info", R.pending!),
    running: row("info", R.running!),
    started: row("info", R.running!),
    in_progress: row("info", R.running!),
    // Story 13.4: only "succeeded" is a success, as studio-api's rollback-target.ts accepts only it.
    succeeded: row("ok", R.succeeded!, { success: true }),
    failed: row("danger", R.failed!),
    error: row("danger", R.failed!),
    errored: row("danger", R.failed!),
    refused: row("danger", R.failed!),
    rejected: row("danger", R.failed!),
    // What studio-api's audit log records for a deploy, promote or rollback it turned down (DEPLOY_AUDIT_STATUSES).
    forbidden: row("danger", R.forbidden!),
    validation_failed: row("danger", R.refused!),
    cancelled: row("neutral", R.cancelled!),
    canceled: row("neutral", R.cancelled!),
    timed_out: row("warn", R.timedOut!),
    timeout: row("warn", R.timedOut!),
  },
  sandbox: {
    active: row("ok", HEALTH_WORDS.running, { live: true }),
    expired: row("warn", HEALTH_WORDS.expired),
    promoted: row("neutral", HEALTH_WORDS.moved),
    destroyed: row("neutral", HEALTH_WORDS.destroyed),
  },
  token: {
    active: row("ok", STATUS_WORDS.connected, { live: true }),
    expired: row("warn", STATUS_WORDS.expired),
    revoked: row("danger", STATUS_WORDS.revoked),
  },
  approval: {
    pending: row("info", "Waiting"),
    approved: row(APPROVAL_OUTCOME.approved.status, APPROVAL_OUTCOME.approved.word, { success: true }),
    consumed: row(APPROVAL_OUTCOME.consumed.status, APPROVAL_OUTCOME.consumed.word, { success: true }),
    rejected: row(APPROVAL_OUTCOME.rejected.status, APPROVAL_OUTCOME.rejected.word),
    expired: row(APPROVAL_OUTCOME.expired.status, APPROVAL_OUTCOME.expired.word),
  },
  run: {
    queued: row("neutral", RUNS_COPY.status.queued),
    running: row("info", RUNS_COPY.status.running, { live: true }),
    succeeded: row("ok", RUNS_COPY.status.succeeded, { success: true }),
    failed: row("danger", RUNS_COPY.status.failed),
  },
  step: {
    queued: row("neutral", PHONE_WORKFLOWS_COPY.stepStatus.queued!),
    running: row("info", PHONE_WORKFLOWS_COPY.stepStatus.running!, { live: true }),
    succeeded: row("ok", PHONE_WORKFLOWS_COPY.stepStatus.succeeded!, { success: true }),
    failed: row("danger", PHONE_WORKFLOWS_COPY.stepStatus.failed!),
    skipped: row("neutral", PHONE_WORKFLOWS_COPY.stepStatus.skipped!),
  },
};

/** A status's face; anything the table does not know is neutral "Unknown", never live, never a success. */
export function statusFace(kind: StatusKind, raw: string | null | undefined): StatusFace {
  const key = (raw ?? "").trim().toLowerCase();
  const known = Object.hasOwn(STATUS_TABLE[kind], key) ? STATUS_TABLE[kind][key] : undefined;
  if (!known) return { key: "unknown", status: "neutral", word: UNKNOWN_STATUS_WORD, known: false, live: false, success: false };
  return { key, ...known, known: true };
}

/** True only for a deploy whose status says it worked. */
export function deploySucceeded(status: string | null | undefined): boolean {
  return statusFace("deploy", status).success;
}

/**
 * Which deploy in a newest-first history is live: the newest one that succeeded. A failed, cancelled, timed-out, running
 * or unknown deploy never serves, so it is never live; -1 when none succeeded.
 */
export function liveDeployIndex(deployments: ReadonlyArray<{ status: string }>): number {
  return deployments.findIndex((d) => deploySucceeded(d.status));
}

/**
 * The deploy a Roll back returns to from a newest-first history: the last successful deploy before the live one. Never a
 * deploy that did not succeed, and nothing when there is no live deploy or no earlier success.
 */
export function rollbackTarget<T extends { status: string }>(deployments: readonly T[] | undefined): T | null {
  if (!deployments) return null;
  const live = liveDeployIndex(deployments);
  if (live < 0) return null;
  return deployments.slice(live + 1).find((d) => deploySucceeded(d.status)) ?? null;
}
