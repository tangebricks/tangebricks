import type { D1Like } from "@tangebricks/sdk";
import { scoped } from "@tangebricks/sdk";
import { planInForce, planRowFrom, readBillingFacts } from "./plan-state.ts";
import type { ManagedSubscriptionRow } from "./plan-state.ts";

/**
 * Story 14.6: the read other bricks are handed through the assembler's `$capability` route option
 * (`plan-entitlements.planLookup`), so they can apply per-plan limits without importing this brick.
 */
export interface PlanLookup {
  /**
   * The plan in force for the workspace, or null when there is none: no subscription row yet, one that is not active,
   * trialing or past due inside its grace period, or a priced plan whose paid period has ended (its next entitlement read moves it to the default tier).
   * Read only: it provisions, lapses and grants nothing.
   */
  currentPlanId(db: D1Like, workspaceId: string): Promise<string | null>;
}

export const planLookup: PlanLookup = Object.freeze({
  async currentPlanId(db: D1Like, workspaceId: string): Promise<string | null> {
    const sub = await scoped(db, workspaceId).first<ManagedSubscriptionRow>("sub_subscriptions");
    if (!sub) return null;
    const plan = await db.prepare("SELECT price_cents FROM sub_plans WHERE id = ?").bind(sub.plan_id).first<{ price_cents: number }>();
    if (plan && planInForce(sub, plan.price_cents)) return sub.plan_id;
    // Another plan that is paid for may be about to take over, at the workspace's next entitlement read.
    const facts = await readBillingFacts(db, workspaceId);
    if (facts.links.length === 0) return null;
    const next = planRowFrom(facts, Date.now());
    return next && planInForce(next, facts.basePrice) ? next.plan_id : null;
  },
});
