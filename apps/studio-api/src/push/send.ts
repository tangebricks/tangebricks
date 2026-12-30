import type { D1Like } from "@tangebricks/sdk";
import { effectiveRateLimit, hitRateLimit, rateLimitStorageKey } from "@tangebricks/sdk";
import type { InboxFrame } from "../inbox-events.ts";
import { encryptPushMessage } from "./encrypt.ts";
import type { PushBytes } from "./encrypt.ts";
import { buildPushPayload } from "./payload.ts";
import { PUSH_HOST_SUFFIXES, PUSH_HOSTS, canonicalPushEndpoint, prunePushSubscriptions } from "./subscriptions.ts";
import { vapidConfig } from "./vapid-config.ts";
import type { VapidEnv } from "./vapid-config.ts";
import { vapidAuthorization } from "./vapid-jwt.ts";
import { orgSuspendedSql, personSuspendedSql } from "../suspension-sql.ts";

// Story 12.7 (architecture AD-8; epic R9, R10): a new Inbox item reaches the subscribed devices of the people who can
// act on it.
//
// The project's Blueprint DO hands every inbox frame it delivers to an InboxPusher (both the DO's own emits and the
// worker's, through /inbox-broadcast), so emitInboxEvent's call sites don't change. Only `created` events push. The
// send runs in the DO's waitUntil and every error is caught: it never slows or fails the write that emitted the event.
//
// Each send, in order:
//   1. the org's expired, stale and removed-member subscriptions are deleted (12.2's rule);
//   2. recipients are read now: owners, admins and builders of the project's org (viewers get none) whose row was made
//      with the current VAPID key (12.3 rotation) and points at an allowed push host, both filtered in SQL before the
//      PUSH_DEVICES_PER_EVENT limit, most recently seen first;
//   3. coalescing: each device's slot for the project is claimed (one push per PUSH_COALESCE_MS); a device already
//      pushed to in the window is skipped (the notification's tag, one per project, already shows the earlier one);
//   4. only when a slot was claimed, the hourly cap is counted: one bucket for suggestions and one for approval
//      requests, so a flood of suggestions can't silence an approval request. Capped: the slots are given back;
//   5. the payload ({ title, url }, payload.ts) is encrypted (encrypt.ts) and posted with the VAPID header; one device
//      per push host goes first, and a 401 or 403 from it (Studio's VAPID setup is wrong, not the device) stops the send
//      to that host with one warning and counts against no device;
//   6. outcomes, in one batch: 2xx resets the device's failures; 404 or 410 deletes it; a 5xx, a 429, a network error or
//      a timeout counts a failure, and PUSH_MAX_FAILURES in a row with no success for PUSH_FAILURE_SPAN_MS delete it
//      (an outage or a rate limit never wipes devices that worked within the span); other answers count nothing.
// Logs carry counts and push hosts only: never an endpoint (a capability URL), a key, the JWT or the payload.
//
// Cost of one event with N devices (N <= PUSH_DEVICES_PER_EVENT): N push requests (fewer when a host refuses the VAPID
// header), and at most 8 D1 calls whatever N is: the project, the approval (approvals only), prune, recipients, the slot
// claims (one batch), the cap (two), the outcomes (one batch).

/** A device gets at most one push per project in this window; later events in it are coalesced. */
const PUSH_COALESCE_MS = 60_000;
/**
 * Created events that push, per project per hour (`PX_RATE_LIMITS` overrides by bucket). Suggestions and approval
 * requests are counted apart: an agent can make suggestions quickly, while each approval request stands for a real
 * deploy or change waiting on a person (a pending one is reused) and expires, so it must not be silenced by them.
 */
const PUSH_HOURLY = {
  proposal: { bucket: "push-project-suggestions", limit: 30, windowSeconds: 3600 },
  approval: { bucket: "push-project-approvals", limit: 30, windowSeconds: 3600 },
} as const;
/** At most this many devices per event (each is one subrequest). */
const PUSH_DEVICES_PER_EVENT = 40;
/** This many counted failures in a row, with no success for PUSH_FAILURE_SPAN_MS, delete a device. */
export const PUSH_MAX_FAILURES = 5;
const PUSH_FAILURE_SPAN_MS = 24 * 60 * 60 * 1000;
/** How long the push service keeps a message for an offline device (seconds). */
const PUSH_TTL_SECONDS = 24 * 60 * 60;
const PUSH_TIMEOUT_MS = 10_000;

export type PushFetch = (url: string, init: { method: string; headers: Record<string, string>; body: PushBytes; signal?: AbortSignal }) => Promise<Response>;

export interface InboxPushDeps {
  db: D1Like;
  env: VapidEnv & { PX_RATE_LIMITS?: unknown };
  fetch: PushFetch;
  /** The agent's name of a proposal (the DO's own table), or null. */
  proposalAgent?: (proposalId: string) => string | null;
  now?: () => number;
  /** How long one push request may take (tests shorten it). */
  timeoutMs?: number;
}

export interface InboxPushReport {
  sent: number;
  coalesced: number;
  skipped: number;
  removed: number;
  failed: number;
  /** Devices not pushed to because their push host refused Studio's VAPID header (401 or 403). */
  blocked: number;
  capped: boolean;
}

interface RecipientRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

const emptyReport = (): InboxPushReport => ({ sent: 0, coalesced: 0, skipped: 0, removed: 0, failed: 0, blocked: 0, capped: false });

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return "";
  }
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A Topic per project (RFC 8030: at most 32 base64url characters), so the push service also replaces a queued one. */
async function topicOf(project: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`studio-project:${project}`)));
  return base64Url(digest).slice(0, 32);
}

async function projectOf(db: D1Like, project: string): Promise<{ orgId: string; name: string | null } | null> {
  try {
    const row = await db
      .prepare("SELECT org_id, display_name FROM projects WHERE project_id = ? LIMIT 1")
      .bind(project)
      .first<{ org_id: string; display_name: string | null }>();
    return row ? { orgId: row.org_id, name: row.display_name } : null;
  } catch {
    // A database without the display_name column yet: the slug stands in.
    const row = await db.prepare("SELECT org_id FROM projects WHERE project_id = ? LIMIT 1").bind(project).first<{ org_id: string }>();
    return row ? { orgId: row.org_id, name: null } : null;
  }
}

/** An approval request's action and its agent's name (the MCP token that asked). */
async function approvalOf(db: D1Like, project: string, id: string): Promise<{ action: string | null; agent: string | null }> {
  try {
    const row = await db
      .prepare(
        `SELECT a.action AS action, t.client_name AS agent FROM studio_approval_requests a
         LEFT JOIN studio_mcp_tokens t ON t.id = a.requested_by_token
         WHERE a.id = ? AND a.project_id = ? LIMIT 1`,
      )
      .bind(id, project)
      .first<{ action: string | null; agent: string | null }>();
    return { action: row?.action ?? null, agent: row?.agent ?? null };
  } catch {
    return { action: null, agent: null };
  }
}

/** The hourly cap of the item's kind. True when this event may push; false when capped or the limiter can't count. */
async function underHourlyCap(deps: InboxPushDeps, frame: InboxFrame, nowMs: number): Promise<boolean> {
  const rule = PUSH_HOURLY[frame.kind];
  try {
    const { limit, windowSeconds } = effectiveRateLimit(rule, deps.env.PX_RATE_LIMITS);
    const result = await hitRateLimit(deps.db, await rateLimitStorageKey(rule.bucket, `project:${frame.project}`), limit, windowSeconds, nowMs);
    return result.allowed;
  } catch (error) {
    console.error("push not sent: the rate limiter is unavailable:", error instanceof Error ? error.message : "error");
    return false;
  }
}

/** The SQL test that a subscription's endpoint is on the push-host list (its host, read from the canonical https URL). */
function allowedHostSql(): { sql: string; binds: Array<string | number> } {
  const host = "substr(s.endpoint, 9, instr(substr(s.endpoint, 9), '/') - 1)";
  const exact = [...PUSH_HOSTS];
  const sql = `s.endpoint LIKE 'https://%' AND (${host} IN (${exact.map(() => "?").join(", ")})${PUSH_HOST_SUFFIXES.map(() => ` OR (${host} LIKE ? AND length(${host}) > ?)`).join("")})`;
  const binds: Array<string | number> = [...exact];
  for (const suffix of PUSH_HOST_SUFFIXES) binds.push(`%${suffix}`, suffix.length);
  return { sql, binds };
}

/** Sends one new Inbox item's push to every device that may have it. Null when the event doesn't push. */
export async function sendInboxPush(deps: InboxPushDeps, frame: InboxFrame): Promise<InboxPushReport | null> {
  if (frame.event !== "created") return null;
  const config = await vapidConfig(deps.env);
  if (!config) return null;
  const db = deps.db;
  const nowMs = (deps.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const windowStartIso = new Date(nowMs - PUSH_COALESCE_MS).toISOString();
  const project = await projectOf(db, frame.project);
  if (!project) return null;

  let agentName: string | null = null;
  let action: string | null = null;
  if (frame.kind === "approval") {
    ({ agent: agentName, action } = await approvalOf(db, frame.project, frame.id));
  } else {
    agentName = deps.proposalAgent?.(frame.id) ?? null;
  }
  const payload = buildPushPayload({
    project: frame.project,
    itemId: frame.id,
    kind: frame.kind,
    risky: frame.risk === "risky",
    projectName: project.name,
    agentName,
    action,
  });
  if (!payload) return null;

  const report = emptyReport();
  await db.batch([
    prunePushSubscriptions(db, project.orgId, nowMs),
    // Slots past the window are never needed again.
    db.prepare("DELETE FROM studio_push_sends WHERE project_id = ? AND sent_at < ?").bind(frame.project, windowStartIso),
  ]);
  const allowed = allowedHostSql();
  const rows = await db
    .prepare(
      `SELECT s.id, s.endpoint, s.p256dh, s.auth
       FROM projects p
       JOIN studio_org_members m ON m.org_id = p.org_id AND m.role IN ('owner', 'admin', 'builder')
       JOIN studio_push_subscriptions s ON s.org_id = p.org_id AND s.user_id = m.user_id
       WHERE p.project_id = ? AND s.vapid_key_id = ? AND ${allowed.sql}
         AND NOT ${personSuspendedSql("m.user_id")} AND NOT ${orgSuspendedSql("p.org_id")}
       ORDER BY s.last_seen_at DESC, s.created_at DESC
       LIMIT ?`,
    )
    .bind(frame.project, config.keyId, ...allowed.binds, PUSH_DEVICES_PER_EVENT)
    .all<RecipientRow>();

  const devices: RecipientRow[] = [];
  for (const row of rows.results ?? []) {
    // Defence in depth: the full endpoint check, as at subscribe.
    const endpoint = canonicalPushEndpoint(row.endpoint);
    if (endpoint === null) report.skipped += 1;
    else devices.push({ ...row, endpoint });
  }
  if (devices.length === 0) return report;

  // Coalescing: claim every device's slot in one batch; a slot is free when its last push is out of the window.
  const claims = await db.batch(
    devices.map((row) =>
      db
        .prepare(
          `INSERT INTO studio_push_sends (subscription_id, project_id, sent_at) VALUES (?1, ?2, ?3)
           ON CONFLICT(subscription_id, project_id) DO UPDATE SET sent_at = excluded.sent_at WHERE studio_push_sends.sent_at <= ?4
           RETURNING sent_at`,
        )
        .bind(row.id, frame.project, nowIso, windowStartIso),
    ),
  );
  const claimed = devices.filter((_, i) => (claims[i]?.results?.length ?? 0) > 0);
  report.coalesced = devices.length - claimed.length;
  // Every device already has this project's notification: nothing is sent, and the cap isn't counted.
  if (claimed.length === 0) return report;
  const release = (rows: RecipientRow[]) =>
    rows.map((row) =>
      db.prepare("DELETE FROM studio_push_sends WHERE subscription_id = ? AND project_id = ? AND sent_at = ?").bind(row.id, frame.project, nowIso),
    );
  if (!(await underHourlyCap(deps, frame, nowMs))) {
    report.capped = true;
    // Nothing was pushed, so the next event in the window may push.
    await db.batch(release(claimed));
    return report;
  }

  const body = new TextEncoder().encode(JSON.stringify(payload));
  const topic = await topicOf(frame.project);
  const timeoutMs = deps.timeoutMs ?? PUSH_TIMEOUT_MS;
  const push = async (row: RecipientRow): Promise<number | null> => {
    try {
      const encrypted = await encryptPushMessage({ p256dh: row.p256dh, auth: row.auth }, body);
      const res = await deps.fetch(row.endpoint, {
        method: "POST",
        headers: {
          authorization: await vapidAuthorization(config, row.endpoint, nowMs),
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          ttl: String(PUSH_TTL_SECONDS),
          urgency: frame.kind === "approval" ? "high" : "normal",
          topic,
        },
        body: encrypted,
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel().catch(() => {});
      return res.status;
    } catch {
      // A network error, a timeout or a malformed stored key. The error itself isn't logged (it can name the endpoint).
      return null;
    }
  };

  // One device per host goes first: a 401 or 403 means Studio's VAPID header is refused, so the host gets no more.
  const byHost = new Map<string, RecipientRow[]>();
  for (const row of claimed) byHost.set(hostOf(row.endpoint), [...(byHost.get(hostOf(row.endpoint)) ?? []), row]);
  const outcomes: Array<{ row: RecipientRow; status: number | null }> = [];
  const blocked: RecipientRow[] = [];
  const refusedHosts = new Map<string, number>();
  await Promise.all(
    [...byHost].map(async ([host, rows]) => {
      const [first, ...rest] = rows as [RecipientRow, ...RecipientRow[]];
      const firstStatus = await push(first);
      if (firstStatus === 401 || firstStatus === 403) {
        refusedHosts.set(host, firstStatus);
        blocked.push(first, ...rest);
        return;
      }
      outcomes.push({ row: first, status: firstStatus });
      for (const [i, status] of (await Promise.all(rest.map(push))).entries()) outcomes.push({ row: rest[i]!, status });
    }),
  );

  const failureCutoff = new Date(nowMs - PUSH_FAILURE_SPAN_MS).toISOString();
  const statements: ReturnType<typeof release> = [];
  const counted: Array<{ index: number }> = [];
  const failedHosts = new Set<string>();
  for (const { row, status } of outcomes) {
    if (status === 401 || status === 403) {
      // Refused after the host's first device took it: still Studio's setup, never the device's.
      refusedHosts.set(hostOf(row.endpoint), status);
      blocked.push(row);
    } else if (status !== null && status >= 200 && status < 300) {
      report.sent += 1;
      statements.push(db.prepare("UPDATE studio_push_subscriptions SET failure_count = 0, last_success_at = ? WHERE id = ?").bind(nowIso, row.id));
    } else if (status === 404 || status === 410) {
      report.removed += 1;
      failedHosts.add(hostOf(row.endpoint));
      statements.push(
        db.prepare("DELETE FROM studio_push_subscriptions WHERE id = ?").bind(row.id),
        db.prepare("DELETE FROM studio_push_sends WHERE subscription_id = ?").bind(row.id),
      );
    } else if (status === null || status >= 500 || status === 429) {
      failedHosts.add(hostOf(row.endpoint));
      statements.push(db.prepare("UPDATE studio_push_subscriptions SET failure_count = failure_count + 1 WHERE id = ?").bind(row.id));
      counted.push({ index: statements.length });
      statements.push(
        db
          .prepare(
            `DELETE FROM studio_push_subscriptions WHERE id = ? AND failure_count >= ?
             AND max(coalesce(last_success_at, ''), created_at) < ?`,
          )
          .bind(row.id, PUSH_MAX_FAILURES, failureCutoff),
      );
    } else {
      // Another 4xx: not the device's fault as far as Studio can tell; counted nowhere.
      report.failed += 1;
      failedHosts.add(hostOf(row.endpoint));
    }
  }
  report.blocked = blocked.length;
  // A device the send never reached keeps its slot free.
  statements.push(...release(blocked));
  if (statements.length > 0) {
    const results = await db.batch(statements);
    for (const { index } of counted) {
      if ((results[index]?.meta?.changes ?? 0) > 0) report.removed += 1;
      else report.failed += 1;
    }
  }
  for (const [host, status] of refusedHosts) {
    console.warn(
      `push: ${host} refused Studio's VAPID header (${status}); nothing more was sent to it. Check VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT.`,
    );
  }
  if (report.failed > 0 || report.removed > 0) {
    console.warn("push: some devices did not take the message", { failed: report.failed, removed: report.removed, hosts: [...failedHosts].sort() });
  }
  return report;
}

/**
 * The Blueprint DO's side: takes each delivered inbox frame, and runs the send for a `created` one in the background.
 * `deps` is read per send (tests replace it on the DO's instance); `settled()` lets a test wait for sends in flight.
 */
export class InboxPusher {
  private readonly inFlight = new Set<Promise<void>>();
  public deps: () => InboxPushDeps;
  private readonly waitUntil: (promise: Promise<unknown>) => void;

  constructor(deps: () => InboxPushDeps, waitUntil: (promise: Promise<unknown>) => void) {
    this.deps = deps;
    this.waitUntil = waitUntil;
  }

  frameSent(frame: InboxFrame): void {
    if (frame.event !== "created") return;
    let sending: Promise<void>;
    try {
      sending = sendInboxPush(this.deps(), frame).then(
        () => undefined,
        (error: unknown) => console.error("push not sent:", error instanceof Error ? error.message : "error"),
      );
    } catch (error) {
      console.error("push not sent:", error instanceof Error ? error.message : "error");
      return;
    }
    this.inFlight.add(sending);
    void sending.finally(() => this.inFlight.delete(sending));
    try {
      this.waitUntil(sending);
    } catch {
      // No execution context to extend: the promise still runs.
    }
  }

  async settled(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all(this.inFlight);
  }
}
