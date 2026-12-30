import type { D1Like, SubscriptionGateway } from "@tangebricks/sdk";
import { auditPlanEvent } from "./credits.ts";
import { OWNER_END, applySubscriptionEvent } from "./past-due.ts";
import type { ApplyOptions } from "./past-due.ts";

/**
 * Story 14.12 (beta, test mode): the way out when the event that ended a subscription never arrived. Before something is refused
 * because a subscription has not ended, the provider is asked; what it says is recorded as the event would have been. When the
 * provider cannot be asked, the app's owner can say it (`endProviderSubscription`).
 */
/** Subscriptions asked about at once. A workspace with more keeps the others as not ended. */
const ASKED_AT_ONCE = 5;

interface LiveLink {
  provider_subscription_id: string;
  customer_id: string;
  plan_id: string;
  revision: number;
}

/**
 * Records the end like the provider's own event. The id is the subscription's own, so it is recorded once. The owner may have to say
 * it again, after a payment showed that the first time was a mistake, so there the id has the link's revision too.
 */
export async function recordEnd(db: D1Like, link: LiveLink, by: "asked" | "owner", endedAt: string, options: ApplyOptions): Promise<boolean> {
  const event = {
    eventId: by === "owner" ? `${OWNER_END}${link.provider_subscription_id}:${link.revision}` : `asked:${link.provider_subscription_id}`,
    type: "canceled" as const,
    occurredAt: endedAt,
    subscriptionId: link.provider_subscription_id,
    customerId: link.customer_id,
  };
  const { status } = await applySubscriptionEvent(db, event, options);
  return status === "applied" || status === "recorded" || status === "already_processed";
}

/**
 * Asks the provider about the workspace's subscriptions that have not ended, and records those that have. Never throws for the
 * provider: one that cannot be asked, or that the provider does not know (the key may be another account's), stays as it is.
 */
export async function askProvider(
  db: D1Like,
  gateway: SubscriptionGateway,
  workspaceId: string,
  options: ApplyOptions,
): Promise<{ ended: string[]; live: string[] }> {
  const links = (
    await db
      .prepare(
        "SELECT provider_subscription_id, customer_id, plan_id, revision FROM sub_provider_links WHERE workspace_id = ? AND canceled_at IS NULL ORDER BY created_at, provider_subscription_id",
      )
      .bind(workspaceId)
      .all<LiveLink>()
  ).results;
  const ended: string[] = [];
  const live: string[] = [];
  for (const [index, link] of links.entries()) {
    const id = link.provider_subscription_id;
    const state = index < ASKED_AT_ONCE ? await gateway.fetchSubscription(id).catch(() => null) : null;
    if (state === null) console.warn(JSON.stringify({ brick: "subscription-plans", event: "subscription_not_checked", workspaceId }));
    const over = state !== null && state.ended && state.subscriptionId === id && state.customerId === link.customer_id;
    const recorded = over && (await recordEnd(db, link, "asked", state.endedAt ?? new Date().toISOString(), options));
    (recorded ? ended : live).push(id);
  }
  return { ended, live };
}

/**
 * For host code, for the app's owner: marks a subscription as ended at the provider when neither its event nor an answer of
 * the provider can be had, for example after the provider account was given up. Check at the provider first: if it is not true, the
 * customer is charged for it beside whatever is bought next. A payment made after this shows that it was a mistake: the subscription
 * then counts as going on again, which is logged and audited. What was paid for stays until its period ends. `options` are the settings
 * the routes have. Audited. False when the workspace has no such subscription, or it has ended already.
 */
export async function endProviderSubscription(db: D1Like, workspaceId: string, subscriptionId: string, options: ApplyOptions): Promise<boolean> {
  const link = await db
    .prepare(
      "SELECT provider_subscription_id, customer_id, plan_id, revision FROM sub_provider_links WHERE provider_subscription_id = ? AND workspace_id = ? AND canceled_at IS NULL",
    )
    .bind(subscriptionId, workspaceId)
    .first<LiveLink>();
  if (!link) return false;
  if (!(await recordEnd(db, link, "owner", new Date(options.nowMs ?? Date.now()).toISOString(), options)))
    throw new Error("the subscription kept changing; try again");
  await auditPlanEvent(
    db,
    options.credits,
    workspaceId,
    "subscription.provider_marked_ended",
    link.plan_id,
    { planId: link.plan_id, subscriptionId },
    `provider-marked-ended:${subscriptionId}:${link.revision}`,
  );
  return true;
}
