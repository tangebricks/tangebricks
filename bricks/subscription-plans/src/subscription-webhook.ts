import { NotConfiguredError, systemScope } from "@tangebricks/sdk";
import type { D1Like, PaymentGateway, SubscriptionWebhookVerification } from "@tangebricks/sdk";
import { applyPendingEvents, applySubscriptionEvent } from "./past-due.ts";
import type { ApplyOptions } from "./past-due.ts";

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
): Promise<SubscriptionWebhookAnswer> {
  try {
    const verified: SubscriptionWebhookVerification = await gateway.verifySubscriptionWebhook!(rawBody, headers);
    if (verified.kind === "invalid") {
      console.warn("subscription-plans: subscription webhook refused: missing, forged or stale signature");
      return { status: 401, code: "INVALID_SIGNATURE", message: "Invalid webhook signature" };
    }
    if (verified.kind === "ignored") return { status: 200, body: { received: true, status: "ignored" } };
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

/** A refused payment that no later payment of the same subscription has settled. */
const OPEN_REFUSAL =
  "e.outcome LIKE 'refused:%' AND NOT EXISTS (SELECT 1 FROM sub_provider_events p WHERE p.workspace_id = e.workspace_id " +
  "AND p.provider_subscription_id = e.provider_subscription_id AND p.type = 'paid' AND p.outcome NOT LIKE 'refused:%' AND p.occurred_at > e.occurred_at)";

interface RefusedRow {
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

/** The workspace's latest payment that was received and not applied, or null. */
export async function unappliedPayment(db: D1Like, workspaceId: string): Promise<UnappliedPayment | null> {
  const row = await db
    .prepare(`SELECT e.outcome, e.occurred_at FROM sub_provider_events e WHERE e.workspace_id = ? AND ${OPEN_REFUSAL} ORDER BY e.occurred_at DESC LIMIT 1`)
    .bind(workspaceId)
    .first<RefusedRow>();
  return row ? { reason: row.outcome.slice("refused:".length), occurred_at: row.occurred_at } : null;
}

/** For platform operators: up to 100 such payments, newest first, and how many events wait for a subscription to be linked. */
export async function listUnappliedPayments(db: D1Like) {
  const rows = (
    await systemScope(db, "a platform operator lists the payments that were not applied, in every workspace")
      .raw(
        // tenant-lint: allow a platform operator lists the payments that were not applied, in every workspace
        `SELECT e.workspace_id, e.provider_subscription_id, e.outcome, e.occurred_at, e.amount_minor, e.currency FROM sub_provider_events e WHERE ${OPEN_REFUSAL} ORDER BY e.occurred_at DESC LIMIT 100`,
        [],
      )
      .all<RefusedRow>()
  ).results;
  const waiting = await db.prepare("SELECT COUNT(*) AS n FROM sub_pending_provider_events").first<{ n: number }>();
  return {
    payments: rows.map(({ outcome, ...row }) => ({ ...row, reason: outcome.slice("refused:".length) })),
    unlinked_events: waiting?.n ?? 0,
  };
}
