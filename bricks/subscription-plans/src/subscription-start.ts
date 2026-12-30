import { isProviderRefusal, systemScope } from "@tangebricks/sdk";
import type { D1Like, SubscriptionGateway, SubscriptionStartNotice, SubscriptionStartState, WorkspaceDeletionGuard } from "@tangebricks/sdk";
import { linkProviderSubscription } from "./past-due.ts";
import type { ApplyOptions } from "./past-due.ts";
import { CHECKOUT_PENDING_MS, sqliteTime } from "./payments.ts";
import { planInForce, planRowFrom, readBillingFacts } from "./plan-state.ts";

/**
 * Story 14.12 (beta, test mode): starts a recurring subscription at the payment provider (docs/billing-past-due.md).
 *
 * The start is stored before the provider is called, with everything the call needs, so a repeat is the same call and starts
 * nothing twice. A workspace has one open start at a time. Starting changes no plan: the subscription is linked when the
 * provider says that the page was completed, and only its signed payment events put a plan in force.
 */
/** How long the provider's page takes a payment. Stripe asks for at least 30 minutes from its own clock, also for a repeat of the call. */
const START_OPEN_MS = 60 * 60 * 1000;
/** How long a page that ended without a notice may still turn out to be completed: the provider tries to deliver one for three days. */
const NOTICE_MARGIN_MS = 3 * 86_400_000;

interface StartRow {
  start_id: string;
  workspace_id: string;
  plan_id: string;
  plan_name: string;
  amount_minor: number;
  currency: string;
  billing_interval: "month" | "year";
  customer_id: string;
  return_url: string;
  provider_session_id: string | null;
  status: "open" | "linked" | "closed";
  expires_at: string;
}

export interface StartRequest {
  workspaceId: string;
  userId: string;
  /** The plan as the server has it. */
  plan: { id: string; name: string; price_cents: number; billing_interval: string };
  currency: string;
  returnUrl: string;
}

export type StartResult =
  | { status: "started"; url: string; planId: string; expiresAt: string }
  | { status: "refused"; code: "ALREADY_SUBSCRIBED" | "PLAN_STILL_PAID" | "CHECKOUT_PENDING" | "START_PENDING"; message: string }
  | { status: "gateway_error" };

const ALREADY: StartResult = {
  status: "refused",
  code: "ALREADY_SUBSCRIBED",
  message: "This workspace already has a recurring subscription at the payment provider, so a second one was not started.",
};

const openStart = (db: D1Like, workspaceId: string) =>
  db.prepare("SELECT * FROM sub_subscription_starts WHERE workspace_id = ? AND status = 'open'").bind(workspaceId).first<StartRow>();

const closeStart = (db: D1Like, row: StartRow) =>
  db
    .prepare("UPDATE sub_subscription_starts SET status = 'closed' WHERE start_id = ? AND workspace_id = ? AND status = 'open'")
    .bind(row.start_id, row.workspace_id)
    .run();

/** Whether the provider's page for a subscription can be paid now. */
export async function isStarting(db: D1Like, workspaceId: string): Promise<boolean> {
  const open = await openStart(db, workspaceId);
  return open !== null && Date.parse(open.expires_at) > Date.now();
}

/**
 * Before anything else is sold: true while a page can still be paid. One whose time is over is settled with the provider first, so
 * a completed one is linked and does not block, or get lost. Without a test-mode gateway it is closed: no real money was
 * taken for it. Throws what the gateway throws.
 */
export async function settleStart(db: D1Like, gatewayOf: () => SubscriptionGateway | undefined, workspaceId: string, options: ApplyOptions): Promise<boolean> {
  const open = await openStart(db, workspaceId);
  if (!open) return false;
  if (Date.parse(open.expires_at) > Date.now()) return true;
  const gateway = gatewayOf();
  const state = gateway ? await currentState(db, gateway, open) : "never_made";
  if (state === "never_made" || state.status === "expired") {
    await closeStart(db, open);
    return false;
  }
  if (state.status === "open") return true;
  if (!state.subscriptionId || !(await linkStart(db, open, { ...state, subscriptionId: state.subscriptionId }, options)))
    throw new Error("the completed start could not be linked");
  return false;
}

/** Why a new start would charge for something the workspace has already, or null. */
async function blocked(db: D1Like, workspaceId: string, nowMs: number): Promise<StartResult | null> {
  const facts = await readBillingFacts(db, workspaceId);
  if (facts.links.some((link) => link.canceled_at === null)) return ALREADY;
  const row = planRowFrom(facts, nowMs);
  const price = row?.provider_subscription_id ? 1 : facts.basePrice;
  if (row && price > 0 && planInForce(row, price, nowMs))
    return {
      status: "refused",
      code: "PLAN_STILL_PAID",
      message: `The plan "${row.plan_id}" is paid for until ${row.current_period_end}. Start a subscription after that, or cancel that plan at once first; what was paid for it is then given up.`,
    };
  const pending = await db
    .prepare("SELECT order_id FROM sub_plan_orders WHERE workspace_id = ? AND status = 'pending' AND created_at > ? LIMIT 1")
    .bind(workspaceId, sqliteTime(nowMs - CHECKOUT_PENDING_MS))
    .first();
  return pending
    ? { status: "refused", code: "CHECKOUT_PENDING", message: "A checkout for a plan is waiting for its payment; try again in a few minutes." }
    : null;
}

async function customerOf(db: D1Like, gateway: SubscriptionGateway, workspaceId: string): Promise<string> {
  const read = () => db.prepare("SELECT customer_id FROM sub_provider_customers WHERE workspace_id = ?").bind(workspaceId).first<{ customer_id: string }>();
  const known = await read();
  if (known) return known.customer_id;
  const made = await gateway.createCustomer({ workspaceId });
  await db
    .prepare("INSERT INTO sub_provider_customers (workspace_id, customer_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(workspaceId, made.customerId, new Date().toISOString())
    .run();
  const stored = await read(); // another request may have been first
  if (!stored) throw new Error("the provider's customer belongs to another workspace");
  return stored.customer_id;
}

/** Repeats, or makes, the one call this row stands for, and keeps the page's id. */
async function callFor(db: D1Like, gateway: SubscriptionGateway, row: StartRow): Promise<SubscriptionStartState> {
  const state = await gateway.startSubscription({
    startId: row.start_id,
    customerId: row.customer_id,
    planName: row.plan_name,
    amountMinor: row.amount_minor,
    currency: row.currency,
    interval: row.billing_interval,
    returnUrl: row.return_url,
    expiresAt: row.expires_at,
  });
  await db
    .prepare("UPDATE sub_subscription_starts SET provider_session_id = ? WHERE start_id = ? AND workspace_id = ? AND provider_session_id IS NULL")
    .bind(state.sessionId, row.start_id, row.workspace_id)
    .run();
  return state;
}

/** What the provider says about an open start now. A repeated call answers what the first one did, so the page itself is asked. */
async function currentState(db: D1Like, gateway: SubscriptionGateway, row: StartRow): Promise<SubscriptionStartState | "never_made"> {
  let sessionId = row.provider_session_id;
  if (sessionId === null) {
    // A page's address is only given out after its id was stored, so nobody can have paid on this one.
    if (!(Date.parse(row.expires_at) > Date.now())) return "never_made";
    sessionId = (await callFor(db, gateway, row)).sessionId;
  }
  return gateway.fetchStart(sessionId);
}

/** Starts a subscription, or goes on with the open start. Throws what the gateway throws. */
export async function startSubscription(db: D1Like, gateway: SubscriptionGateway, request: StartRequest, options: ApplyOptions): Promise<StartResult> {
  const { workspaceId, plan } = request;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const nowMs = Date.now();
    const open = await openStart(db, workspaceId);
    if (open) {
      const running = Date.parse(open.expires_at) > nowMs;
      if (running && open.plan_id !== plan.id)
        return {
          status: "refused",
          code: "START_PENDING",
          message: `A subscription to the plan "${open.plan_id}" is being started. Finish it, or try again after ${open.expires_at}.`,
        };
      const state = await currentState(db, gateway, open);
      if (state === "never_made" || state.status === "expired") {
        await closeStart(db, open);
        continue;
      }
      if (state.status === "complete") {
        if (!state.subscriptionId || !(await linkStart(db, open, { ...state, subscriptionId: state.subscriptionId }, options)))
          return { status: "gateway_error" };
        return ALREADY;
      }
      if (!state.url) return { status: "gateway_error" };
      if (open.plan_id === plan.id) return { status: "started", url: state.url, planId: plan.id, expiresAt: open.expires_at };
      return {
        status: "refused",
        code: "START_PENDING",
        message: `A subscription to the plan "${open.plan_id}" is being started; try again in a few minutes.`,
      };
    }

    const refusal = await blocked(db, workspaceId, nowMs);
    if (refusal) return refusal;
    const customerId = await customerOf(db, gateway, workspaceId);
    const row: StartRow = {
      start_id: `substart_${crypto.randomUUID().replace(/-/g, "")}`,
      workspace_id: workspaceId,
      plan_id: plan.id,
      plan_name: plan.name,
      amount_minor: plan.price_cents,
      currency: request.currency,
      billing_interval: plan.billing_interval === "year" ? "year" : "month",
      customer_id: customerId,
      return_url: request.returnUrl,
      provider_session_id: null,
      status: "open",
      expires_at: new Date(nowMs + START_OPEN_MS).toISOString(),
    };
    // Checked again in the write itself: a checkout, or a start by somebody else, may have got in between.
    const stored = await db
      .prepare(
        "INSERT INTO sub_subscription_starts (start_id, workspace_id, user_id, plan_id, plan_name, amount_minor, currency, billing_interval, customer_id, return_url, status, expires_at, created_at) " +
          "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ? WHERE NOT EXISTS (SELECT 1 FROM sub_provider_links WHERE workspace_id = ? AND canceled_at IS NULL) " +
          "AND NOT EXISTS (SELECT 1 FROM sub_plan_orders WHERE workspace_id = ? AND status = 'pending' AND created_at > ?) ON CONFLICT DO NOTHING",
      )
      .bind(
        row.start_id,
        workspaceId,
        request.userId,
        row.plan_id,
        row.plan_name,
        row.amount_minor,
        row.currency,
        row.billing_interval,
        row.customer_id,
        row.return_url,
        row.expires_at,
        new Date(nowMs).toISOString(),
        workspaceId,
        workspaceId,
        sqliteTime(nowMs - CHECKOUT_PENDING_MS),
      )
      .run();
    if (stored.meta.changes === 0) continue;
    try {
      const state = await callFor(db, gateway, row);
      return state.url ? { status: "started", url: state.url, planId: plan.id, expiresAt: row.expires_at } : { status: "gateway_error" };
    } catch (error) {
      // Only this first call can be known to have made nothing. After any other failure a page may exist: the row stays open.
      if (isProviderRefusal(error)) await closeStart(db, row);
      throw error;
    }
  }
  return { status: "gateway_error" };
}

/**
 * Links the subscription a start led to, with the terms the start was stored with, and applies the payments that arrived
 * before. False, and nothing linked, when the page or the customer is not the start's own. Repeating it is safe.
 */
async function linkStart(
  db: D1Like,
  row: StartRow,
  done: { sessionId: string; subscriptionId: string; customerId: string | null },
  options: ApplyOptions,
): Promise<boolean> {
  if (done.customerId !== row.customer_id || (row.provider_session_id !== null && done.sessionId !== row.provider_session_id)) return false;
  const terms = {
    subscriptionId: done.subscriptionId,
    customerId: row.customer_id,
    planId: row.plan_id,
    amountMinor: row.amount_minor,
    currency: row.currency,
  };
  if (!(await linkProviderSubscription(db, row.workspace_id, terms, options))) return false;
  await db
    .prepare("UPDATE sub_subscription_starts SET status = 'linked', provider_session_id = ? WHERE start_id = ? AND workspace_id = ?")
    .bind(done.sessionId, row.start_id, row.workspace_id)
    .run();
  return true;
}

/** Acts on a signed notice about the provider's page. "ignored" when it is not about a start of this app, whatever it claims. */
export async function receiveStartNotice(db: D1Like, notice: SubscriptionStartNotice, options: ApplyOptions): Promise<"linked" | "closed" | "ignored"> {
  const ignored = (reason: string) => {
    // Money may have been taken for it at the provider, so the app's owner has to be able to see it. No id is logged.
    console.error(JSON.stringify({ brick: "subscription-plans", event: "subscription_start_ignored", type: notice.type, reason }));
    return "ignored" as const;
  };
  if (notice.live) return ignored("live_mode");
  const row = await systemScope(db, "a signed provider notice names a start by its random id; the row says which workspace it belongs to")
    // tenant-lint: allow a signed provider notice names a start by its random id; the row says which workspace it belongs to
    .raw("SELECT * FROM sub_subscription_starts WHERE start_id = ?", [notice.startId])
    .first<StartRow>();
  if (!row) return ignored("unknown_start");
  if (notice.type === "expired") {
    if (notice.customerId !== row.customer_id || (row.provider_session_id !== null && notice.sessionId !== row.provider_session_id))
      return ignored("not_its_own");
    await closeStart(db, row);
    return "closed";
  }
  // A closed start is linked too: the provider says that it was completed, so it will be charged for.
  if (!notice.subscriptionId || !(await linkStart(db, row, { ...notice, subscriptionId: notice.subscriptionId }, options))) return ignored("not_its_own");
  return "linked";
}

/**
 * The `workspace-deletion-guard` (story 14.12): a workspace whose subscription the provider still charges for, or may be about
 * to, is not deleted, because the charges would go on without a word. It can be deleted once the provider has ended it.
 */
export const subscriptionDeletionGuard: WorkspaceDeletionGuard = {
  async refusal(db, workspaceId) {
    const live = await db.prepare("SELECT 1 AS n FROM sub_provider_links WHERE workspace_id = ? AND canceled_at IS NULL LIMIT 1").bind(workspaceId).first();
    if (live)
      return {
        code: "SUBSCRIPTION_ACTIVE",
        message:
          "This workspace has a recurring subscription at the payment provider, which would go on charging. It has to be canceled at the provider first; the workspace was not deleted.",
      };
    const open = await db
      .prepare(
        "SELECT 1 AS n FROM sub_subscription_starts WHERE workspace_id = ? AND status = 'open' AND expires_at > CASE WHEN provider_session_id IS NULL THEN ? ELSE ? END LIMIT 1",
      )
      .bind(workspaceId, new Date().toISOString(), new Date(Date.now() - NOTICE_MARGIN_MS).toISOString())
      .first();
    return open
      ? {
          code: "SUBSCRIPTION_STARTING",
          message:
            "A recurring subscription was started for this workspace, and it is not known yet whether it was paid. Finish it, or start it again once its page has expired, or try again in three days; the workspace was not deleted.",
        }
      : null;
  },
};
