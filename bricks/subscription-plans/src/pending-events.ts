import { systemScope } from "@tangebricks/sdk";
import type { D1Like, SubscriptionEvent } from "@tangebricks/sdk";

/**
 * Story 14.11 (beta): signed subscription events that name a subscription no workspace is linked to. One may have arrived
 * just before the link was made, so it is kept and applied then. Another product on the same provider account may send
 * them for good, so they are dropped after PENDING_EVENT_DAYS, unless the customer has a checkout here whose result is not
 * known (story 14.54: open, or closed without an answer until the app's owner settles it) or the subscription was linked meanwhile: a payment waits for that, however long. They never fill
 * more than MAX_PENDING_EVENTS rows; past that the provider is asked to send the event again. Nothing about a plan is read
 * from here.
 */
const PENDING_EVENT_DAYS = 7;
const MAX_PENDING_EVENTS = 5000;

/** Keeps the event, once by its id. False when there is no room for it. */
export async function keepPendingEvent(db: D1Like, event: SubscriptionEvent, nowMs: number, max: number = MAX_PENDING_EVENTS): Promise<boolean> {
  await dropExpiredPendingEvents(db, nowMs);
  await db
    .prepare(
      "INSERT INTO sub_pending_provider_events (event_id, provider_subscription_id, event_json, received_at) " +
        "SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM sub_pending_provider_events) < ? ON CONFLICT (event_id) DO NOTHING",
    )
    .bind(event.eventId, event.subscriptionId, JSON.stringify(event), new Date(nowMs).toISOString(), max)
    .run();
  return (await db.prepare("SELECT 1 AS kept FROM sub_pending_provider_events WHERE event_id = ?").bind(event.eventId).first()) !== null;
}

export async function dropExpiredPendingEvents(db: D1Like, nowMs: number): Promise<void> {
  const dropped = await systemScope(
    db,
    "events that no workspace is linked to are cleared; the checkouts and links of every workspace say which ones still wait",
  )
    .raw(
      // tenant-lint: allow events that no workspace is linked to are cleared, unless a checkout or a link of any workspace still waits for them
      "DELETE FROM sub_pending_provider_events WHERE received_at < ? " +
        "AND COALESCE(json_extract(event_json, '$.customerId'), '') NOT IN (SELECT customer_id FROM sub_subscription_starts WHERE status = 'open' OR closed_reason IN ('not_known', 'not_asked')) " +
        "AND provider_subscription_id NOT IN (SELECT provider_subscription_id FROM sub_provider_links)",
      [new Date(nowMs - PENDING_EVENT_DAYS * 86_400_000).toISOString()],
    )
    .run();
  // Perhaps a payment for a subscription that nobody linked: never dropped in silence.
  if (dropped.meta.changes > 0) console.warn(JSON.stringify({ brick: "subscription-plans", event: "provider_events_expired", count: dropped.meta.changes }));
}

export async function pendingEventsOf(db: D1Like, subscriptionId: string): Promise<SubscriptionEvent[]> {
  const rows = (
    await db
      .prepare("SELECT event_json FROM sub_pending_provider_events WHERE provider_subscription_id = ? ORDER BY received_at LIMIT 100")
      .bind(subscriptionId)
      .all<{ event_json: string }>()
  ).results;
  return rows.map((row) => JSON.parse(row.event_json) as SubscriptionEvent);
}

export async function dropPendingEvent(db: D1Like, eventId: string): Promise<void> {
  await db.prepare("DELETE FROM sub_pending_provider_events WHERE event_id = ?").bind(eventId).run();
}
