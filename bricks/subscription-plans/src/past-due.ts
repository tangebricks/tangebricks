import { systemScope } from "@tangebricks/sdk";
import type { D1Like, SubscriptionEvent } from "@tangebricks/sdk";
import { auditPlanEvent, grantPaidPlanCredits } from "./credits.ts";
import type { PlanCreditsConfig } from "./credits.ts";
import { dropPendingEvent, keepPendingEvent, pendingEventsOf } from "./pending-events.ts";
import { accessEndsAt, factsAfter, factsUnchanged, planInForce, planRowFrom, readBillingFacts, sameRow, storeRow } from "./plan-state.ts";
import type { Charge, ChargeHistory, ProviderLinkRow } from "./plan-state.ts";

/**
 * Story 14.11 (beta): what a provider's subscription events do to a workspace's plan (docs/billing-past-due.md).
 *
 * An event only adds to the facts kept for its subscription; the workspace's plan is then worked out from the facts of all
 * its subscriptions (plan-state.ts), so the order in which events arrive does not matter. Access ends at paid through plus
 * the grace period. A failed charge never moves that end. One batch records the event, the facts and the plan, or nothing.
 */

/** No plan's paid period is longer than this; a longer one is refused, whoever signed it. */
const MAX_PERIOD_MS = 400 * 86_400_000;
const ATTEMPTS = 5;
/** How the id of an end begins that the app's owner recorded, not the provider (subscription-check.ts). */
export const OWNER_END = "owner:";
export const MAX_GRACE_DAYS = 60;
/** The manifest's default for `pastDueGraceDays`. */
export const DEFAULT_GRACE_DAYS = 3;

export function graceDaysOf(value: number | undefined): number {
  if (value === undefined) return DEFAULT_GRACE_DAYS;
  if (!Number.isInteger(value) || value < 0 || value > MAX_GRACE_DAYS)
    throw new RangeError(`pastDueGraceDays must be a whole number from 0 to ${MAX_GRACE_DAYS}`);
  return value;
}

export interface LinkInput {
  subscriptionId: string;
  customerId: string;
  planId: string;
  amountMinor: number;
  currency: string;
}

export interface ApplyOptions {
  graceDays: number;
  credits: PlanCreditsConfig;
  nowMs?: number;
}

/**
 * Links a provider subscription to a workspace, then applies the events that arrived before it was linked. Host code
 * calls it when it starts one. `options` must be the grace period and credit settings the routes have: a payment that
 * arrived early is applied here, and its credits are granted with these settings. Calling it again is safe.
 * False, and nothing written, when the subscription or the customer already belongs to another workspace, or the
 * subscription is linked with other terms.
 */
export async function linkProviderSubscription(db: D1Like, workspaceId: string, input: LinkInput, options: ApplyOptions): Promise<boolean> {
  if (!options?.credits) throw new TypeError("linkProviderSubscription needs the grace period and credit settings the routes have");
  graceDaysOf(options.graceDays);
  positivePrice(input.amountMinor);
  await db
    .prepare(
      // tenant-lint: allow a customer that another workspace already holds is refused, so the check has to look across workspaces
      "INSERT INTO sub_provider_links (provider_subscription_id, workspace_id, customer_id, plan_id, amount_minor, currency, created_at) " +
        "SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM sub_provider_links WHERE customer_id = ? AND workspace_id <> ?) " +
        "ON CONFLICT (provider_subscription_id) DO NOTHING",
    )
    .bind(
      input.subscriptionId,
      workspaceId,
      input.customerId,
      input.planId,
      input.amountMinor,
      input.currency.toUpperCase(),
      new Date().toISOString(),
      input.customerId,
      workspaceId,
    )
    .run();
  const link = await findLink(db, input.subscriptionId);
  const linked =
    link !== null &&
    link.workspace_id === workspaceId &&
    link.customer_id === input.customerId &&
    link.plan_id === input.planId &&
    link.amount_minor === input.amountMinor &&
    link.currency === input.currency.toUpperCase();
  if (linked) await applyPendingEvents(db, input.subscriptionId, options);
  return linked;
}

function positivePrice(amountMinor: number): void {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new RangeError("a linked subscription needs a positive whole price");
}

/**
 * Changes what the next payments of a linked subscription must match, and the plan they pay for. Host code calls it when
 * the subscription was changed at the provider. The plan itself changes only with a payment: what was paid for already
 * stays as it is. A payment refused before can then be sent again by the provider, and is applied. Audited. False when the
 * workspace has no such link.
 */
export async function changeLinkedTerms(
  db: D1Like,
  workspaceId: string,
  subscriptionId: string,
  terms: Pick<LinkInput, "planId" | "amountMinor" | "currency">,
  options: { credits: PlanCreditsConfig },
): Promise<boolean> {
  positivePrice(terms.amountMinor);
  const currency = terms.currency.toUpperCase();
  const changed = await db
    .prepare(
      "UPDATE sub_provider_links SET plan_id = ?, amount_minor = ?, currency = ?, revision = revision + 1 WHERE provider_subscription_id = ? AND workspace_id = ? RETURNING revision",
    )
    .bind(terms.planId, terms.amountMinor, currency, subscriptionId, workspaceId)
    .first<{ revision: number }>();
  if (!changed) return false;
  await auditPlanEvent(
    db,
    options.credits,
    workspaceId,
    "subscription.provider_terms_changed",
    terms.planId,
    { planId: terms.planId, amountMinor: terms.amountMinor, currency },
    `provider-terms:${subscriptionId}:${changed.revision}`,
  );
  return true;
}

/**
 * Marks a payment that was not applied as dealt with, for example by a refund at the provider. It leaves the operator's
 * list and the customer's notice, and the same event is never applied after this. Audited. False when there is no such
 * open refusal in the workspace.
 */
export async function settleUnappliedPayment(db: D1Like, workspaceId: string, eventId: string, options: { credits: PlanCreditsConfig }): Promise<boolean> {
  const settled = await db
    .prepare(
      "UPDATE sub_provider_events SET outcome = 'settled:' || substr(outcome, 9) WHERE event_id = ? AND workspace_id = ? AND outcome LIKE 'refused:%' RETURNING outcome",
    )
    .bind(eventId, workspaceId)
    .first<{ outcome: string }>();
  if (!settled) return false;
  await auditPlanEvent(
    db,
    options.credits,
    workspaceId,
    "subscription.provider_payment_settled",
    eventId,
    { field: settled.outcome.slice("settled:".length) },
    `provider-payment-settled:${eventId}`,
  );
  return true;
}

/** Applies the events kept for a subscription that is linked now, oldest first. One that cannot be applied yet stays. */
export async function applyPendingEvents(db: D1Like, subscriptionId: string, options: ApplyOptions): Promise<void> {
  for (const event of await pendingEventsOf(db, subscriptionId)) await applySubscriptionEvent(db, event, options);
}

/** A link by the provider's id alone: a signed event names no workspace, the link says which one it is. */
export async function findLink(db: D1Like, subscriptionId: string): Promise<ProviderLinkRow | null> {
  return (
    systemScope(db, "a signed provider event names a subscription; its link says which workspace it belongs to")
      // tenant-lint: allow a signed provider event names a subscription by its id; the row says which workspace it belongs to
      .raw("SELECT * FROM sub_provider_links WHERE provider_subscription_id = ?", [subscriptionId])
      .first<ProviderLinkRow>()
  );
}

/** The charges and ends recorded for a subscription. A payment that was refused, or settled after that, paid for nothing. */
async function chargesOf(db: D1Like, link: ProviderLinkRow): Promise<ChargeHistory> {
  const rows = (
    await db
      .prepare(
        "SELECT event_id, type, period_start AS start, period_end AS end, occurred_at AS at FROM sub_provider_events " +
          "WHERE provider_subscription_id = ? AND workspace_id = ? AND type IN ('paid', 'payment_failed', 'canceled') AND outcome IN ('applied', 'recorded')",
      )
      .bind(link.provider_subscription_id, link.workspace_id)
      .all<Charge & { type: string; event_id: string }>()
  ).results;
  return {
    paid: rows.filter((r) => r.type === "paid"),
    failed: rows.filter((r) => r.type === "payment_failed"),
    ended: rows.filter((r) => r.type === "canceled").map((r) => ({ at: r.at, byOwner: r.event_id.startsWith(OWNER_END) })),
  };
}

export type SubscriptionEventResult =
  | { status: "applied"; workspaceId: string; state: string }
  /** Recorded, but the plan in force does not change: an older period, a canceled plan, or another plan that is paid for. */
  | { status: "recorded"; workspaceId: string }
  | { status: "already_processed" }
  /** No workspace has this subscription yet: kept, and applied when it is linked. */
  | { status: "kept" }
  /** As many events are waiting as may be kept; the provider should send it again. */
  | { status: "not_kept" }
  | { status: "verification_mismatch"; field: "customer" | "amount" | "currency" | "period" }
  /** Other writers kept winning; the provider should send it again. */
  | { status: "busy" };

/** Applies one verified provider event, at most once, whatever the order or the number of deliveries. */
export async function applySubscriptionEvent(db: D1Like, event: SubscriptionEvent, options: ApplyOptions): Promise<SubscriptionEventResult> {
  const nowMs = options.nowMs ?? Date.now();
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const link = await findLink(db, event.subscriptionId);
    if (!link) {
      const kept = await keepPendingEvent(db, event, nowMs);
      // Read again after writing: a link made in between has already looked for kept events and may have missed this one.
      if (await findLink(db, event.subscriptionId)) continue;
      return { status: kept ? "kept" : "not_kept" };
    }
    const field = mismatchOf(link, event);
    if (field) {
      if (event.type === "paid") await recordRefusedPayment(db, link, event, field, options.credits, nowMs);
      await dropPendingEvent(db, event.eventId);
      return { status: "verification_mismatch", field };
    }
    const seen = await db
      .prepare("SELECT outcome FROM sub_provider_events WHERE event_id = ? AND workspace_id = ?")
      .bind(event.eventId, link.workspace_id)
      .first<{ outcome: string }>();
    // A payment that was refused, and matches now because the linked terms were changed, replaces its own refusal.
    if (seen && !seen.outcome.startsWith("refused:")) {
      await dropPendingEvent(db, event.eventId);
      return { status: "already_processed" };
    }

    const facts = await readBillingFacts(db, link.workspace_id);
    const before = facts.links.find((l) => l.provider_subscription_id === link.provider_subscription_id);
    if (!before || mismatchOf(before, event)) continue; // changed since it was looked up: read again
    const after = factsAfter(before, event, await chargesOf(db, link), options.graceDays, nowMs);
    const row = planRowFrom({ ...facts, links: facts.links.map((l) => (l === before ? after : l)) }, nowMs);
    const managed = row !== null && row.provider_subscription_id === link.provider_subscription_id;
    // Whether this event says something new about the plan the workspace has now.
    const news =
      event.type === "paid"
        ? managed && planInForce(row, after.price, nowMs) && (after.paid_through !== before.paid_through || after.paid_plan_id !== before.paid_plan_id)
        : event.type === "canceled"
          ? before.canceled_at === null && facts.row?.provider_subscription_id === link.provider_subscription_id
          : managed && row.status === "past_due" && accessEndsAt(row) > nowMs && event.period!.end > (after.paid_through ?? "");
    const now = new Date(nowMs).toISOString();
    const token = crypto.randomUUID();
    // The claim holds only if the links and the plan row are still the ones read above; every later write needs it.
    const unchanged = factsUnchanged(link.workspace_id, facts);
    const claimed = "EXISTS (SELECT 1 FROM sub_provider_events WHERE event_id = ? AND apply_token = ?)";
    const statements = [
      db
        .prepare(
          `INSERT INTO sub_provider_events (event_id, workspace_id, provider_subscription_id, type, outcome, occurred_at, period_start, period_end, amount_minor, currency, apply_token, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${unchanged.sql} ` +
            "ON CONFLICT (event_id) DO UPDATE SET outcome = excluded.outcome, period_start = excluded.period_start, period_end = excluded.period_end, apply_token = excluded.apply_token " +
            "WHERE outcome LIKE 'refused:%' AND workspace_id = excluded.workspace_id",
        )
        .bind(
          event.eventId,
          link.workspace_id,
          link.provider_subscription_id,
          event.type,
          news ? "applied" : "recorded",
          event.occurredAt,
          event.period?.start ?? null,
          event.period?.end ?? null,
          event.amountMinor ?? null,
          event.currency ?? null,
          token,
          now,
          ...unchanged.binds,
        ),
      db
        .prepare(
          "UPDATE sub_provider_links SET paid_plan_id = ?, paid_through = ?, access_ends_at = ?, canceled_at = ?, failed_period = ?, failed_since = ?, stopped_period = ?, stopped_at = ?, stopped_now = ?, dunning_next_at = ?, paid_since = ?, resumed_after = ?, ends_at = ?, revision = revision + 1 " +
            `WHERE provider_subscription_id = ? AND workspace_id = ? AND ${claimed}`,
        )
        .bind(
          after.paid_plan_id,
          after.paid_through,
          after.access_ends_at,
          after.canceled_at,
          after.failed_period,
          after.failed_since,
          after.stopped_period,
          after.stopped_at,
          after.stopped_now,
          after.dunning_next_at,
          after.paid_since,
          after.resumed_after,
          after.ends_at,
          link.provider_subscription_id,
          link.workspace_id,
          event.eventId,
          token,
        ),
    ];
    if (row && !sameRow(row, facts.row)) statements.push(storeRow(db, link.workspace_id, row, nowMs, { sql: claimed, binds: [event.eventId, token] }));
    // Every paid period is recorded as a paid plan order, once per period and plan, so its plan credits are granted, and retried,
    // exactly as a one-off payment's are (credits.ts). A payment that arrived late was still paid.
    const order =
      event.type === "paid"
        ? {
            order_id: await periodOrderId(link.provider_subscription_id, event.period!.end, before.plan_id),
            workspace_id: link.workspace_id,
            plan_id: before.plan_id,
          }
        : null;
    if (order) {
      statements.push(
        db
          .prepare(
            "INSERT INTO sub_plan_orders (order_id, workspace_id, user_id, plan_id, amount_minor, currency, provider_ref, status, created_at, applied_at) " +
              `SELECT ?, ?, NULL, ?, ?, ?, ?, 'applied', ?, ? WHERE ${claimed} ON CONFLICT (order_id) DO NOTHING`,
          )
          .bind(
            order.order_id,
            order.workspace_id,
            order.plan_id,
            before.amount_minor,
            before.currency,
            link.provider_subscription_id,
            now,
            now,
            event.eventId,
            token,
          ),
      );
    }
    const results = await db.batch(statements);
    if ((results[0]?.meta.changes ?? 0) === 0) continue; // the same event, or another writer, was first: read again
    await dropPendingEvent(db, event.eventId);
    if (order) await grantPeriodCredits(db, options.credits, order, nowMs);

    if (before.canceled_at !== null && after.canceled_at === null) {
      console.error(JSON.stringify({ brick: "subscription-plans", event: "provider_end_contradicted", workspaceId: link.workspace_id }));
      const what = { planId: before.plan_id, markedEndedAt: before.canceled_at, paidAt: event.occurredAt };
      await auditPlanEvent(
        db,
        options.credits,
        link.workspace_id,
        "subscription.provider_end_contradicted",
        before.plan_id,
        what,
        `provider-end-contradicted:${event.eventId}`,
      );
    }
    if (!news) return { status: "recorded", workspaceId: link.workspace_id };
    await auditPlanEvent(
      db,
      options.credits,
      link.workspace_id,
      `subscription.provider_${event.type}`,
      before.plan_id,
      { planId: before.plan_id, state: row!.status, occurredAt: event.occurredAt, paidThrough: after.paid_through },
      `provider-event:${event.eventId}`,
    );
    return { status: "applied", workspaceId: link.workspace_id, state: row!.status };
  }
  return { status: "busy" };
}

/** The plan order id of one period of a provider subscription, paid for one plan. Not the form a one-off order has, so no webhook can name it. */
async function periodOrderId(subscriptionId: string, periodEnd: string, planId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([subscriptionId, periodEnd, planId])));
  return `plansub_${[...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 48)}`;
}

/** Never fails the event: a grant that cannot be made stays due on its order, and the plan credit schedule tries it again. */
async function grantPeriodCredits(db: D1Like, credits: PlanCreditsConfig, order: { order_id: string; workspace_id: string; plan_id: string }, nowMs: number) {
  try {
    await grantPaidPlanCredits(db, credits, order, nowMs);
  } catch (error) {
    console.error(JSON.stringify({ brick: "subscription-plans", event: "plan_refill_error", message: error instanceof Error ? error.message : String(error) }));
  }
}

/** A payment that was received and does not match what was linked: kept, audited and logged once, for the app's owner to settle. */
async function recordRefusedPayment(
  db: D1Like,
  link: ProviderLinkRow,
  event: SubscriptionEvent,
  field: string,
  credits: PlanCreditsConfig,
  nowMs: number,
): Promise<void> {
  const amount = Number.isSafeInteger(event.amountMinor) ? event.amountMinor! : null;
  const written = await db
    .prepare(
      `INSERT INTO sub_provider_events (event_id, workspace_id, provider_subscription_id, type, outcome, occurred_at, period_end, amount_minor, currency, apply_token, created_at) VALUES (?, ?, ?, 'paid', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING`,
    )
    .bind(
      event.eventId,
      link.workspace_id,
      link.provider_subscription_id,
      `refused:${field}`,
      event.occurredAt,
      Number.isFinite(Date.parse(event.period?.end ?? "")) ? event.period!.end : null,
      amount,
      event.currency ?? null,
      crypto.randomUUID(),
      new Date(nowMs).toISOString(),
    )
    .run();
  if (written.meta.changes === 0) return;
  console.error(JSON.stringify({ brick: "subscription-plans", event: "provider_payment_not_applied", workspaceId: link.workspace_id, field }));
  await auditPlanEvent(
    db,
    credits,
    link.workspace_id,
    "subscription.provider_payment_not_applied",
    link.plan_id,
    { planId: link.plan_id, field, occurredAt: event.occurredAt },
    `provider-event-refused:${event.eventId}`,
  );
}

/** The first thing about a signed event that is not what was linked. Named, never quoted. */
function mismatchOf(link: ProviderLinkRow, event: SubscriptionEvent): "customer" | "amount" | "currency" | "period" | null {
  if (event.customerId !== link.customer_id) return "customer";
  if (event.type === "canceled") return null;
  const start = Date.parse(event.period?.start ?? "");
  const end = Date.parse(event.period?.end ?? "");
  if (!(end > start) || end - start > MAX_PERIOD_MS) return "period";
  if (event.type === "payment_failed") return null;
  if (event.amountMinor !== link.amount_minor) return "amount";
  return event.currency === link.currency ? null : "currency";
}
