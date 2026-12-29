import { systemScope } from "@tangebricks/sdk";
import type { D1Like, SubscriptionEvent } from "@tangebricks/sdk";
import { auditPlanEvent, grantPaidPlanCredits } from "./credits.ts";
import type { PlanCreditsConfig } from "./credits.ts";
import { dropPendingEvent, keepPendingEvent, pendingEventsOf } from "./pending-events.ts";

/**
 * Story 14.11 (beta): what a provider's subscription events do to a workspace's plan (docs/billing-past-due.md).
 *
 * The link keeps facts that only move one way (paid through, canceled); the plan's state is worked out from them, so the
 * order in which events arrive does not matter. Access ends at paid through plus the grace period. A failed charge never
 * moves that end. One batch records the event, the facts and the state, or none of them.
 */

const DAY_MS = 86_400_000;
/** No plan's paid period is longer than this; a longer one is refused, whoever signed it. */
const MAX_PERIOD_MS = 400 * DAY_MS;
const ATTEMPTS = 5;
export const MAX_GRACE_DAYS = 60;
/** The manifest's default for `pastDueGraceDays`. */
export const DEFAULT_GRACE_DAYS = 3;

export interface ProviderLinkRow {
  provider_subscription_id: string;
  workspace_id: string;
  customer_id: string;
  plan_id: string;
  amount_minor: number;
  currency: string;
  paid_through: string | null;
  access_ends_at: string | null;
  canceled_at: string | null;
  last_failed_at: string | null;
  failed_attempts: number;
  lapsed_period: string | null;
  dunning_next_at: string | null;
  revision: number;
}

export interface ManagedSubscriptionRow {
  plan_id: string;
  status: string;
  current_period_end: string;
  cancel_at_period_end: number;
  provider_subscription_id: string | null;
  grace_ends_at: string | null;
  past_due_since: string | null;
}

export interface AccessFields {
  status: string;
  current_period_end: string;
  cancel_at_period_end: number | boolean;
  provider_subscription_id?: string | null;
  grace_ends_at?: string | null;
}

/** When a priced plan's access ends: the end of the grace period of a linked plan that is not set to cancel, else the period's. */
export function accessEndsAt(sub: AccessFields): number {
  const periodEnd = Date.parse(sub.current_period_end);
  if (!sub.provider_subscription_id || !sub.grace_ends_at || Number(sub.cancel_at_period_end) === 1) return periodEnd;
  const graceEnd = Date.parse(sub.grace_ends_at);
  return graceEnd > periodEnd ? graceEnd : periodEnd;
}

/** Whether the plan's features apply now. A past-due plan counts only while its grace period runs. */
export function planInForce(sub: AccessFields, priceMinor: number, nowMs: number = Date.now()): boolean {
  if (sub.status === "past_due") return Boolean(sub.provider_subscription_id) && accessEndsAt(sub) > nowMs;
  if (sub.status !== "active" && sub.status !== "trialing") return false;
  return priceMinor <= 0 || accessEndsAt(sub) > nowMs;
}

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
 * calls it when it starts one, with the same grace period and credit settings as the routes. Calling it again is safe.
 * False, and nothing written, when the subscription or the customer already belongs to another workspace, or the
 * subscription is linked with other terms.
 */
export async function linkProviderSubscription(
  db: D1Like,
  workspaceId: string,
  input: LinkInput,
  options: ApplyOptions = { graceDays: DEFAULT_GRACE_DAYS, credits: {} },
): Promise<boolean> {
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) throw new RangeError("a linked subscription needs a positive whole price");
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

/** Applies the events kept for a subscription that is linked now, oldest first. One that cannot be applied yet stays. */
export async function applyPendingEvents(db: D1Like, subscriptionId: string, options: ApplyOptions): Promise<void> {
  for (const event of await pendingEventsOf(db, subscriptionId)) await applySubscriptionEvent(db, event, options);
}

/** A link by the provider's id alone: a signed event names no workspace, the link says which one it is. */
async function findLink(db: D1Like, subscriptionId: string): Promise<ProviderLinkRow | null> {
  return (
    systemScope(db, "a signed provider event names a subscription; its link says which workspace it belongs to")
      // tenant-lint: allow a signed provider event names a subscription by its id; the row says which workspace it belongs to
      .raw("SELECT * FROM sub_provider_links WHERE provider_subscription_id = ?", [subscriptionId])
      .first<ProviderLinkRow>()
  );
}

export type SubscriptionEventResult =
  | { status: "applied"; workspaceId: string; state: string }
  /** Recorded, but the plan does not change: an older period, a canceled plan, or another plan in force. */
  | { status: "recorded"; workspaceId: string }
  | { status: "already_processed" }
  /** No workspace has this subscription yet: kept, and applied when it is linked. */
  | { status: "kept" }
  /** As many events are waiting as may be kept; the provider should send it again. */
  | { status: "not_kept" }
  | { status: "verification_mismatch"; field: "customer" | "amount" | "currency" | "period" }
  /** Other writers kept winning; the provider should send it again. */
  | { status: "busy" };

type Facts = Pick<
  ProviderLinkRow,
  "paid_through" | "access_ends_at" | "canceled_at" | "last_failed_at" | "failed_attempts" | "lapsed_period" | "dunning_next_at"
>;

/** The facts and the plan row one event leads to; `row` is null when the plan row stays as it is. Pure. */
export function nextState(
  link: ProviderLinkRow,
  row: ManagedSubscriptionRow | null,
  rowPriceMinor: number,
  event: SubscriptionEvent,
  graceDays: number,
  nowMs: number,
): { facts: Facts; row: ManagedSubscriptionRow | null } {
  const facts: Facts = {
    paid_through: link.paid_through,
    access_ends_at: link.access_ends_at,
    canceled_at: link.canceled_at,
    last_failed_at: link.last_failed_at,
    failed_attempts: link.failed_attempts,
    lapsed_period: link.lapsed_period,
    dunning_next_at: link.dunning_next_at,
  };
  const managed = row !== null && row.provider_subscription_id === link.provider_subscription_id;
  const graceEnd = (paidThrough: string) => (facts.canceled_at ? paidThrough : new Date(Date.parse(paidThrough) + graceDays * DAY_MS).toISOString());

  if (event.type === "paid") {
    const end = event.period!.end;
    if (link.paid_through !== null && end <= link.paid_through) return { facts, row: null };
    const ends = graceEnd(end);
    Object.assign(facts, { paid_through: end, access_ends_at: ends, last_failed_at: null, failed_attempts: 0, lapsed_period: null, dunning_next_at: null });
    // A period that is over gives nothing back; a different plan that was paid for and still runs is not replaced.
    if (Date.parse(ends) <= nowMs) return { facts, row: null };
    if (row && !managed && rowPriceMinor > 0 && planInForce(row, rowPriceMinor, nowMs)) return { facts, row: null };
    return {
      facts,
      row: {
        plan_id: link.plan_id,
        status: "active",
        current_period_end: end,
        cancel_at_period_end: managed ? row.cancel_at_period_end : 0,
        provider_subscription_id: link.provider_subscription_id,
        grace_ends_at: ends,
        past_due_since: null,
      },
    };
  }

  if (event.type === "canceled") {
    facts.canceled_at ??= event.occurredAt;
    facts.access_ends_at = link.paid_through;
    // What was paid for stays; there is no further charge to wait for, so the grace period is over.
    return { facts, row: managed && link.paid_through ? { ...row, grace_ends_at: link.paid_through } : null };
  }

  // A failed charge for a period that is paid (it arrived late), or before anything was paid, changes nothing.
  if (link.paid_through === null || event.period!.end <= link.paid_through || facts.canceled_at) return { facts, row: null };
  facts.failed_attempts += 1;
  if (facts.last_failed_at === null || event.occurredAt > facts.last_failed_at) facts.last_failed_at = event.occurredAt;
  // Only a plan that runs can fall behind: never one a member canceled, and never one that has already lapsed.
  if (!managed || row.cancel_at_period_end === 1 || (row.status !== "active" && row.status !== "past_due")) return { facts, row: null };
  facts.dunning_next_at ??= new Date(nowMs).toISOString();
  const since = row.past_due_since !== null && row.past_due_since < event.occurredAt ? row.past_due_since : event.occurredAt;
  return { facts, row: { ...row, status: "past_due", past_due_since: since } };
}

const ROW_COLUMNS = "plan_id, status, current_period_end, cancel_at_period_end, provider_subscription_id, grace_ends_at, past_due_since";
const rowValues = (row: ManagedSubscriptionRow) => [
  row.plan_id,
  row.status,
  row.current_period_end,
  row.cancel_at_period_end,
  row.provider_subscription_id,
  row.grace_ends_at,
  row.past_due_since,
];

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
      .prepare("SELECT 1 AS seen FROM sub_provider_events WHERE event_id = ? AND workspace_id = ?")
      .bind(event.eventId, link.workspace_id)
      .first();
    if (seen) {
      await dropPendingEvent(db, event.eventId);
      return { status: "already_processed" };
    }

    const row = await db.prepare(`SELECT ${ROW_COLUMNS} FROM sub_subscriptions WHERE workspace_id = ?`).bind(link.workspace_id).first<ManagedSubscriptionRow>();
    const price = row ? await db.prepare("SELECT price_cents FROM sub_plans WHERE id = ?").bind(row.plan_id).first<{ price_cents: number }>() : null;
    const next = nextState(link, row, price?.price_cents ?? 0, event, options.graceDays, nowMs);
    const now = new Date(nowMs).toISOString();
    const token = crypto.randomUUID();
    // The claim holds only if the link and the plan row are still the ones read above; every later write needs it.
    const unchanged = row
      ? {
          sql: `EXISTS (SELECT 1 FROM sub_subscriptions WHERE workspace_id = ? AND ${ROW_COLUMNS.split(", ")
            .map((c) => `${c} IS ?`)
            .join(" AND ")})`,
          binds: [link.workspace_id, ...rowValues(row)],
        }
      : { sql: "NOT EXISTS (SELECT 1 FROM sub_subscriptions WHERE workspace_id = ?)", binds: [link.workspace_id] };
    const claimed = "EXISTS (SELECT 1 FROM sub_provider_events WHERE event_id = ? AND apply_token = ?)";
    const f = next.facts;
    const statements = [
      db
        .prepare(
          "INSERT INTO sub_provider_events (event_id, workspace_id, provider_subscription_id, type, outcome, occurred_at, amount_minor, currency, apply_token, created_at) " +
            `SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sub_provider_links WHERE provider_subscription_id = ? AND workspace_id = ? AND revision = ?) AND ${unchanged.sql} ` +
            "ON CONFLICT (event_id) DO NOTHING",
        )
        .bind(
          event.eventId,
          link.workspace_id,
          link.provider_subscription_id,
          event.type,
          next.row ? next.row.status : "recorded",
          event.occurredAt,
          event.amountMinor ?? null,
          event.currency ?? null,
          token,
          now,
          link.provider_subscription_id,
          link.workspace_id,
          link.revision,
          ...unchanged.binds,
        ),
      db
        .prepare(
          "UPDATE sub_provider_links SET paid_through = ?, access_ends_at = ?, canceled_at = ?, last_failed_at = ?, failed_attempts = ?, lapsed_period = ?, dunning_next_at = ?, revision = revision + 1 " +
            `WHERE provider_subscription_id = ? AND workspace_id = ? AND ${claimed}`,
        )
        .bind(
          f.paid_through,
          f.access_ends_at,
          f.canceled_at,
          f.last_failed_at,
          f.failed_attempts,
          f.lapsed_period,
          f.dunning_next_at,
          link.provider_subscription_id,
          link.workspace_id,
          event.eventId,
          token,
        ),
    ];
    if (next.row) {
      statements.push(
        db
          .prepare(
            `INSERT INTO sub_subscriptions (workspace_id, ${ROW_COLUMNS}, created_at, updated_at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${claimed} ` +
              `ON CONFLICT (workspace_id) DO UPDATE SET ${ROW_COLUMNS.split(", ")
                .map((c) => `${c} = excluded.${c}`)
                .join(", ")}, credits_granted_period = NULL, credits_retry_after = NULL, updated_at = excluded.updated_at`,
          )
          .bind(link.workspace_id, ...rowValues(next.row), now, now, event.eventId, token),
      );
    }
    // Every paid period is recorded as a paid plan order, once per period, so its plan credits are granted, and retried,
    // exactly as a one-off payment's are (credits.ts). A payment that arrived late was still paid.
    const order =
      event.type === "paid"
        ? { order_id: await periodOrderId(link.provider_subscription_id, event.period!.end), workspace_id: link.workspace_id, plan_id: link.plan_id }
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
            link.amount_minor,
            link.currency,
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

    if (!next.row) return { status: "recorded", workspaceId: link.workspace_id };
    await auditPlanEvent(
      db,
      options.credits,
      link.workspace_id,
      `subscription.provider_${event.type}`,
      link.plan_id,
      { planId: link.plan_id, state: next.row.status, occurredAt: event.occurredAt, paidThrough: f.paid_through },
      `provider-event:${event.eventId}`,
    );
    return { status: "applied", workspaceId: link.workspace_id, state: next.row.status };
  }
  return { status: "busy" };
}

/** The plan order id of one paid period of a provider subscription. Not the form a one-off order has, so no webhook can name it. */
async function periodOrderId(subscriptionId: string, periodEnd: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([subscriptionId, periodEnd])));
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
      "INSERT INTO sub_provider_events (event_id, workspace_id, provider_subscription_id, type, outcome, occurred_at, amount_minor, currency, apply_token, created_at) " +
        "VALUES (?, ?, ?, 'paid', ?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING",
    )
    .bind(
      event.eventId,
      link.workspace_id,
      link.provider_subscription_id,
      `refused:${field}`,
      event.occurredAt,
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
