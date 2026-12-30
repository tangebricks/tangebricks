import type { D1Like, SubscriptionEvent } from "@tangebricks/sdk";
import { auditPlanEvent } from "./credits.ts";
import type { PlanCreditsConfig } from "./credits.ts";

/**
 * Story 14.11 (beta): a workspace's plan row, worked out from stored facts (docs/billing-past-due.md): what is known about
 * each of its linked provider subscriptions, and the plan it holds without one. The same facts give the same row, so the
 * order in which events arrived cannot matter.
 */
const DAY_MS = 86_400_000;
const ATTEMPTS = 5;
/** The provider's times are whole seconds of another clock: a payment counts as made before a cancel only when it is older than this. */
const CLOCK_MARGIN_MS = 60_000;

export interface ProviderLinkRow {
  provider_subscription_id: string;
  workspace_id: string;
  customer_id: string;
  plan_id: string;
  amount_minor: number;
  currency: string;
  paid_plan_id: string | null;
  paid_through: string | null;
  access_ends_at: string | null;
  canceled_at: string | null;
  failed_period: string | null;
  failed_since: string | null;
  stopped_period: string | null;
  stopped_at: string | null;
  stopped_now: number;
  dunning_next_at: string | null;
  paid_since: string | null;
  resumed_after: string | null;
  /** Story 14.12: when the provider is set to end it, as it said last. */
  ends_at: string | null;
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
  base_plan_id: string | null;
  base_period_end: string | null;
  base_cancel_at_period_end: number | null;
  base_since: string | null;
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
  return (priceMinor <= 0 && !sub.provider_subscription_id) || accessEndsAt(sub) > nowMs;
}

/** A link with the price and interval of the plan it paid for, and of the plan its terms name now (-1 and null when there is no such plan). */
export type PricedLink = ProviderLinkRow & {
  price: number;
  billing_interval: string | null;
  terms_price: number;
  terms_interval: string | null;
  started_here: number;
};

export interface BillingFacts {
  links: PricedLink[];
  row: ManagedSubscriptionRow | null;
  /** The price and interval of the plan held without a link: the row's own plan, or the one kept underneath a linked one. */
  basePrice: number;
  baseInterval: string | null;
}

const ROW_COLUMNS = [
  "plan_id",
  "status",
  "current_period_end",
  "cancel_at_period_end",
  "provider_subscription_id",
  "grace_ends_at",
  "past_due_since",
  "base_plan_id",
  "base_period_end",
  "base_cancel_at_period_end",
  "base_since",
] as const;
const rowValues = (row: ManagedSubscriptionRow) => ROW_COLUMNS.map((column) => row[column]);
const NO_LINK = {
  provider_subscription_id: null,
  grace_ends_at: null,
  past_due_since: null,
  base_plan_id: null,
  base_period_end: null,
  base_cancel_at_period_end: null,
  base_since: null,
};

/** A plan row that no provider subscription manages. `since`: when it was paid for or assigned (null for a free one). */
export const unlinkedRow = (planId: string, periodEnd: string, since: string | null = null, cancelAtPeriodEnd = 0): ManagedSubscriptionRow => ({
  plan_id: planId,
  status: "active",
  current_period_end: periodEnd,
  cancel_at_period_end: cancelAtPeriodEnd,
  ...NO_LINK,
  base_since: since,
});

/** The plan the workspace holds without a link: its row, or what the row keeps underneath a linked plan. */
export function baseOf(row: ManagedSubscriptionRow | null): ManagedSubscriptionRow | null {
  if (!row || row.provider_subscription_id === null) return row;
  return row.base_plan_id && row.base_period_end
    ? unlinkedRow(row.base_plan_id, row.base_period_end, row.base_since, row.base_cancel_at_period_end ?? 0)
    : null;
}

/** A member canceled this subscription here, and nothing new was paid since. */
export const isStopped = (link: ProviderLinkRow): boolean => link.stopped_period !== null && link.stopped_period === link.paid_through;
/** The provider is set to end this subscription by the end of what is paid, so no renewal is expected. */
const isEnding = (link: ProviderLinkRow): boolean =>
  link.ends_at !== null && link.paid_through !== null && Date.parse(link.ends_at) <= Date.parse(link.paid_through);
const graceEnd = (paidThrough: string, graceDays: number) => new Date(Date.parse(paidThrough) + graceDays * DAY_MS).toISOString();
/** The facts once the provider said when it will end the subscription (null: it goes on). `resumed`: a member took back a cancel made here. */
export function withPlannedEnd<T extends ProviderLinkRow>(link: T, endsAt: string | null, graceDays: number, resumed: boolean): T {
  const next = { ...link, ends_at: endsAt };
  if (resumed && link.stopped_at !== null) Object.assign(next, { stopped_period: null, stopped_at: null, stopped_now: 0, resumed_after: link.stopped_at });
  if (next.paid_through === null) return next;
  if (isStopped(next) || isEnding(next)) next.access_ends_at = next.paid_through;
  else if (isStopped(link) || isEnding(link)) next.access_ends_at = graceEnd(next.paid_through, graceDays);
  return next;
}
/** The facts of a link that a member cancels now; `PlanService.stopLinks` writes the same. */
export const stoppedLink = <T extends ProviderLinkRow>(link: T, immediately: boolean, nowMs: number): T => ({
  ...link,
  stopped_now: immediately || (isStopped(link) && link.stopped_now === 1) ? 1 : 0,
  stopped_period: link.paid_through,
  stopped_at: new Date(nowMs).toISOString(),
  access_ends_at: link.paid_through,
  dunning_next_at: null,
});
/** The row once a member canceled the plan it holds without a link, which may be the one underneath a linked plan. */
export function baseCanceled(row: ManagedSubscriptionRow, immediately: boolean): ManagedSubscriptionRow {
  if (row.provider_subscription_id === null) return immediately ? { ...row, status: "canceled" } : { ...row, cancel_at_period_end: 1 };
  if (row.base_plan_id === null) return row;
  return immediately
    ? { ...row, base_plan_id: null, base_period_end: null, base_cancel_at_period_end: null, base_since: null }
    : { ...row, base_cancel_at_period_end: 1 };
}
/** The renewal is unpaid, and somebody is expected to pay it. */
export const isUnpaid = (link: ProviderLinkRow): boolean =>
  link.paid_through !== null && link.failed_period !== null && link.canceled_at === null && !isStopped(link);

/** The row a link that was paid leads to, when it is the one in force. */
function linkRow(link: ProviderLinkRow, paidThrough: string): ManagedSubscriptionRow {
  const stopped = isStopped(link);
  const unpaid = isUnpaid(link);
  const ending = isEnding(link);
  return {
    ...NO_LINK,
    plan_id: link.paid_plan_id ?? link.plan_id,
    status: stopped && link.stopped_now === 1 ? "canceled" : unpaid ? "past_due" : "active",
    current_period_end: paidThrough,
    cancel_at_period_end: (stopped && link.stopped_now === 0) || (ending && !stopped) ? 1 : 0,
    provider_subscription_id: link.provider_subscription_id,
    grace_ends_at: stopped || ending || link.canceled_at ? paidThrough : link.access_ends_at,
    past_due_since: unpaid ? link.failed_since : null,
  };
}

/** One of several plans that are paid for at the same time. `since` null: it was there before that was recorded, so first. */
interface PaidPlan {
  price: number;
  interval: string | null;
  since: string | null;
  row: ManagedSubscriptionRow;
}

/**
 * How plan `a` compares with plan `b`: the one place where plans are ranked by price (stories 14.12 and 14.25). Prices are
 * compared only over the same length of time, so between plans with the same interval. Prices of different intervals say
 * nothing about which plan is the higher one ("unknown"), converted to a day or a month neither: a year can be discounted
 * below a month of a lower plan, and a plan paid once can cost anything.
 */
export function comparePlans(
  a: { price: number; interval: string | null },
  b: { price: number; interval: string | null },
): "dearer" | "same" | "cheaper" | "unknown" {
  if (a.interval !== b.interval) return "unknown";
  return a.price > b.price ? "dearer" : a.price < b.price ? "cheaper" : "same";
}

/**
 * Story 14.12: which of several paid plans is in force. A plan gives way only to a dearer one (`comparePlans`). Where the prices
 * say nothing, the one that has been paid for longest without a break stays, and the other takes over when it ends.
 */
function firstOf(plans: PaidPlan[]): ManagedSubscriptionRow | undefined {
  const undominated = plans.filter((plan) => !plans.some((other) => comparePlans(other, plan) === "dearer"));
  const order = (a: PaidPlan, b: PaidPlan) => {
    const [x, y] = [a.since ?? "", b.since ?? ""];
    if (x !== y) return x < y ? -1 : 1;
    return (a.row.provider_subscription_id ?? "") < (b.row.provider_subscription_id ?? "") ? -1 : 1;
  };
  return undominated.sort(order)[0]?.row;
}

/**
 * The plan row the facts lead to at `nowMs`. Pure.
 *
 * 1. Of the plans that are paid for now, the one `firstOf` names. A linked plan whose renewal is neither paid nor failed yet
 *    still counts until its grace period ends.
 * 2. Else, of the linked plans whose renewal failed, the same choice among those inside their grace period.
 * 3. Else the plan the row is about, brought up to date: it has ended, or it is a free or canceled one.
 */
export function planRowFrom(facts: BillingFacts, nowMs: number): ManagedSubscriptionRow | null {
  const later = (iso: string | null) => iso !== null && Date.parse(iso) > nowMs;
  const held = baseOf(facts.row);
  const base = held && facts.basePrice > 0 && planInForce(held, facts.basePrice, nowMs) ? held : null;
  const paid: PaidPlan[] = base ? [{ price: facts.basePrice, interval: facts.baseInterval, since: base.base_since, row: base }] : [];
  const grace: PaidPlan[] = [];
  let current: ManagedSubscriptionRow | null = null;
  for (const link of facts.links) {
    if (link.paid_through === null) continue;
    const row = linkRow(link, link.paid_through);
    if (link.provider_subscription_id === facts.row?.provider_subscription_id) current = row;
    if (!planInForce(row, link.price, nowMs)) continue;
    (later(link.paid_through) || row.status !== "past_due" ? paid : grace).push({
      price: link.price,
      interval: link.billing_interval,
      since: link.paid_since,
      row,
    });
  }
  const row = firstOf(paid) ?? firstOf(grace) ?? current ?? held;
  if (!row || row.provider_subscription_id === null || !base) return row;
  return {
    ...row,
    base_plan_id: base.plan_id,
    base_period_end: base.current_period_end,
    base_cancel_at_period_end: base.cancel_at_period_end,
    base_since: base.base_since,
  };
}

export async function readBillingFacts(db: D1Like, workspaceId: string): Promise<BillingFacts> {
  const links = (
    await db
      .prepare(
        "SELECT l.*, COALESCE(p.price_cents, -1) AS price, p.billing_interval, COALESCE(t.price_cents, -1) AS terms_price, t.billing_interval AS terms_interval, EXISTS (SELECT 1 FROM sub_subscription_starts c WHERE c.workspace_id = ? AND c.customer_id = l.customer_id) AS started_here FROM sub_provider_links l " +
          "LEFT JOIN sub_plans p ON p.id = l.paid_plan_id LEFT JOIN sub_plans t ON t.id = l.plan_id WHERE l.workspace_id = ?",
      )
      .bind(workspaceId, workspaceId)
      .all<PricedLink>()
  ).results;
  const stored = await db
    .prepare(
      `SELECT ${ROW_COLUMNS.map((column) => `s.${column}`).join(", ")}, p.price_cents AS base_price, p.billing_interval AS base_interval FROM sub_subscriptions s ` +
        "LEFT JOIN sub_plans p ON p.id = CASE WHEN s.provider_subscription_id IS NULL THEN s.plan_id ELSE s.base_plan_id END WHERE s.workspace_id = ?",
    )
    .bind(workspaceId)
    .first<ManagedSubscriptionRow & { base_price: number | null; base_interval: string | null }>();
  if (!stored) return { links, row: null, basePrice: 0, baseInterval: null };
  const { base_price: basePrice, base_interval: baseInterval, ...row } = stored;
  return { links, row, basePrice: basePrice ?? 0, baseInterval };
}

export interface SqlCondition {
  sql: string;
  binds: Array<string | number | null>;
}

/** Holds only while the row and every link of the workspace are the ones that were read. */
export function factsUnchanged(workspaceId: string, facts: BillingFacts): SqlCondition {
  const links = facts.links.reduce((sum, link) => sum + link.revision + 1, 0);
  const row = facts.row
    ? {
        sql: `EXISTS (SELECT 1 FROM sub_subscriptions WHERE workspace_id = ? AND ${ROW_COLUMNS.map((column) => `${column} IS ?`).join(" AND ")})`,
        binds: [workspaceId, ...rowValues(facts.row)],
      }
    : { sql: "NOT EXISTS (SELECT 1 FROM sub_subscriptions WHERE workspace_id = ?)", binds: [workspaceId] };
  return {
    sql: `(SELECT COALESCE(SUM(revision + 1), 0) FROM sub_provider_links WHERE workspace_id = ?) = ? AND ${row.sql}`,
    binds: [workspaceId, links, ...row.binds],
  };
}

export const sameRow = (a: ManagedSubscriptionRow | null, b: ManagedSubscriptionRow | null): boolean =>
  a === b || (a !== null && b !== null && ROW_COLUMNS.every((column) => a[column] === b[column]));

/** The statement that stores a plan row, if `condition` holds, and marks its plan credits as not granted yet. */
export function storeRow(db: D1Like, workspaceId: string, row: ManagedSubscriptionRow, nowMs: number, condition: SqlCondition, resetCredits = true) {
  const now = new Date(nowMs).toISOString();
  return db
    .prepare(
      `INSERT INTO sub_subscriptions (workspace_id, ${ROW_COLUMNS.join(", ")}, created_at, updated_at) SELECT ?, ${ROW_COLUMNS.map(() => "?").join(", ")}, ?, ? WHERE ${condition.sql} ` +
        `ON CONFLICT (workspace_id) DO UPDATE SET ${ROW_COLUMNS.map((column) => `${column} = excluded.${column}`).join(", ")}, ` +
        `${resetCredits ? "credits_granted_period = NULL, credits_retry_after = NULL, " : ""}updated_at = excluded.updated_at`,
    )
    .bind(workspaceId, ...rowValues(row), now, now, ...condition.binds);
}

/**
 * Brings the plan row up to date with the facts and the time: another paid plan takes over, or a priced plan that ended
 * becomes the default tier. True when the row may no longer be `seen`, the one the caller read, whoever changed it: the
 * caller has to read again. False only when `seen` is still the row and is up to date.
 */
export async function settlePlanRow(
  db: D1Like,
  workspaceId: string,
  seen: ManagedSubscriptionRow,
  options: { nowMs: number; defaultPlanId: () => Promise<string>; credits: PlanCreditsConfig },
): Promise<boolean> {
  const { nowMs } = options;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const facts = await readBillingFacts(db, workspaceId);
    let next = planRowFrom(facts, nowMs);
    if (!facts.row || !next) return true; // there is no row any more
    const priced = next.provider_subscription_id !== null || facts.basePrice > 0;
    if (priced && !(accessEndsAt(next) > nowMs)) next = unlinkedRow(await options.defaultPlanId(), new Date(nowMs + 3650 * DAY_MS).toISOString());
    if (sameRow(facts.row, next)) return !sameRow(facts.row, seen);
    // With plan credits off nothing reads the marker.
    const stored = await storeRow(
      db,
      workspaceId,
      next,
      nowMs,
      factsUnchanged(workspaceId, facts),
      Boolean(options.credits.charger && options.credits.planCredits),
    ).run();
    if (stored.meta.changes === 0) continue; // another writer was first: read again
    const was = facts.row;
    if (!(accessEndsAt(was) > nowMs)) {
      await auditPlanEvent(
        db,
        options.credits,
        workspaceId,
        "subscription.plan_lapsed",
        was.plan_id,
        { planId: was.plan_id, periodEnd: was.current_period_end, canceled: was.cancel_at_period_end === 1, now: next.plan_id },
        `plan-lapse:${was.plan_id}:${was.current_period_end}`,
      );
    }
    return true;
  }
  return true; // other writers kept winning, so the row is not the one that was read
}

/** One charge the provider reported: the period it was for, and when it was paid or failed. */
export interface Charge {
  start: string | null;
  end: string;
  at: string;
}

/** Every payment that was accepted, every failure and every recorded end of one subscription. `byOwner`: nobody but the app's owner said so. */
export interface ChargeHistory {
  paid: Charge[];
  failed: Charge[];
  ended: Array<{ at: string; byOwner: boolean }>;
}

/**
 * Whether a payment settles a failure for good, whatever terms come after it. It does when it was for the same period; for
 * one that starts later (the failed invoice is of terms that were replaced, and trying it again changes nothing); or when it
 * was made later, and reaches the end of the failed period or starts with it. Only the provider's own times are compared,
 * so the order of arrival does not matter.
 */
const settles = (paid: Charge, failed: Charge): boolean =>
  (paid.start === failed.start && paid.end === failed.end) ||
  (paid.start !== null && failed.start !== null && paid.start > failed.start) ||
  (paid.at > failed.at && (paid.end >= failed.end || paid.start === failed.start));

/**
 * Since when the subscription has been paid for without a break: the time of the first payment of the run that leads to
 * `paidThrough`. A payment made after access from the one before it had ended starts a new run, and so does the one that
 * lifted a cancel made here (`resumedAfter`), because another plan may have taken over in between. Payments only, by the
 * provider's own times, so the order of arrival does not matter.
 */
function paidSince(paid: Charge[], paidThrough: string, resumedAfter: string | null, graceDays: number): string | null {
  const run = paid
    .filter((charge) => resumedAfter === null || Date.parse(charge.at) + CLOCK_MARGIN_MS >= Date.parse(resumedAfter))
    .sort((a, b) => (a.at < b.at ? 1 : -1));
  let since = run.reduce<string | null>((first, charge) => (charge.end === paidThrough && (first === null || charge.at < first) ? charge.at : first), null);
  for (const charge of run) if (since !== null && charge.at < since && Date.parse(charge.end) + graceDays * DAY_MS >= Date.parse(since)) since = charge.at;
  return since;
}

/** The facts one matching event leads to, given the charges stored for the subscription before it. Pure. */
export function factsAfter(link: PricedLink, event: SubscriptionEvent, history: ChargeHistory, graceDays: number, nowMs: number): PricedLink {
  let next = { ...link };
  if (event.type === "canceled" && (next.canceled_at === null || event.occurredAt < next.canceled_at)) next.canceled_at = event.occurredAt;
  const charge = event.period && { start: event.period.start, end: event.period.end, at: event.occurredAt };
  const paid = charge && event.type === "paid" ? [...history.paid, charge] : history.paid;
  if (event.type === "paid") {
    const end = event.period!.end;
    // A payment made after the end that only the app's owner recorded: the provider goes on charging, so it has not ended.
    if (history.ended.some((e) => e.byOwner && e.at === next.canceled_at)) {
      const stands = history.ended.filter((e) => !(e.byOwner && paid.some((p) => p.at > e.at)));
      next.canceled_at = stands.reduce<string | null>((first, e) => (first === null || e.at < first ? e.at : first), null);
    }
    // A new period was paid for after the planned end: the end was taken back, and that was not heard of.
    if (next.ends_at !== null && Date.parse(event.period!.start) >= Date.parse(next.ends_at)) next.ends_at = null;
    // The first payment on changed terms replaces what was paid on the old ones, even when it ends sooner (a yearly plan
    // changed to a dearer monthly one): one subscription has one plan at the provider.
    const otherPlan = next.paid_plan_id !== link.plan_id && Date.parse(end) > nowMs;
    if (next.paid_through === null || end > next.paid_through || otherPlan) {
      next = { ...next, paid_through: end, paid_plan_id: link.plan_id, price: link.terms_price, billing_interval: link.terms_interval };
      // It buys something new, so a cancel made before it is over. One made after it covers it too, however late it arrives.
      if (link.stopped_at !== null)
        next =
          Date.parse(event.occurredAt) + CLOCK_MARGIN_MS < Date.parse(link.stopped_at)
            ? { ...next, stopped_period: end }
            : { ...next, stopped_period: null, stopped_at: null, stopped_now: 0, resumed_after: link.stopped_at };
    }
  }
  if (next.paid_through !== null) {
    if (next.canceled_at || isStopped(next) || isEnding(next)) next.access_ends_at = next.paid_through;
    else if (next.paid_through !== link.paid_through || isStopped(link) || isEnding(link) || link.canceled_at)
      next.access_ends_at = graceEnd(next.paid_through, graceDays);
  }
  const failed = charge && event.type === "payment_failed" ? [...history.failed, charge] : history.failed;
  if (event.type === "paid" && next.paid_through !== null) next.paid_since = paidSince(paid, next.paid_through, next.resumed_after, graceDays);
  const open = failed.filter((f) => (next.paid_through === null || f.end > next.paid_through) && !paid.some((p) => settles(p, f)));
  next.failed_period = open.reduce<string | null>((last, f) => (last === null || f.end > last ? f.end : last), null);
  next.failed_since = open.reduce<string | null>((first, f) => (first === null || f.at < first ? f.at : first), null);
  next.dunning_next_at = isUnpaid(next) ? (link.dunning_next_at ?? new Date(nowMs).toISOString()) : null;
  return next;
}
