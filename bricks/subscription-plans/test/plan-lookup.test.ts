// Story 14.6: the plan another brick reads through `plan-entitlements.planLookup`. It is read only.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";
import m0001 from "../migrations/0001_subscription_plans.sql?raw";
import m0002 from "../migrations/0002_plan_credits.sql?raw";
import m0003 from "../migrations/0003_plan_orders.sql?raw";
import m0004 from "../migrations/0004_past_due.sql?raw";
import m0005 from "../migrations/0005_provider_subscription_starts.sql?raw";
import m0006 from "../migrations/0006_provider_subscription_ends.sql?raw";
import m0007 from "../migrations/0007_plan_order_offer.sql?raw";
import { PlanService, planLookup } from "../src/index.ts";

const db = env.DB as D1Like;
const service = new PlanService(db);

const subscribe = (workspaceId: string, planId: string, status: string, periodEnd: string) =>
  db
    .prepare("INSERT INTO sub_subscriptions (workspace_id, plan_id, status, current_period_end) VALUES (?, ?, ?, ?)")
    .bind(workspaceId, planId, status, periodEnd)
    .run();

beforeEach(async () => {
  for (const table of ["sub_plan_orders", "sub_provider_links", "sub_subscriptions", "sub_plans"]) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
  for (const migration of [m0001, m0002, m0003, m0004, m0005, m0006, m0007]) await applyMigration(db, migration);
  await service.createPlan("free", "Free", 0, "month");
  await service.createPlan("pro", "Pro", 1000, "month");
});

describe("planLookup.currentPlanId", () => {
  it("answers the plan in force, for the asked workspace only", async () => {
    await subscribe("ws_a", "pro", "active", "2999-01-01T00:00:00.000Z");
    await subscribe("ws_b", "free", "trialing", "2020-01-01T00:00:00.000Z"); // a free plan does not lapse
    expect(await planLookup.currentPlanId(db, "ws_a")).toBe("pro");
    expect(await planLookup.currentPlanId(db, "ws_b")).toBe("free");
  });

  it("answers null without a plan in force, and provisions or changes nothing", async () => {
    await subscribe("ws_lapsed", "pro", "active", "2020-01-01T00:00:00.000Z");
    await subscribe("ws_canceled", "pro", "canceled", "2999-01-01T00:00:00.000Z");
    await subscribe("ws_past_due", "pro", "past_due", "2999-01-01T00:00:00.000Z");
    for (const ws of ["ws_none", "ws_lapsed", "ws_canceled", "ws_past_due"]) expect(await planLookup.currentPlanId(db, ws), ws).toBeNull();
    expect((await db.prepare("SELECT workspace_id, plan_id FROM sub_subscriptions ORDER BY workspace_id").all()).results).toEqual([
      { workspace_id: "ws_canceled", plan_id: "pro" },
      { workspace_id: "ws_lapsed", plan_id: "pro" },
      { workspace_id: "ws_past_due", plan_id: "pro" },
    ]);
  });
});
