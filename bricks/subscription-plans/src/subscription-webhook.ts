import { NotConfiguredError, systemScope } from "@tangebricks/sdk";
import type { D1Like, PaymentGateway, SubscriptionWebhookVerification } from "@tangebricks/sdk";
import { applyPendingEvents, applySubscriptionEvent, findLink } from "./past-due.ts";
import type { ApplyOptions } from "./past-due.ts";
import { readBillingFacts } from "./plan-state.ts";
import { listUnconfirmed } from "./subscription-followup.ts";
import { receiveSubscriptionChange } from "./subscription-manage.ts";
import { receiveStartNotice } from "./subscription-start.ts";

/** Story 14.11 (beta): the recurring subscription half of `POST /plans/webhook`, and the payments it could not apply. */
export type SubscriptionWebhookAnswer = { status: 200; body: { received: true; status: string } } | { status: 401 | 500 | 503; code: string; message: string };

/**
 * Reads one signed subscription event and applies it. 200 once it needs no second delivery: applied, recorded, a repeat,
 * kept until its subscription is linked, or refused because it does not match what was linked (recorded for the owner).
 * 503 when the provider has to send it again.
 */
export async function receiveSubscriptionEvent(
  db: D1Like,
  gateway: PaymentGateway,
  rawBody: string,
  headers: Headers,
  options: ApplyOptions,
  recurring = false,
): Promise<SubscriptionWebhookAnswer> {
  try {
    const verified: SubscriptionWebhookVerification = await gateway.verifySubscriptionWebhook!(rawBody, headers);
    if (verified.kind === "invalid") {
      console.warn("subscription-plans: subscription webhook refused: missing, forged or stale signature");
      return { status: 401, code: "INVALID_SIGNATURE", message: "Invalid webhook signature" };
    }
    if (verified.kind === "ignored") return { status: 200, body: { received: true, status: "ignored" } };
    if (verified.kind === "start") return { status: 200, body: { received: true, status: await receiveStartNotice(db, verified.notice, options) } };
    if (verified.kind === "changed") {
      const status = await receiveSubscriptionChange(db, gateway.subscriptions, await findLink(db, verified.subscriptionId), recurring, options);
      return { status: 200, body: { received: true, status } };
    }
    const result = await applySubscriptionEvent(db, verified.event, options);
    if (result.status === "busy" || result.status === "not_kept") {
      console.error(JSON.stringify({ brick: "subscription-plans", event: "provider_event_not_taken", reason: result.status }));
      return { status: 503, code: "TRY_AGAIN", message: "The event was not recorded; send it again" };
    }
    // Any kept event of this subscription left by an interrupted link is applied now.
    if (result.status !== "kept") await applyPendingEvents(db, verified.event.subscriptionId, options);
    return { status: 200, body: { received: true, status: result.status } };
  } catch (error) {
    if (error instanceof NotConfiguredError)
      return { status: 503, code: "NOT_CONFIGURED", message: "NOT_CONFIGURED: the payment gateway cannot check webhooks" };
    console.error("POST /plans/webhook: subscription event:", error instanceof Error ? error.name : "error");
    return { status: 500, code: "WEBHOOK_FAILED", message: "The subscription event was not applied" };
  }
}

/**
 * A refused payment `e` that concerns the unpaid period of its own subscription `l`: it was for a period after the one that
 * is paid. One whose period is not known counts from the moment that period ended. What concerns a subscription that has
 * ended at the provider matters only while the period it was for runs (the third value is now).
 */
const CONCERNS_UNPAID_PERIOD =
  "e.outcome LIKE 'refused:%' AND (l.paid_through IS NULL OR e.period_end > l.paid_through OR (e.period_end IS NULL AND e.occurred_at >= l.paid_through)) " +
  "AND (l.canceled_at IS NULL OR e.period_end > ?)";

interface RefusedRow {
  event_id: string;
  workspace_id: string;
  provider_subscription_id: string;
  outcome: string;
  occurred_at: string;
  amount_minor: number | null;
  currency: string | null;
}

export interface UnappliedPayment {
  /** What was not as linked: "amount", "currency", "customer" or "period". */
  reason: string;
  occurred_at: string;
}

/** The workspace's latest payment that was received and not applied and still matters to it, or null; of one subscription when it is named. */
export async function unappliedPayment(db: D1Like, workspaceId: string, nowMs: number = Date.now(), subscriptionId?: string): Promise<UnappliedPayment | null> {
  const row = await db
    .prepare(
      "SELECT e.outcome, e.occurred_at FROM sub_provider_events e JOIN sub_provider_links l ON l.provider_subscription_id = e.provider_subscription_id AND l.workspace_id = e.workspace_id " +
        `WHERE e.workspace_id = ? AND e.provider_subscription_id = COALESCE(?, e.provider_subscription_id) AND ${CONCERNS_UNPAID_PERIOD} ORDER BY e.occurred_at DESC LIMIT 1`,
    )
    .bind(workspaceId, subscriptionId ?? null, new Date(nowMs).toISOString())
    .first<RefusedRow>();
  return row ? { reason: row.outcome.slice("refused:".length), occurred_at: row.occurred_at } : null;
}

export interface PaidBeside {
  plan_id: string;
  paid_through: string;
  /** Null for a plan that was paid once. */
  provider_subscription_id: string | null;
}

/** The plans a workspace has paid for that are not in force, because another plan is, or because a member canceled. */
export async function paidNotInForce(db: D1Like, workspaceId: string, nowMs: number = Date.now()): Promise<PaidBeside[]> {
  const { links, row } = await readBillingFacts(db, workspaceId);
  const beside: PaidBeside[] = [];
  for (const link of links)
    if (link.paid_through !== null && Date.parse(link.paid_through) > nowMs && link.provider_subscription_id !== row?.provider_subscription_id)
      beside.push({ plan_id: link.paid_plan_id ?? link.plan_id, paid_through: link.paid_through, provider_subscription_id: link.provider_subscription_id });
  if (row?.base_plan_id && row.base_period_end && Date.parse(row.base_period_end) > nowMs)
    beside.push({ plan_id: row.base_plan_id, paid_through: row.base_period_end, provider_subscription_id: null });
  return beside;
}

/**
 * For platform operators: up to 100 payments that were refused and are neither settled nor applied, newest first; up to 100
 * plans that are paid for and not in force; the starts and subscriptions whose payment is not confirmed (story 14.12); and how many
 * events wait for a subscription to be linked.
 */
export async function listUnappliedPayments(db: D1Like, nowMs: number = Date.now()) {
  const rows = (
    await systemScope(db, "a platform operator lists the payments that were not applied, in every workspace")
      .raw(
        // tenant-lint: allow a platform operator lists the payments that were not applied, in every workspace
        `SELECT e.event_id, e.workspace_id, e.provider_subscription_id, e.outcome, e.occurred_at, e.amount_minor, e.currency FROM sub_provider_events e WHERE e.outcome LIKE 'refused:%' ORDER BY e.occurred_at DESC LIMIT 100`,
        [],
      )
      .all<RefusedRow>()
  ).results;
  const now = new Date(nowMs).toISOString();
  const beside = (
    await systemScope(db, "a platform operator lists the plans that are paid for and not in force, in every workspace")
      .raw(
        // tenant-lint: allow a platform operator lists the plans that are paid for and not in force, in every workspace
        "SELECT l.workspace_id, l.paid_plan_id AS plan_id, l.paid_through, l.provider_subscription_id FROM sub_provider_links l LEFT JOIN sub_subscriptions s ON s.workspace_id = l.workspace_id WHERE l.paid_through > ? AND s.provider_subscription_id IS NOT l.provider_subscription_id UNION ALL SELECT workspace_id, base_plan_id, base_period_end, NULL FROM sub_subscriptions WHERE base_period_end > ? ORDER BY 3 DESC LIMIT 100",
        [now, now],
      )
      .all<PaidBeside & { workspace_id: string }>()
  ).results;
  const waiting = await db.prepare("SELECT COUNT(*) AS n FROM sub_pending_provider_events").first<{ n: number }>();
  return {
    payments: rows.map(({ outcome, ...row }) => ({ ...row, reason: outcome.slice("refused:".length) })),
    paid_not_in_force: beside,
    unlinked_events: waiting?.n ?? 0,
    ...(await listUnconfirmed(db, nowMs)),
  };
}
