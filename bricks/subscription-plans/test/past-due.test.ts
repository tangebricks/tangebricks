// Story 14.11: a provider's subscription events and the plan state they lead to. No provider is called.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like, SubscriptionEvent } from "@tangebricks/sdk";
import m0001 from "../migrations/0001_subscription_plans.sql?raw";
import m0002 from "../migrations/0002_plan_credits.sql?raw";
import m0003 from "../migrations/0003_plan_orders.sql?raw";
import m0004 from "../migrations/0004_past_due.sql?raw";
import m0005 from "../migrations/0005_provider_subscription_starts.sql?raw";
import m0006 from "../migrations/0006_provider_subscription_ends.sql?raw";
import m0007 from "../migrations/0007_plan_order_offer.sql?raw";
import { PlanService, applySubscriptionEvent, linkProviderSubscription, planLookup } from "../src/index.ts";

const db = env.DB as unknown as D1Like;
const DAY = 86_400_000;
const BASE = Date.now(); // one clock, so the same period always has the same end
const at = (days: number) => new Date(BASE + days * DAY).toISOString();
const service = new PlanService(db);
const OPTIONS = { graceDays: 7, credits: {} };
/** Moves the end of access of a link that is past due into the past. */
const graceOver = () => db.prepare("UPDATE sub_provider_links SET access_ends_at = ?").bind(at(-0.001)).run();
let n = 0;

const send = (event: Partial<SubscriptionEvent>, graceDays = 7) =>
  applySubscriptionEvent(
    db,
    { eventId: `evt_${++n}`, type: "paid", occurredAt: at(0), subscriptionId: "sub_a", customerId: "cus_a", amountMinor: 4900, currency: "INR", ...event },
    { graceDays, credits: {} },
  );
const paid = (from: number, to: number, more: Partial<SubscriptionEvent> = {}) => send({ type: "paid", period: { start: at(from), end: at(to) }, ...more });
const failed = (from: number, to: number, more: Partial<SubscriptionEvent> = {}, grace = 7) =>
  send({ type: "payment_failed", period: { start: at(from), end: at(to) }, ...more }, grace);
const state = async (ws = "ws_a") => {
  const sub = await service.getSubscription(ws);
  return { plan: sub.plan_id, status: sub.status, feature: await service.hasFeature(ws, "deep_ai"), lookup: await planLookup.currentPlanId(db, ws) };
};
const PRO = { plan: "pro", status: "active", feature: true, lookup: "pro" };
const LATE = { ...PRO, status: "past_due" };
const FREE = { plan: "free", status: "active", feature: false, lookup: "free" };

beforeEach(async () => {
  for (const t of [
    "sub_dunning_emails",
    "sub_pending_provider_events",
    "sub_provider_events",
    "sub_provider_links",
    "sub_plan_orders",
    "sub_subscriptions",
    "sub_plans",
  ])
    await db.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  for (const sql of [m0001, m0002, m0003, m0004, m0005, m0006, m0007]) await applyMigration(db, sql);
  await service.createPlan("free", "Free", 0, "month");
  await service.createPlan("pro", "Pro", 4900, "month", { deep_ai: true });
  const terms = { subscriptionId: "sub_a", customerId: "cus_a", planId: "pro", amountMinor: 4900, currency: "INR" };
  expect(await linkProviderSubscription(db, "ws_a", terms, OPTIONS)).toBe(true);
});

describe("past-due plans", () => {
  it("fails, retries and recovers; the grace period never moves", async () => {
    await paid(-31, -1);
    expect(await state()).toEqual(PRO);
    await failed(-1, 29);
    expect(await state()).toEqual(LATE);
    const before = (await service.getSubscription("ws_a")).grace_ends_at;
    await failed(-1, 29, { occurredAt: at(3) });
    expect((await service.getSubscription("ws_a")).grace_ends_at).toBe(before);
    await paid(-1, 29);
    expect(await state()).toEqual(PRO);
  });

  it("lapses to the default tier when the grace period ends, and a failure cannot reopen it", async () => {
    await paid(-31, -1);
    await failed(-1, 29);
    await graceOver();
    await db.prepare("UPDATE sub_subscriptions SET grace_ends_at = ?").bind(at(-0.001)).run();
    expect(await state()).toEqual(FREE);
    await failed(-1, 29);
    expect(await state()).toEqual(FREE);
    await paid(-1, 29);
    expect(await state()).toEqual(PRO);
  });

  it("has no grace period unless one is set", async () => {
    await send({ type: "paid", period: { start: at(-30), end: at(0.5) } }, 0);
    await failed(0.5, 30, {}, 0);
    expect((await service.getSubscription("ws_a")).status).toBe("past_due");
    expect((await new PlanService(db, "free", {}, () => Date.parse(at(0.5))).getSubscription("ws_a")).plan_id).toBe("free");
  });

  it("ignores a failure that arrives after its period was paid, a replayed old payment, and a duplicate", async () => {
    await paid(-31, -1, { eventId: "evt_old" });
    await paid(-1, 29);
    expect((await failed(-1, 29)).status).toBe("recorded");
    expect((await paid(-31, -1, { eventId: "evt_old" })).status).toBe("already_processed");
    expect((await paid(-31, -1)).status).toBe("recorded");
    expect(await state()).toEqual(PRO);
  });

  it("applies one event once under concurrent deliveries, and settles concurrent different ones", async () => {
    await paid(-31, -1);
    const same = await Promise.all([1, 2, 3, 4].map(() => failed(-1, 29, { eventId: "evt_same" })));
    expect(same.filter((r) => r.status === "applied")).toHaveLength(1);
    await Promise.all([failed(-1, 29), paid(-1, 29), failed(-1, 29)]);
    expect(await state()).toEqual(PRO);
  });

  it("ends at once when the provider or a member cancels while past due", async () => {
    await paid(-31, -1);
    await failed(-1, 29);
    await send({ type: "canceled" });
    expect(await state()).toEqual(FREE);
  });

  it("gives no grace period to a plan a member set to cancel, or canceled at once", async () => {
    await paid(-29, 1);
    await service.cancelSubscription("ws_a", true);
    expect((await failed(1, 31)).status).toBe("recorded");
    expect((await state()).feature).toBe(false);
    await paid(1, 31);
    expect(await state()).toEqual(PRO);
    await service.cancelSubscription("ws_a");
    await failed(31, 61);
    expect(await state()).toEqual(PRO);
    expect((await new PlanService(db, "free", {}, () => Date.parse(at(31))).getSubscription("ws_a")).plan_id).toBe("free");
  });

  it("refuses another workspace's customer, another amount or currency, and an endless period", async () => {
    await linkProviderSubscription(db, "ws_b", { subscriptionId: "sub_b", customerId: "cus_b", planId: "pro", amountMinor: 4900, currency: "INR" }, OPTIONS);
    expect(await paid(-1, 29, { customerId: "cus_b" })).toEqual({ status: "verification_mismatch", field: "customer" });
    expect(await paid(-1, 29, { amountMinor: 0 })).toEqual({ status: "verification_mismatch", field: "amount" });
    expect(await paid(-1, 29, { currency: "USD" })).toEqual({ status: "verification_mismatch", field: "currency" });
    expect(await paid(-1, 4000)).toEqual({ status: "verification_mismatch", field: "period" });
    expect(await paid(-1, 29, { subscriptionId: "sub_x" })).toEqual({ status: "kept" });
    const steal = { subscriptionId: "sub_c", customerId: "cus_a", planId: "pro", amountMinor: 4900, currency: "INR" };
    expect(await linkProviderSubscription(db, "ws_b", steal, OPTIONS)).toBe(false);
    expect(await linkProviderSubscription(db, "ws_b", { ...steal, subscriptionId: "sub_a" }, OPTIONS)).toBe(false);
    expect([await state(), await state("ws_b")]).toEqual([FREE, FREE]);
  });
});
