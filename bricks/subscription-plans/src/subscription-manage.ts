import { providerUnknown } from "@tangebricks/sdk";
import type { D1Like, SubscriptionGateway, SubscriptionState } from "@tangebricks/sdk";
import { auditPlanEvent } from "./credits.ts";
import type { ApplyOptions } from "./past-due.ts";
import { factsUnchanged, planInForce, planRowFrom, readBillingFacts, sameRow, storeRow, withPlannedEnd } from "./plan-state.ts";
import type { PlanService } from "./plans.ts";
import { recordEnd } from "./subscription-check.ts";

/**
 * Story 14.12 (beta, test mode): ending and resuming a subscription at the provider (docs/billing-past-due.md).
 *
 * The provider is told first and asked afterwards, and only its answer to the question is stored and passed on. So a lost
 * answer, an event that is late or missing, and a change made on the provider's own pages all lead to what is so there now.
 */
const ATTEMPTS = 5;
/** Subscriptions ended in one request. Any more are left, and the answer then says that it is not certain. */
const AT_ONCE = 5;

/** "unknown": the provider has no such subscription, so asking again will not help. */
export type ManageResult = "done" | "unconfirmed" | "unknown";

/**
 * Asks the provider about one subscription of the workspace, and stores what it says with the plan that follows from it.
 * Throws, with nothing stored, when it cannot be asked. The answer is stored only if nothing about the workspace's
 * subscriptions was stored since before the question; else it is asked again. So of two questions at once, the older answer never stays.
 */
async function syncSubscription(
  db: D1Like,
  gateway: SubscriptionGateway,
  workspaceId: string,
  subscriptionId: string,
  options: ApplyOptions,
  resumed = false,
): Promise<SubscriptionState> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const facts = await readBillingFacts(db, workspaceId);
    const link = facts.links.find((l) => l.provider_subscription_id === subscriptionId);
    if (!link) throw new Error("the workspace has no such subscription");
    const state = await gateway.fetchSubscription(subscriptionId);
    if (state.subscriptionId !== subscriptionId || state.customerId !== link.customer_id) throw new Error("the provider answered another subscription");
    if (link.canceled_at !== null) return state;
    const nowMs = options.nowMs ?? Date.now();
    if (state.ended) {
      if (!(await recordEnd(db, link, "asked", state.endedAt ?? new Date(nowMs).toISOString(), options))) throw new Error("the subscription kept changing");
      return state;
    }
    const next = withPlannedEnd(link, state.endsAt, options.graceDays, resumed && state.renews);
    const row = planRowFrom({ ...facts, links: facts.links.map((l) => (l === link ? next : l)) }, nowMs);
    const stores = row !== null && !sameRow(row, facts.row);
    const moved = row?.provider_subscription_id !== facts.row?.provider_subscription_id;
    // The second statement holds only if the first one stored the row and no link changed since they were read.
    const unchanged = factsUnchanged(workspaceId, stores ? { ...facts, row } : facts);
    const results = await db.batch([
      ...(stores
        ? [storeRow(db, workspaceId, row, nowMs, factsUnchanged(workspaceId, facts), moved && Boolean(options.credits.charger && options.credits.planCredits))]
        : []),
      db
        .prepare(
          "UPDATE sub_provider_links SET ends_at = ?, access_ends_at = ?, stopped_period = ?, stopped_at = ?, stopped_now = ?, resumed_after = ?, revision = revision + 1 " +
            `WHERE provider_subscription_id = ? AND workspace_id = ? AND ${unchanged.sql}`,
        )
        .bind(
          next.ends_at,
          next.access_ends_at,
          next.stopped_period,
          next.stopped_at,
          next.stopped_now,
          next.resumed_after,
          subscriptionId,
          workspaceId,
          ...unchanged.binds,
        ),
    ]);
    if ((results.at(-1)?.meta.changes ?? 0) === 0) continue;
    if (next.ends_at !== link.ends_at)
      await auditPlanEvent(
        db,
        options.credits,
        workspaceId,
        next.ends_at === null ? "subscription.provider_resumed" : "subscription.provider_end_planned",
        link.plan_id,
        { planId: link.plan_id, endsAt: next.ends_at },
        `provider-end:${subscriptionId}:${link.revision}`,
      );
    return state;
  }
  throw new Error("the subscription kept changing");
}

const failed = (event: string, workspaceId: string, error: unknown): ManageResult => {
  console.error(JSON.stringify({ brick: "subscription-plans", event, workspaceId }));
  return providerUnknown(error) === "asked" ? "unknown" : "unconfirmed";
};

/**
 * Ends subscriptions of the workspace at the provider: at once, or at the end of the period that is paid for. Where no paid
 * period runs there is nothing to wait for, and the provider would go on trying to take the open invoice: that one is ended at
 * once either way. "done" only when the provider said so of each of them. Repeating it is safe.
 */
export async function cancelAtProvider(
  db: D1Like,
  gateway: SubscriptionGateway,
  service: Pick<PlanService, "cancel">,
  workspaceId: string,
  request: { subscriptions: readonly string[]; immediately: boolean },
  options: ApplyOptions,
): Promise<ManageResult> {
  const { subscriptions, immediately } = request;
  const { links } = await readBillingFacts(db, workspaceId);
  let result: ManageResult = subscriptions.length > AT_ONCE ? "unconfirmed" : "done";
  for (const subscriptionId of subscriptions.slice(0, AT_ONCE)) {
    const paidThrough = links.find((l) => l.provider_subscription_id === subscriptionId)?.paid_through ?? null;
    const atOnce = immediately || paidThrough === null || !(Date.parse(paidThrough) > (options.nowMs ?? Date.now()));
    try {
      // What this call answers is not used: it may be lost, and it may have been carried out all the same.
      await (atOnce ? gateway.endNow(subscriptionId) : gateway.endAtPeriodEnd({ subscriptionId, attemptId: crypto.randomUUID() })).catch(() => undefined);
      const state = await syncSubscription(db, gateway, workspaceId, subscriptionId, options);
      // It has ended there. What a member canceled is recorded too: a payment made before that is covered by it.
      if (state.ended) await service.cancel(workspaceId, immediately, subscriptionId);
      else if (atOnce || state.renews) result = result === "unknown" ? result : failed("subscription_cancel_not_confirmed", workspaceId, null);
    } catch (error) {
      const why = failed("subscription_cancel_not_confirmed", workspaceId, error);
      if (result !== "unknown") result = why;
    }
  }
  return result;
}

/**
 * Takes back the planned end of a subscription: the one that is named, else the one that pays for the plan in force, else the
 * workspace's only one. "ended": too late, a new one has to be started. "nothing": the workspace has none that goes on.
 */
export async function resumeAtProvider(
  db: D1Like,
  gateway: SubscriptionGateway,
  workspaceId: string,
  named: string | undefined,
  options: ApplyOptions,
): Promise<ManageResult | "ended" | "nothing"> {
  const { links, row, basePrice } = await readBillingFacts(db, workspaceId);
  const live = links.filter((link) => link.canceled_at === null);
  const wanted = named ?? row?.provider_subscription_id;
  // The only one, but never beside a plan that is in force: that one would be meant.
  const free = named === undefined && !row?.provider_subscription_id && !(row && basePrice > 0 && planInForce(row, basePrice, options.nowMs));
  const link = wanted ? links.find((l) => l.provider_subscription_id === wanted) : free && live.length === 1 ? live[0] : undefined;
  if (!link) return "nothing";
  if (link.canceled_at !== null) return "ended";
  const subscriptionId = link.provider_subscription_id;
  try {
    await gateway.resume({ subscriptionId, attemptId: crypto.randomUUID() }).catch(() => undefined);
    const state = await syncSubscription(db, gateway, workspaceId, subscriptionId, options, true);
    if (state.ended) return "ended";
    // An end in a later period is not what a member canceled; the app's owner set it at the provider, and it stays.
    return state.renews ? "done" : failed("subscription_resume_not_confirmed", workspaceId, null);
  } catch (error) {
    return failed("subscription_resume_not_confirmed", workspaceId, error);
  }
}

/**
 * A signed event says that something about a subscription changed. It may be an old one, so the provider is asked what is so now.
 * "ignored" for one this app does not manage. Throws when the provider could not be asked, so that the event is sent again.
 */
export async function receiveSubscriptionChange(
  db: D1Like,
  gateway: SubscriptionGateway | undefined,
  link: { workspace_id: string; provider_subscription_id: string } | null,
  recurring: boolean,
  options: ApplyOptions,
): Promise<"applied" | "ignored"> {
  if (!gateway || !link) return "ignored";
  const { links } = await readBillingFacts(db, link.workspace_id);
  const known = links.find((l) => l.provider_subscription_id === link.provider_subscription_id);
  if (!known || known.canceled_at !== null || !(recurring || known.started_here === 1)) return "ignored";
  try {
    await syncSubscription(db, gateway, link.workspace_id, link.provider_subscription_id, options);
    return "applied";
  } catch (error) {
    if (failed("subscription_not_checked", link.workspace_id, error) === "unknown") return "ignored"; // sending it again would not help
    throw error;
  }
}

/**
 * The provider's customer whose portal the workspace may open: the one of its subscription, the one that goes on first, else the
 * one that was made for it. Only from the workspace's own rows, and never one that was made for another workspace.
 */
export async function portalCustomer(db: D1Like, workspaceId: string): Promise<string | null> {
  const linked = await db
    .prepare(
      // tenant-lint: allow a customer that was made for another workspace is refused, so the check has to look across workspaces
      "SELECT l.customer_id FROM sub_provider_links l WHERE l.workspace_id = ? AND NOT EXISTS (SELECT 1 FROM sub_provider_customers c WHERE c.customer_id = l.customer_id AND c.workspace_id <> ?) " +
        "ORDER BY l.canceled_at IS NOT NULL, l.created_at DESC LIMIT 1",
    )
    .bind(workspaceId, workspaceId)
    .first<{ customer_id: string }>();
  if (linked) return linked.customer_id;
  const made = await db.prepare("SELECT customer_id FROM sub_provider_customers WHERE workspace_id = ?").bind(workspaceId).first<{ customer_id: string }>();
  return made?.customer_id ?? null;
}
