import type { SubscriptionEvent } from "@tangebricks/sdk";

/**
 * Story 14.11 (beta): Stripe's recurring subscription events in the sdk's neutral shape. Call it only after the
 * signature held. Null for anything else. A paid invoice whose period cannot be read with certainty (a prorated one, one
 * outside the renewal cycle, or one whose subscription lines cover different periods) is a `paid` event with no period:
 * the brick does not apply it, and shows it as a payment that was received and not applied. `invoice.payment_succeeded`
 * repeats `invoice.paid` and is left out.
 *
 * The subscription's id is read from where current API versions put it (`parent.subscription_details.subscription`) and
 * from where older ones did (`subscription`). The period is the invoice line's: the invoice's own `period_start` and
 * `period_end` name the period before.
 */
type Json = Record<string, unknown>;

const object = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
/** An id, whether the field holds it or the expanded object. */
const idOf = (value: unknown): string | null => {
  const id = typeof value === "string" ? value : object(value).id;
  return typeof id === "string" && id.length > 0 && id.length <= 128 ? id : null;
};
/** Unix seconds as ISO 8601, or null for anything that is not a plausible time. */
const isoOf = (seconds: unknown): string | null =>
  typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0 && seconds < 253_402_300_800 ? new Date(seconds * 1000).toISOString() : null;

const RENEWAL_REASONS = new Set(["subscription_create", "subscription_cycle"]);

function linePeriod(invoice: Json): { start: string; end: string } | null {
  const lines = object(invoice.lines);
  if (!Array.isArray(lines.data) || lines.has_more === true) return null;
  let found: { start: string; end: string } | null = null;
  for (const raw of lines.data) {
    const line = object(raw);
    const item = object(object(line.parent).subscription_item_details);
    const ofSubscription = line.type === "subscription" || object(line.parent).type === "subscription_item_details";
    if (!ofSubscription) continue;
    if (line.proration === true || item.proration === true) return null;
    const start = isoOf(object(line.period).start);
    const end = isoOf(object(line.period).end);
    if (!start || !end || end <= start) return null;
    if (found && (found.start !== start || found.end !== end)) return null;
    found = { start, end };
  }
  return found;
}

export function readStripeSubscriptionEvent(rawBody: string): SubscriptionEvent | null {
  let event: Json;
  try {
    event = object(JSON.parse(rawBody));
  } catch {
    return null;
  }
  const eventId = typeof event.id === "string" && event.id.length > 0 && event.id.length <= 255 ? event.id : null;
  const occurredAt = isoOf(event.created);
  const subject = object(object(event.data).object);
  const customerId = idOf(subject.customer);
  if (!eventId || !occurredAt || !customerId) return null;

  if (event.type === "customer.subscription.deleted") {
    const subscriptionId = idOf(subject.id);
    return subscriptionId ? { eventId, type: "canceled", occurredAt, subscriptionId, customerId } : null;
  }
  if (event.type !== "invoice.paid" && event.type !== "invoice.payment_failed") return null;
  const subscriptionId = idOf(object(object(subject.parent).subscription_details).subscription) ?? idOf(subject.subscription);
  if (!subscriptionId) return null;
  const period = typeof subject.billing_reason === "string" && RENEWAL_REASONS.has(subject.billing_reason) ? linePeriod(subject) : null;
  if (event.type === "invoice.payment_failed") return period ? { eventId, type: "payment_failed", occurredAt, subscriptionId, customerId, period } : null;
  if (subject.status !== "paid" || typeof subject.amount_paid !== "number" || typeof subject.currency !== "string") return null;
  // No money was received: a trial, a full coupon, a customer balance, or a change that costs nothing.
  if (subject.amount_paid === 0) return null;
  const paid = { amountMinor: subject.amount_paid, currency: subject.currency.toUpperCase() };
  return { eventId, type: "paid", occurredAt, subscriptionId, customerId, ...(period ? { period } : {}), ...paid };
}
