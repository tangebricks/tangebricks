import { checkGatewayOrder, scoped } from "@tangebricks/sdk";
import type { D1Like, GatewayOrder, PaymentGateway, PaymentMismatchField } from "@tangebricks/sdk";
import type { BillingInterval } from "./catalog.ts";
import { auditPlanEvent, grantPaidPlanCredits } from "./credits.ts";
import type { PaidPlanCreditOutcome, PlanCreditsConfig } from "./credits.ts";
import { baseOf, factsUnchanged, isStopped, isUnpaid, planInForce, planRowFrom, readBillingFacts, storeRow, unlinkedRow } from "./plan-state.ts";
import type { BillingFacts, ManagedSubscriptionRow, PricedLink, ProviderLinkRow } from "./plan-state.ts";

/**
 * Story 3.7: a paid plan change waits for a verified payment.
 *
 * `POST /subscriptions/checkout` records a pending plan order (`sub_plan_orders`) for the plan's price at that moment
 * and creates the provider order for exactly that amount. Nothing about the subscription changes then. Only the
 * provider's webhook (`POST /plans/webhook`), once its signature holds, applies it: the order is re-fetched from the
 * provider and must be PAID for this order id, exactly the stored amount, the stored currency and the user who started
 * it. The order is applied at the stored price, which is what the provider charged, and buys the stored interval and
 * credits, whatever the plan is sold as since (story 14.38). Then one D1 batch claims the order (pending -> applied, with
 * a fresh token) and switches the subscription only if that claim is this call's, so replayed or concurrent webhooks switch it once. The plan's credits for the paid
 * period are then granted under a ledger key unique to the order, so they are granted once. A paid order that does not
 * match its row is marked `mismatch` once (terminal, audited) and changes nothing.
 */

/** The order ids this brick creates; a provider event naming anything else is another brick's. */
export const PLAN_ORDER_ID = /^plan_[0-9a-f]{24}$/;

/** A pending checkout this young blocks another one for the same workspace and plan (409 CHECKOUT_PENDING). */
export const CHECKOUT_PENDING_MS = 30 * 60 * 1000;

const DAY_MS = 86_400_000;

export interface PlanOrderRow {
  order_id: string;
  workspace_id: string;
  user_id: string | null;
  plan_id: string;
  amount_minor: number;
  currency: string;
  provider_ref: string | null;
  status: "pending" | "applied" | "mismatch";
  refilled: number;
  /** Story 14.38: what was offered when the checkout started. Null on an order from before that was stored. */
  billing_interval: BillingInterval | null;
  credits: number | null;
}

/** SQLite's `datetime('now')` form of an instant, which `created_at` holds. */
export const sqliteTime = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 19);

/**
 * Whether the workspace has a checkout for this plan that is still pending and younger than CHECKOUT_PENDING_MS. An
 * older one no longer blocks a new checkout; it can still be applied if its payment arrives.
 */
export async function hasPendingCheckout(db: D1Like, workspaceId: string, planId: string, nowMs: number = Date.now()): Promise<boolean> {
  const row = await scoped(db, workspaceId).first<{ order_id: string }>("sub_plan_orders", "plan_id = ? AND status = 'pending' AND created_at > ?", [
    planId,
    sqliteTime(nowMs - CHECKOUT_PENDING_MS),
  ]);
  return row !== null;
}

/**
 * What a payment for this plan does not end, for the answer of its checkout: the linked subscriptions that have not ended at the
 * provider, whoever linked them, and the other plans with a checkout that is pending and younger than CHECKOUT_PENDING_MS
 * (paid too, the later payment counts). Read once the order is stored, so of two checkouts at the same moment one names the other.
 */
export async function besideCheckout(
  db: D1Like,
  workspaceId: string,
  planId: string,
  nowMs: number = Date.now(),
): Promise<{ other_subscriptions?: string[]; open_checkouts?: string[] }> {
  const links = await db
    .prepare("SELECT provider_subscription_id AS id FROM sub_provider_links WHERE workspace_id = ? AND canceled_at IS NULL ORDER BY id")
    .bind(workspaceId)
    .all<{ id: string }>();
  const rows = await db
    .prepare("SELECT DISTINCT plan_id FROM sub_plan_orders WHERE workspace_id = ? AND plan_id <> ? AND status = 'pending' AND created_at > ? ORDER BY plan_id")
    .bind(workspaceId, planId, sqliteTime(nowMs - CHECKOUT_PENDING_MS))
    .all<{ plan_id: string }>();
  return {
    ...(links.results.length > 0 ? { other_subscriptions: links.results.map((link) => link.id) } : {}),
    ...(rows.results.length > 0 ? { open_checkouts: rows.results.map((row) => row.plan_id) } : {}),
  };
}

/** Creates the provider order for the plan's price, then records it as pending. Throws what the gateway throws. */
export async function createPlanOrder(
  db: D1Like,
  gateway: PaymentGateway,
  workspaceId: string,
  /** `billingInterval` and `credits` (whole ones): what the amount buys. Left out, the plan and the settings decide when it is paid. */
  order: { userId: string; planId: string; amountMinor: number; currency: string; billingInterval?: BillingInterval; credits?: number },
  /** Story 14.12: asked again once the order is stored, when the workspace has a subscription that has not ended. */
  refusal: () => Promise<CheckoutRefusal | null> = () => Promise.resolve(null),
): Promise<{ orderId: string; paymentSessionId: string }> {
  if (!Number.isSafeInteger(order.amountMinor) || order.amountMinor <= 0) throw new RangeError("a plan order needs a positive whole price");
  const orderId = `plan_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  const created = await gateway.createOrder({ orderId, amountMinor: order.amountMinor, currency: order.currency, customerId: order.userId });
  try {
    await scoped(db, workspaceId).insert("sub_plan_orders", {
      order_id: orderId,
      user_id: order.userId,
      plan_id: order.planId,
      amount_minor: order.amountMinor,
      currency: order.currency,
      provider_ref: created.providerRef,
      status: "pending",
      billing_interval: order.billingInterval ?? null,
      credits: order.credits ?? null,
    });
  } catch (error) {
    // The provider has an order this brick has no row for: say which, so it can be found and cancelled.
    console.error(`subscription-plans: provider order created but not recorded (order ${orderId}, provider ref ${created.providerRef})`);
    throw error;
  }
  // Story 14.12: a subscription start that got in between wins, also one that was completed since. The payment page of this
  // order was never handed out.
  const now = await db
    .prepare(
      "SELECT EXISTS (SELECT 1 FROM sub_subscription_starts WHERE workspace_id = ? AND status = 'open' AND expires_at > ?) AS starting, " +
        "EXISTS (SELECT 1 FROM sub_provider_links WHERE workspace_id = ? AND canceled_at IS NULL) AS linked",
    )
    .bind(workspaceId, new Date().toISOString(), workspaceId)
    .first<{ starting: number; linked: number }>();
  const code = now?.starting ? "START_PENDING" : now?.linked ? await refusal() : null;
  if (code) {
    await db.prepare("DELETE FROM sub_plan_orders WHERE order_id = ? AND workspace_id = ? AND status = 'pending'").bind(orderId, workspaceId).run();
    throw Object.assign(new Error("a subscription got in between"), { code });
  }
  return { orderId, paymentSessionId: created.paymentSessionId };
}

/** What confirming one plan order found. Only "applied" changed the subscription. */
export type ConfirmPlanOrderResult =
  | { status: "applied"; workspaceId: string; planId: string; refill: PaidPlanCreditOutcome }
  | { status: "already_processed"; refill?: PaidPlanCreditOutcome }
  | { status: "order_not_found" }
  | { status: "gateway_error" }
  /** Terminal: the order is marked `mismatch` (or already was) and nothing changed. */
  | { status: "verification_mismatch"; field: PaymentMismatchField | "plan" | "recorded"; workspaceId: string }
  /** The provider does not show the order paid yet: the webhook answers non-2xx so the provider retries. */
  | { status: "not_paid"; providerStatus: string };

/**
 * One calendar month or year after `fromMs` (ten years for a one-time plan). A month with no such day ends on its last
 * day: Jan 31 plus one month is the end of February.
 */
export function paidPeriodEnd(fromMs: number, interval: string): string {
  if (interval === "one_time") return new Date(fromMs + 3650 * DAY_MS).toISOString();
  const start = new Date(fromMs);
  const months = interval === "year" ? 12 : 1;
  const target = start.getUTCMonth() + months;
  const year = start.getUTCFullYear() + Math.floor(target / 12);
  const month = target % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const end = new Date(fromMs);
  end.setUTCFullYear(year, month, Math.min(start.getUTCDate(), lastDay));
  return end.toISOString();
}

/**
 * Applies a plan order a signed webhook named, if and only if the provider confirms it is paid exactly as stored.
 * Called only after the webhook's signature was verified; the order (and so the workspace) is found by its unguessable
 * id, never by anything else in the request.
 */
export async function confirmPlanOrder(
  db: D1Like,
  gateway: PaymentGateway,
  orderId: string,
  options: { credits: PlanCreditsConfig; nowMs?: number },
): Promise<ConfirmPlanOrderResult> {
  const order = await db
    .prepare(
      // tenant-lint: allow the provider's signed webhook names an order by its unguessable id; the row says which workspace it belongs to, and every write below binds that workspace
      "SELECT order_id, workspace_id, user_id, plan_id, amount_minor, currency, provider_ref, status, refilled, billing_interval, credits FROM sub_plan_orders WHERE order_id = ?",
    )
    .bind(orderId)
    .first<PlanOrderRow>();
  if (!order) return { status: "order_not_found" };
  if (order.status === "mismatch") return { status: "verification_mismatch", field: "recorded", workspaceId: order.workspace_id };
  const nowMs = options.nowMs ?? Date.now();
  if (order.status === "applied") {
    // A replay. The switch is done; only a refill that failed earlier is tried again (keyed by the order: at most once).
    if (order.refilled === 0) return { status: "already_processed", refill: await refillSafely(db, options.credits, order, nowMs) };
    return { status: "already_processed" };
  }

  let paid: GatewayOrder;
  try {
    paid = await gateway.fetchOrder(order.order_id, order.provider_ref ?? undefined);
  } catch {
    return { status: "gateway_error" };
  }
  if (paid.status !== "PAID") return { status: "not_paid", providerStatus: typeof paid.status === "string" ? paid.status.slice(0, 32) : "unknown" };
  const check = checkGatewayOrder(
    { orderId: order.order_id, amountMinor: order.amount_minor, currency: order.currency, customerId: order.user_id ?? "" },
    paid,
  );
  if (!check.ok) return markMismatch(db, options.credits, order, check.field);

  // The order is applied at its stored price (what the provider charged), whatever the plan costs now. A plan that no
  // longer exists cannot be applied.
  const claimed = await applyPaidPeriod(db, order, nowMs);
  if (claimed === "no_plan") return markMismatch(db, options.credits, order, "plan");
  if (claimed === "busy") return { status: "gateway_error" }; // answered 502, so the provider sends it again
  if (claimed === "already_processed") return { status: "already_processed" }; // a concurrent delivery won

  await auditPlanEvent(
    db,
    options.credits,
    order.workspace_id,
    "subscription.plan_upgraded",
    order.plan_id,
    {
      planId: order.plan_id,
      amountMinor: order.amount_minor,
      currency: order.currency,
      interval: claimed.interval,
      verifiedPayment: true,
      renewal: claimed.renewal,
    },
    `plan-order:${order.order_id}`,
  );
  return { status: "applied", workspaceId: order.workspace_id, planId: order.plan_id, refill: await refillSafely(db, options.credits, order, nowMs) };
}

/** A linked plan that will not be renewed: the provider or a member ended it, and what was paid for may still run. */
const willEnd = (link: ProviderLinkRow): boolean => link.canceled_at !== null || isStopped(link);
const endedAtOnce = (link: ProviderLinkRow): boolean => isStopped(link) && link.stopped_now === 1;

/** The period that paying once for a plan at `nowMs` buys, and when it starts. */
function periodBought(facts: BillingFacts, plan: { id: string; billing_interval: string }, nowMs: number): { from: number; bought: ManagedSubscriptionRow } {
  const held = baseOf(facts.row);
  // What was left of a plan canceled at once was given up with it, as for a linked one below.
  const ends = held?.plan_id === plan.id && held.status !== "canceled" ? [Date.parse(held.current_period_end)] : [];
  // A linked plan that was canceled and still runs is paid for already: the bought period follows it.
  for (const link of facts.links)
    if (link.paid_plan_id === plan.id && link.paid_through !== null && willEnd(link) && !endedAtOnce(link)) ends.push(Date.parse(link.paid_through));
  const from = Math.max(nowMs, ...ends.filter(Number.isFinite));
  // A renewal goes on from the plan it renews, for the question which of several paid plans came first.
  const renews = held?.plan_id === plan.id && planInForce(held, facts.basePrice, nowMs);
  return { from, bought: unlinkedRow(plan.id, paidPeriodEnd(from, plan.billing_interval), renews ? held.base_since : new Date(from).toISOString()) };
}

/** Why a plan is not sold once beside a linked subscription. */
export type CheckoutRefusal = "PLAN_MANAGED_BY_PROVIDER" | "SUBSCRIPTION_UNPAID";

/**
 * Story 14.12: why paying once for this plan now is refused, or null. SUBSCRIPTION_UNPAID: a subscription has not ended at the
 * provider and either no payment of it was seen yet, or its access is over because the renewal was not paid. A payment of it
 * may be on its way, or be tried again, and would then be for the same time as what is sold here. The second case is only for
 * one this app started, or any with `recurring` on: for those a cancel in the app would not stop the provider.
 */
export async function checkoutRefusal(
  db: D1Like,
  workspaceId: string,
  plan: { id: string; price_cents: number; billing_interval: string },
  recurring: boolean,
  nowMs: number = Date.now(),
): Promise<CheckoutRefusal | null> {
  const facts = await readBillingFacts(db, workspaceId);
  const charges = (link: PricedLink) =>
    link.canceled_at === null &&
    (link.paid_through === null || ((recurring || link.started_here === 1) && !(Date.parse(link.access_ends_at ?? link.paid_through) > nowMs)));
  if (facts.links.some(charges)) return "SUBSCRIPTION_UNPAID";
  return covers(facts, plan, nowMs) ? "PLAN_MANAGED_BY_PROVIDER" : null;
}

/**
 * Story 14.38: the other plan paid once (or assigned) that this one takes the place of as soon as it is paid, and until when it is
 * paid for. That time is given up: only a payment for the same plan is added to it. Null when there is none. A linked
 * subscription is not one: it is kept, and goes on at the provider (`besideCheckout` names it,
 * and what else may be paid later). As of now.
 */
export async function replacedPlan(
  db: D1Like,
  workspaceId: string,
  planId: string,
  nowMs: number = Date.now(),
): Promise<{ plan_id: string; paid_through: string } | null> {
  const facts = await readBillingFacts(db, workspaceId);
  const held = baseOf(facts.row);
  if (!held || held.plan_id === planId || facts.basePrice <= 0 || !planInForce(held, facts.basePrice, nowMs)) return null;
  return { plan_id: held.plan_id, paid_through: held.current_period_end };
}

/**
 * True when a linked subscription would stay in force if this plan was paid for once now (plan-state.ts), so the payment
 * would buy nothing yet. A renewal that failed counts as if it was paid while its grace period runs: the provider tries again,
 * and a payment then would put the linked plan back over what was bought meanwhile. The same plan can be bought once the linked one will not be renewed: the bought period follows it.
 */
export async function linkCovers(
  db: D1Like,
  workspaceId: string,
  plan: { id: string; price_cents: number; billing_interval: string },
  nowMs: number = Date.now(),
): Promise<boolean> {
  return covers(await readBillingFacts(db, workspaceId), plan, nowMs);
}

function covers(facts: BillingFacts, plan: { id: string; price_cents: number; billing_interval: string }, nowMs: number): boolean {
  const { bought } = periodBought(facts, plan, nowMs);
  const links = facts.links.map((l) => (isUnpaid(l) && Date.parse(l.access_ends_at ?? "") > nowMs ? { ...l, failed_period: null, failed_since: null } : l));
  const inForce = planRowFrom(
    { ...facts, links, row: bought, basePrice: plan.price_cents, baseInterval: plan.billing_interval },
    nowMs,
  )?.provider_subscription_id;
  const link = inForce ? facts.links.find((l) => l.provider_subscription_id === inForce) : undefined;
  return link !== undefined && !(link.paid_plan_id === plan.id && willEnd(link));
}

/**
 * Moves the order from pending to applied, once, and stores the plan row it leads to, in one batch. A renewal of a plan
 * paid once, inside its period, extends that period; anything else starts now. Story 14.11: a linked subscription that is
 * paid for and goes first stays in force, and this period runs underneath it (plan-state.ts). What the plan is sold as now
 * only ranks it there, as on every later read; the period is the one stored with the order (story 14.38).
 */
async function applyPaidPeriod(
  db: D1Like,
  order: PlanOrderRow,
  nowMs: number,
): Promise<{ renewal: boolean; interval: string } | "already_processed" | "busy" | "no_plan"> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    // Read together, after the provider was asked: the plan may be changed at any moment, which stores its old interval on an
    // order that has none (plan-offer.ts). So an order without one is always read with the interval it was offered.
    const plan = await db
      .prepare(
        "SELECT o.billing_interval AS offered, p.billing_interval, p.price_cents FROM sub_plan_orders o JOIN sub_plans p ON p.id = o.plan_id WHERE o.order_id = ? AND o.workspace_id = ?",
      )
      .bind(order.order_id, order.workspace_id)
      .first<{ offered: string | null; billing_interval: string; price_cents: number }>();
    if (!plan) return "no_plan";
    const interval = plan.offered ?? plan.billing_interval;
    const facts = await readBillingFacts(db, order.workspace_id);
    const { from, bought } = periodBought(facts, { id: order.plan_id, billing_interval: interval }, nowMs);
    const row = planRowFrom({ ...facts, row: bought, basePrice: plan.price_cents, baseInterval: plan.billing_interval }, nowMs) ?? bought;
    const token = crypto.randomUUID();
    const unchanged = factsUnchanged(order.workspace_id, facts);
    const results = await db.batch([
      // The claim: only one call ever moves this order from pending to applied, and only that call's token is stored.
      db
        .prepare(
          `UPDATE sub_plan_orders SET status = 'applied', apply_token = ?, applied_at = ? WHERE order_id = ? AND workspace_id = ? AND status = 'pending' AND ${unchanged.sql}`,
        )
        .bind(token, new Date(nowMs).toISOString(), order.order_id, order.workspace_id, ...unchanged.binds),
      // The switch, only if the claim above is this call's. A workspace with no subscription row yet gets one.
      storeRow(db, order.workspace_id, row, nowMs, {
        sql: "EXISTS (SELECT 1 FROM sub_plan_orders WHERE order_id = ? AND workspace_id = ? AND apply_token = ?)",
        binds: [order.order_id, order.workspace_id, token],
      }),
    ]);
    if ((results[0]?.meta.changes ?? 0) > 0) return { renewal: from !== nowMs, interval };
    const now = await db
      .prepare("SELECT status FROM sub_plan_orders WHERE order_id = ? AND workspace_id = ?")
      .bind(order.order_id, order.workspace_id)
      .first<{ status: string }>();
    if (now?.status !== "pending") return "already_processed";
  }
  return "busy";
}

/** Marks a pending order `mismatch` once (terminal) and audits it; the log and the audit row name the field only. */
async function markMismatch(
  db: D1Like,
  credits: PlanCreditsConfig,
  order: PlanOrderRow,
  field: PaymentMismatchField | "plan",
): Promise<ConfirmPlanOrderResult> {
  const marked = await db
    .prepare("UPDATE sub_plan_orders SET status = 'mismatch' WHERE order_id = ? AND workspace_id = ? AND status = 'pending'")
    .bind(order.order_id, order.workspace_id)
    .run();
  if (marked.meta.changes > 0) {
    await auditPlanEvent(
      db,
      credits,
      order.workspace_id,
      "subscription.plan_payment_mismatch",
      order.plan_id,
      { planId: order.plan_id, field, orderId: order.order_id },
      `plan-order-mismatch:${order.order_id}`,
    );
  }
  return { status: "verification_mismatch", field, workspaceId: order.workspace_id };
}

/** The paid period's credits; a failure is logged and left to a replayed webhook or the sweep (never fails the switch). */
async function refillSafely(db: D1Like, credits: PlanCreditsConfig, order: PlanOrderRow, nowMs: number): Promise<PaidPlanCreditOutcome> {
  try {
    return await grantPaidPlanCredits(db, credits, order, nowMs);
  } catch (error) {
    console.error(JSON.stringify({ brick: "subscription-plans", event: "plan_refill_error", message: error instanceof Error ? error.message : String(error) }));
    return "failed";
  }
}
