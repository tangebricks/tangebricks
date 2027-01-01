import type { D1Like } from "@tangebricks/sdk";
import { findWorkspaceState } from "@tangebricks/sdk";
import { creditPeriodIndex, parsePlanCredits } from "./credits.ts";
import type { PlanCreditsConfig } from "./credits.ts";
import { accessEndsAt } from "./plan-state.ts";
import type { PlanService } from "./plans.ts";

interface Standing {
  plan_id: string;
  status: string;
  created_at: string;
  current_period_end: string;
  cancel_at_period_end: number;
  provider_subscription_id: string | null;
  grace_ends_at: string | null;
  credits_granted_period: number | null;
  price_cents: number | null;
  billing_interval: string | null;
}

/**
 * What the wallet asks before it refuses a charge (credit-wallet's `useCreditSource`): a workspace whose plan nobody has read yet,
 * or whose new month has begun, has credits it does not know about. This reads the plan as `GET /subscriptions/current` does, which
 * is the only place that creates the default subscription and grants its credits, once per period.
 *
 * One query when nothing is due, which is nearly always. Never for a workspace that is suspended or gone.
 */
export function planCreditSource(
  service: (db: D1Like) => PlanService,
  config: PlanCreditsConfig,
  defaultTier: string,
  ready: (db: D1Like) => Promise<void>,
): (db: D1Like, workspaceId: string) => Promise<void> {
  const credits = parsePlanCredits(config.planCredits);
  const due = (row: Standing | null, nowMs: number): boolean => {
    // No plan yet: only the default tier's credits can be due.
    if (!row) return (credits.get(defaultTier) ?? 0) > 0;
    const priced = (row.price_cents ?? 0) > 0;
    // A paid period that is over, with its grace period: the read moves the workspace to the plan that follows it.
    if ((priced || row.provider_subscription_id !== null) && !(accessEndsAt(row) > nowMs)) return true;
    if (priced || (row.status !== "active" && row.status !== "trialing") || (credits.get(row.plan_id) ?? 0) <= 0) return false;
    return row.credits_granted_period !== creditPeriodIndex(row.created_at, nowMs, config.creditPeriod ?? "month", row.billing_interval ?? undefined);
  };
  return async (db, workspaceId) => {
    const row = await db
      .prepare(
        "SELECT s.plan_id, s.status, s.created_at, s.current_period_end, s.cancel_at_period_end, s.provider_subscription_id, s.grace_ends_at, " +
          "s.credits_granted_period, p.price_cents, p.billing_interval " +
          "FROM sub_subscriptions s LEFT JOIN sub_plans p ON p.id = s.plan_id WHERE s.workspace_id = ?",
      )
      .bind(workspaceId)
      .first<Standing>();
    if (!due(row, Date.now())) return;
    const state = await findWorkspaceState(db, workspaceId);
    if (!state || state.suspended) return;
    await ready(db);
    await service(db).getSubscription(workspaceId);
  };
}
