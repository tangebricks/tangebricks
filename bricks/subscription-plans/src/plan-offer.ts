import type { D1Like } from "@tangebricks/sdk";

/**
 * Story 14.38: goes before the write that gives a plan another interval, in the same batch. An open order from before orders
 * stored their interval (migration 0007) was offered the one the plan has until now, so it keeps that one. Changes nothing
 * when the interval stays, or when there is no such order.
 */
export const keepOfferedInterval = (db: D1Like, planId: string, nextInterval: string) =>
  db
    .prepare(
      // tenant-lint: allow a plan and its interval are the same for every workspace, and so is what its open orders were offered; nothing is read from them
      "UPDATE sub_plan_orders SET billing_interval = (SELECT billing_interval FROM sub_plans WHERE id = ?) " +
        "WHERE plan_id = ? AND status = 'pending' AND billing_interval IS NULL AND EXISTS (SELECT 1 FROM sub_plans WHERE id = ? AND billing_interval <> ?)",
    )
    .bind(planId, planId, planId, nextInterval);
