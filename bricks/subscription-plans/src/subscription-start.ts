import { isProviderRefusal, providerUnknown, systemScope } from "@tangebricks/sdk";
import type { D1Like, SubscriptionGateway, SubscriptionStartNotice, SubscriptionStartState, WorkspaceDeletionGuard } from "@tangebricks/sdk";
import { auditPlanEvent } from "./credits.ts";
import { applyPendingEvents, linkProviderSubscription } from "./past-due.ts";
import type { ApplyOptions } from "./past-due.ts";
import { CHECKOUT_PENDING_MS, sqliteTime } from "./payments.ts";
import { factsUnchanged, planInForce, planRowFrom, readBillingFacts } from "./plan-state.ts";
import type { BillingFacts } from "./plan-state.ts";
import { askProvider } from "./subscription-check.ts";

/**
 * Story 14.12 (beta, test mode): starts a recurring subscription at the payment provider (docs/billing-past-due.md).
 *
 * The start is stored before the provider is called, with everything the call needs, so a repeat is the same call and starts
 * nothing twice. A workspace has one open start at a time. Starting changes no plan: the subscription is linked when the
 * provider says that the page was completed, and only its signed payment events put a plan in force.
 */
/** How long the provider's page takes a payment. Stripe asks for at least 30 minutes from its own clock, also for a repeat of the call. */
const START_OPEN_MS = 60 * 60 * 1000;
/**
 * How long a page that ended may go unconfirmed, while the provider cannot be asked, before a plan is sold once all the same.
 * In test mode Stripe tries to deliver a notice three times over a few hours (three days is live mode), so after a day none
 * will come by itself. Nothing else is let go by time alone: a cancel, a new start and a deletion wait for an answer.
 */
const UNSURE_MS = 86_400_000;

type ClosedReason = "expired" | "refused" | "never_made" | "not_known" | "not_asked";

export interface StartRow {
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

/** True when it was open, and this call closed it. A refused call closes nothing when a repeat of it got a page meanwhile. */
const closeStart = async (db: D1Like, row: StartRow, reason: ClosedReason): Promise<boolean> =>
  (
    await db
      .prepare(
        "UPDATE sub_subscription_starts SET status = 'closed', closed_reason = ? WHERE start_id = ? AND workspace_id = ? AND status = 'open' AND (? <> 'refused' OR provider_session_id IS NULL)",
      )
      .bind(reason, row.start_id, row.workspace_id, reason)
      .run()
  ).meta.changes > 0;

/** Whether the provider's page can be paid now. */
const isRunning = (row: StartRow) => Date.parse(row.expires_at) > Date.now();

/**
 * "clear": nothing is being started. "running": a page can still be paid. "unsure": a page ended more than UNSURE_MS ago, and
 * whether it was paid is still not known, because the provider does not answer.
 */
export type StartSettled = "clear" | "running" | "unsure";

/**
 * Before anything is sold, canceled or given up: looks at the workspace's open start, and settles one whose time is over with
 * the provider, so a completed one is linked and does not get lost. One query when there is none. Throws what the
 * gateway throws, until the page ended UNSURE_MS ago.
 */
export async function settleStart(
  db: D1Like,
  gatewayOf: () => SubscriptionGateway | undefined,
  workspaceId: string,
  options: ApplyOptions,
): Promise<StartSettled> {
  const open = await openStart(db, workspaceId);
  if (!open) return "clear";
  if (isRunning(open)) return "running";
  const gateway = gatewayOf();
  try {
    return (await settleEnded(db, gateway, open, options)) === "running" ? "running" : "clear";
  } catch (error) {
    // Known to be completed, so it will be charged for: that is never let go.
    if (error instanceof UnlinkableStart || Date.parse(open.expires_at) + UNSURE_MS > Date.now()) throw error;
    return "unsure";
  }
}

class UnlinkableStart extends Error {}

/**
 * Settles one start whose page has ended, as the provider says. Throws, and changes nothing, when it cannot be asked.
 *
 * A page the provider does not have ("not_known") is closed too. What is known: the key works, and its account has no such
 * page. What is assumed: that the page is of an account this app has left, so nobody waits for what was paid there. A
 * wrong key looks the same, so it is logged, audited and shown to the app's owner, and a notice that comes after all still links it.
 * Without a test-mode gateway nobody can be asked; no real money was taken, so it is closed and shown in the same way.
 */
export async function settleEnded(
  db: D1Like,
  gateway: SubscriptionGateway | undefined,
  row: StartRow,
  options: ApplyOptions,
): Promise<"closed" | "linked" | "running"> {
  const close = async (reason: ClosedReason) => {
    const closed = await closeStart(db, row, reason);
    if (closed && (reason === "not_known" || reason === "not_asked")) {
      console.error(JSON.stringify({ brick: "subscription-plans", event: "subscription_start_unconfirmed", workspaceId: row.workspace_id, reason }));
      const what = { planId: row.plan_id, startId: row.start_id, reason };
      await auditPlanEvent(db, options.credits, row.workspace_id, "subscription.start_unconfirmed", row.plan_id, what, `start-unconfirmed:${row.start_id}`);
    }
    return "closed" as const;
  };
  // A page's address is only given out after its id was stored, so nobody can have paid on this one.
  if (row.provider_session_id === null) return close("never_made");
  if (!gateway) return close("not_asked");
  let state: SubscriptionStartState;
  try {
    state = await gateway.fetchStart(row.provider_session_id);
  } catch (error) {
    if (providerUnknown(error) === "asked") return close("not_known");
    throw error;
  }
  if (state.status === "expired") return close("expired");
  if (state.status === "open") return "running";
  if (!state.subscriptionId || !(await linkStart(db, row, { ...state, subscriptionId: state.subscriptionId }, options)))
    throw new UnlinkableStart("the completed start could not be linked");
  return "linked";
}

/** Why a new start would charge for something the workspace has already, or null. */
async function blocked(db: D1Like, workspaceId: string, facts: BillingFacts, nowMs: number): Promise<StartResult | null> {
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

async function customerOf(db: D1Like, gateway: SubscriptionGateway, workspaceId: string, replaces: string | null): Promise<string> {
  const read = () => db.prepare("SELECT customer_id FROM sub_provider_customers WHERE workspace_id = ?").bind(workspaceId).first<{ customer_id: string }>();
  const known = await read();
  if (known) return known.customer_id;
  const made = await gateway.createCustomer({ workspaceId, ...(replaces ? { replaces } : {}) });
  await db
    .prepare("INSERT INTO sub_provider_customers (workspace_id, customer_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(workspaceId, made.customerId, new Date().toISOString())
    .run();
  const stored = await read(); // another request may have been first
  if (!stored) throw new Error("the provider's customer belongs to another workspace");
  return stored.customer_id;
}

/**
 * Repeats, or makes, the one call this row stands for, and keeps the page's id. Null when the start was closed meanwhile, for
 * example because the same call, made twice at once, was refused the other time: then nobody may get the page, because another start
 * can be made beside it. A start whose page's id is stored is not closed by a refusal any more.
 */
async function callFor(db: D1Like, gateway: SubscriptionGateway, row: StartRow): Promise<SubscriptionStartState | null> {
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
  const kept = await db
    .prepare(
      "UPDATE sub_subscription_starts SET provider_session_id = COALESCE(provider_session_id, ?) WHERE start_id = ? AND workspace_id = ? AND status = 'open'",
    )
    .bind(state.sessionId, row.start_id, row.workspace_id)
    .run();
  return kept.meta.changes > 0 ? state : null;
}

/**
 * Closes the open start before its hour is over, so that another plan can be chosen. The provider closes the page, and is asked
 * afterwards: one that was completed at that moment is linked. "closed" also when none is open, so a repeat is safe.
 * "unconfirmed": the page may still be paid, so the start stays open.
 */
export async function closeOpenStart(
  db: D1Like,
  gateway: SubscriptionGateway,
  workspaceId: string,
  options: ApplyOptions,
): Promise<"closed" | "linked" | "unconfirmed"> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const open = await openStart(db, workspaceId);
    if (!open) return "closed";
    const sessionId = open.provider_session_id;
    if (sessionId === null) {
      // Nobody has the page's address, and callFor gives it to nobody once the start is closed.
      const closed = await db
        .prepare(
          "UPDATE sub_subscription_starts SET status = 'closed', closed_reason = 'never_made' WHERE start_id = ? AND workspace_id = ? AND status = 'open' AND provider_session_id IS NULL",
        )
        .bind(open.start_id, workspaceId)
        .run();
      if (closed.meta.changes > 0) return "closed";
      continue;
    }
    try {
      // What this call answers is not used: it may be lost, and a page that is over cannot be closed again.
      await gateway.expireStart({ sessionId, attemptId: crypto.randomUUID() }).catch(() => undefined);
      const state = await gateway.fetchStart(sessionId);
      if (state.status === "expired") {
        await closeStart(db, open, "expired");
        return "closed";
      }
      if (state.status === "complete" && state.subscriptionId && (await linkStart(db, open, { ...state, subscriptionId: state.subscriptionId }, options)))
        return "linked";
    } catch {
      // Not known, so it stays open.
    }
    console.error(JSON.stringify({ brick: "subscription-plans", event: "subscription_start_not_closed", workspaceId }));
    return "unconfirmed";
  }
  return "unconfirmed";
}

/** Starts a subscription, or goes on with the open start. Throws what the gateway throws. */
export async function startSubscription(db: D1Like, gateway: SubscriptionGateway, request: StartRequest, options: ApplyOptions): Promise<StartResult> {
  const { workspaceId, plan } = request;
  let asked = false;
  let replaces: string | null = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const nowMs = Date.now();
    const open = await openStart(db, workspaceId);
    if (open) {
      const pending: StartResult = {
        status: "refused",
        code: "START_PENDING",
        message: `A subscription to the plan "${open.plan_id}" is being started. Finish it, or ${isRunning(open) ? `close its page first (POST /subscriptions/start/close), or try again after ${open.expires_at}` : "try again in a few minutes"}.`,
      };
      if (!isRunning(open)) {
        const settled = await settleEnded(db, gateway, open, options);
        if (settled === "closed") continue;
        return settled === "linked" ? ALREADY : pending;
      }
      if (open.plan_id !== plan.id) return pending;
      // A repeated call answers what the first one did, so the page itself is asked.
      const sessionId = open.provider_session_id ?? (await callFor(db, gateway, open))?.sessionId;
      if (!sessionId) continue;
      const state = await gateway.fetchStart(sessionId);
      if (state.status === "expired") {
        await closeStart(db, open, "expired");
        continue;
      }
      if (state.status === "complete") {
        if (!state.subscriptionId || !(await linkStart(db, open, { ...state, subscriptionId: state.subscriptionId }, options)))
          return { status: "gateway_error" };
        return ALREADY;
      }
      if (!state.url) return { status: "gateway_error" };
      // Something may have been paid for, or linked, since the page was made. Then it is not handed out again.
      const since = await blocked(db, workspaceId, await readBillingFacts(db, workspaceId), nowMs);
      return since ?? { status: "started", url: state.url, planId: plan.id, expiresAt: open.expires_at };
    }

    const facts = await readBillingFacts(db, workspaceId);
    const refusal = await blocked(db, workspaceId, facts, nowMs);
    if (refusal === ALREADY && !asked) {
      // The event that ended it may have been missed.
      asked = true;
      if ((await askProvider(db, gateway, workspaceId, options)).ended.length > 0) continue;
    }
    if (refusal) return refusal;
    const customerId = await customerOf(db, gateway, workspaceId, replaces);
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
    // Checked again in the write itself: a payment, a checkout, or a start by somebody else, may have got in between. The plan
    // and the links have to be the ones that were read, so no plan can have been paid for since.
    const unchanged = factsUnchanged(workspaceId, facts);
    const stored = await db
      .prepare(
        "INSERT INTO sub_subscription_starts (start_id, workspace_id, user_id, plan_id, plan_name, amount_minor, currency, billing_interval, customer_id, return_url, status, expires_at, check_at, created_at) " +
          "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM sub_plan_orders WHERE workspace_id = ? AND status = 'pending' AND created_at > ?) " +
          `AND ${unchanged.sql} ON CONFLICT DO NOTHING`,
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
        row.expires_at,
        new Date(nowMs).toISOString(),
        workspaceId,
        sqliteTime(nowMs - CHECKOUT_PENDING_MS),
        ...unchanged.binds,
      )
      .run();
    if (stored.meta.changes === 0) continue;
    try {
      const state = await callFor(db, gateway, row);
      if (!state) continue;
      return state.url ? { status: "started", url: state.url, planId: plan.id, expiresAt: row.expires_at } : { status: "gateway_error" };
    } catch (error) {
      // Only this first call can be known to have made nothing. After any other failure a page may exist: the row stays open.
      if (isProviderRefusal(error)) await closeStart(db, row, "refused");
      // The provider does not have the stored customer: it was deleted there, or the key is another account's now. Nothing here
      // that has not ended is charged to it, so the workspace gets a new one, once.
      if (providerUnknown(error) !== "customer" || replaces !== null) throw error;
      replaces = customerId;
      await db.prepare("DELETE FROM sub_provider_customers WHERE workspace_id = ? AND customer_id = ?").bind(workspaceId, customerId).run();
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
  if (!(await linkProviderSubscription(db, row.workspace_id, terms, options))) {
    // Linked before, by a call that stopped here, and its terms were changed since: still this start's.
    const known = await db
      .prepare("SELECT 1 AS n FROM sub_provider_links WHERE provider_subscription_id = ? AND workspace_id = ? AND customer_id = ?")
      .bind(done.subscriptionId, row.workspace_id, row.customer_id)
      .first();
    if (!known) return false;
    await applyPendingEvents(db, done.subscriptionId, options);
  }
  await db
    .prepare("UPDATE sub_subscription_starts SET status = 'linked', closed_reason = NULL, provider_session_id = ? WHERE start_id = ? AND workspace_id = ?")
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
    await closeStart(db, row, "expired");
    return "closed";
  }
  // A closed start is linked too: the provider says that it was completed, so it will be charged for.
  if (!notice.subscriptionId || !(await linkStart(db, row, { ...notice, subscriptionId: notice.subscriptionId }, options))) return ignored("not_its_own");
  return "linked";
}

/**
 * The `workspace-deletion-guard` (story 14.12): a workspace whose subscription the provider still charges for, or may be about
 * to, is not deleted, because the charges would go on without a word. It can be deleted once the provider has ended it, which a
 * cancel at once in the app does for one that was started here. It is not canceled by the deletion itself: a member who may delete
 * the workspace would then give up a paid plan without being asked, and a deletion that failed after that could not give it back. The
 * guard cannot ask the provider itself, so a refusal puts the question to the schedule (subscription-followup.ts). It never
 * gives way by time alone while it is not known whether a page was paid.
 */
export const subscriptionDeletionGuard: WorkspaceDeletionGuard = {
  async refusal(db, workspaceId) {
    const now = new Date().toISOString();
    const live = await db.prepare("SELECT 1 AS n FROM sub_provider_links WHERE workspace_id = ? AND canceled_at IS NULL LIMIT 1").bind(workspaceId).first();
    if (live) {
      await db
        .prepare("UPDATE sub_provider_links SET check_at = COALESCE(check_at, ?) WHERE workspace_id = ? AND canceled_at IS NULL")
        .bind(now, workspaceId)
        .run();
      // One that the app's own code linked may be canceled here in the app only, so there the provider is named.
      const elsewhere = await db
        .prepare(
          "SELECT 1 AS n FROM sub_provider_links l WHERE l.workspace_id = ? AND l.canceled_at IS NULL AND NOT EXISTS (SELECT 1 FROM sub_subscription_starts c WHERE c.workspace_id = ? AND c.customer_id = l.customer_id) LIMIT 1",
        )
        .bind(workspaceId, workspaceId)
        .first();
      return {
        code: "SUBSCRIPTION_ACTIVE",
        message: !elsewhere
          ? "This workspace has a recurring subscription, which would go on charging. Cancel it at once first (POST /subscriptions/cancel with immediately: true), which gives up what is left of the paid period, or wait until a canceled one has ended. The workspace was not deleted."
          : "This workspace has a recurring subscription at the payment provider, which would go on charging. It has to be canceled at the provider first; the workspace was not deleted. If it has been canceled there and this does not change in a few minutes, the app missed it: ask the app's owner.",
      };
    }
    const open = await db
      .prepare(
        "SELECT status, expires_at FROM sub_subscription_starts WHERE workspace_id = ? AND ((status = 'open' AND (provider_session_id IS NOT NULL OR expires_at > ?)) OR (status = 'closed' AND closed_reason IN ('not_known', 'not_asked'))) ORDER BY status DESC LIMIT 1",
      )
      .bind(workspaceId, now)
      .first<{ status: string; expires_at: string }>();
    if (!open) return null;
    // Closed so that everything else could go on, not because it is known that nobody paid. With the workspace the only trace would go.
    if (open.status === "closed")
      return {
        code: "SUBSCRIPTION_STARTING",
        message:
          "A recurring subscription was started for this workspace, and the payment provider could not say whether it was paid. The app's owner has to look at it and settle it first; the workspace was not deleted.",
      };
    // However long the schedule would have waited after a failed try.
    await db
      .prepare("UPDATE sub_subscription_starts SET check_at = MIN(COALESCE(check_at, ?), ?) WHERE workspace_id = ? AND status = 'open' AND expires_at <= ?")
      .bind(now, now, workspaceId, now)
      .run();
    const when =
      open.expires_at > now
        ? `Close its page (POST /subscriptions/start/close), or try again after ${open.expires_at}, when it has expired`
        : "Try again in a few minutes, or cancel the subscription in the app, which asks the payment provider at once";
    return {
      code: "SUBSCRIPTION_STARTING",
      message: `A recurring subscription was started for this workspace, and it is not known yet whether it was paid. ${when}. The workspace was not deleted.`,
    };
  },
};
