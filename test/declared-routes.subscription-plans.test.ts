import { env } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import { declaredRoutes } from "./support/declared-routes.ts";
import manifest from "../bricks/subscription-plans/brick.manifest.json";
import { PlanService, createPlanRoutes, linkProviderSubscription } from "../bricks/subscription-plans/src/index.ts";
import { TERMS, appWith, at, db, deliver, failed, link, paid, reset } from "../bricks/subscription-plans/test/support/billing.ts";
import { Provider } from "../bricks/subscription-plans/test/support/provider.ts";

// Story 15.12: what the manifest says about each route is what the route takes and answers.
const plans = new PlanService(db);
const events = appWith();
const operator = { "x-user": "op" };
const owner = (ws: string) => ({ "x-ws": ws, "x-role": "owner" });

beforeEach(async () => {
  expect.hasAssertions();
  await reset();
  await plans.createPlan("ent", "Ent", 9900, "month");
  // Provider events are also logged.
  for (const level of ["log", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

it("every route takes and answers what the manifest declares", async () => {
  const unseen: Record<string, string> = {};
  for (const route of ["GET /subscriptions/current", "POST /subscriptions/change", "POST /subscriptions/resume", "POST /subscriptions/cancel"]) {
    unseen[`${route} 200 answer.subscription.plan: left out`] = "the database refuses to delete a plan that a workspace is on";
    unseen[`${route} 200 answer.subscription.grace_ends_at: null`] = "a paid period of a linked subscription always has an end of access";
  }
  const declared = declaredRoutes(manifest, { unseen });
  declared.sameAs(createPlanRoutes());
  const provider = new Provider();
  const app = appWith({ gateway: provider.gateway, recurringSubscriptions: true, paymentEnvironment: "sandbox", publicOrigin: "https://app.example" });
  const call = declared.sender(app, { ...env, PX_PLATFORM_OPERATORS: "op" }, "/api");
  /** A subscription for Pro that runs, paid for thirty days. */
  const subscribed = async (ws: string, id: string) => {
    expect(await link(ws, id)).toBe(true);
    expect((await paid(events, 0, 30, { sub: id })).status).toBe(200);
    provider.add(`sub_${id}`, `cus_${id}`);
  };
  /** The same for Basic, which gives way to Pro. */
  const subscribedToBasic = async (ws: string, id: string) => {
    const terms = { ...TERMS, planId: "basic", amountMinor: 900, subscriptionId: `sub_${id}`, customerId: `cus_${id}` };
    expect(await linkProviderSubscription(db, ws, terms, { graceDays: 3, credits: {} })).toBe(true);
    expect((await paid(events, 0, 30, { sub: id, event: { amountMinor: 900 } })).status).toBe(200);
    provider.add(`sub_${id}`, `cus_${id}`);
  };
  /** The provider tried the renewal, and it was not paid. */
  const unpaid = async (id: string) => expect((await failed(events, 30, 60, { sub: id })).status).toBe(200);

  // Plans, and the owner's list while there is nothing to settle.
  await call("POST /plans", operator, { body: { id: "team", name: "Team", priceCents: 1900, billingInterval: "year" } });
  const features = { deep_ai: true, max_projects: 3, support: "mail" };
  await call("POST /plans", operator, { body: { id: "life", name: "Life", priceCents: 50_000, billingInterval: "one_time", features } });
  await call("GET /plans", {});
  await call("GET /plans/unapplied-payments", operator);

  // A workspace on the free plan.
  const free = owner("ws_free");
  await call("GET /subscriptions/current", free);
  await call("POST /subscriptions/change", free, { body: { planId: "free" } });
  await call("POST /subscriptions/cancel", free);

  // The reason of the notes above about a plan that is left out.
  await expect(db.prepare("DELETE FROM sub_plans WHERE id = 'free'").run()).rejects.toThrow("FOREIGN KEY");

  // One subscription: read, canceled at the end of its period, resumed, and its renewal not paid.
  const one = owner("ws_one");
  await subscribed("ws_one", "one");
  await call("GET /subscriptions/current", one);
  await call("POST /subscriptions/change", one, { body: { planId: "pro" } });
  const canceled = await call("POST /subscriptions/cancel", one, { body: { immediately: false } });
  expect(canceled.subscription).toMatchObject({ plan_id: "pro", cancel_at_period_end: true });
  const resumed = await call("POST /subscriptions/resume", one);
  expect(resumed.subscription.cancel_at_period_end).toBe(false);
  await unpaid("one");
  await call("GET /subscriptions/current", one);
  await call("POST /subscriptions/resume", one, { body: { subscriptionId: "sub_one" } });
  await call("POST /subscriptions/portal", one);
  await call("POST /subscriptions/portal", one, { body: {} });
  await call("POST /subscriptions/portal", one, { body: { returnPath: "/billing" } });

  // Two subscriptions, the one in force with an unpaid renewal: the other one is canceled.
  const two = owner("ws_two");
  await subscribed("ws_two", "two");
  await subscribedToBasic("ws_two", "beside");
  await unpaid("two");
  const other = await call("POST /subscriptions/cancel", two, { body: { subscriptionId: "sub_beside" } });
  expect(other.other_subscriptions).toEqual(["sub_two"]);

  // A plan paid once goes before a subscription for a lower one. Changed to one that is lower still, the subscription takes over.
  const mixed = owner("ws_mixed");
  await plans.subscribe("ws_mixed", "ent");
  await subscribed("ws_mixed", "mixed");
  const before = await call("GET /subscriptions/current", mixed);
  expect(before.paid_not_in_force).toMatchObject([{ provider_subscription_id: "sub_mixed" }]);
  await call("GET /plans/unapplied-payments", operator);
  await unpaid("mixed");
  const changed = await call("POST /subscriptions/change", mixed, { body: { planId: "basic" } });
  expect(changed.subscription).toMatchObject({ plan_id: "pro", status: "past_due" });
  const after = await call("GET /subscriptions/current", mixed);
  expect(after.paid_not_in_force).toMatchObject([{ plan_id: "basic", provider_subscription_id: null }]);
  await call("POST /subscriptions/cancel", mixed, { body: { paidOncePlanId: "basic" } });

  // Payments that were not applied: another amount, and one that came without an amount and a currency.
  await link("ws_refused", "refused");
  await paid(events, 0, 30, { sub: "refused", event: { amountMinor: 1 } });
  await paid(events, 0, 30, { sub: "refused", event: { amountMinor: undefined, currency: undefined } });
  await call("GET /subscriptions/current", owner("ws_refused"));
  // Linked and never paid: one goes on, one has ended. The list has them an hour after they were linked.
  await link("ws_ended", "ended");
  await deliver(events, "canceled", 0, 0, { sub: "ended" });
  await db.prepare("UPDATE sub_provider_links SET created_at = ? WHERE workspace_id IN ('ws_refused', 'ws_ended')").bind(at(-1)).run();
  // Resumed while it was never paid: the workspace is still on the free plan.
  provider.add("sub_refused", "cus_refused");
  await call("POST /subscriptions/resume", owner("ws_refused"), { body: {} });

  // A payment page: opened, closed, and opened again; then its time is over and nobody knows whether it was paid.
  const starting = owner("ws_starting");
  await call("POST /subscriptions/start", starting, { body: { planId: "pro" } });
  await call("POST /subscriptions/start/close", starting);
  await call("POST /subscriptions/start", starting, { body: { planId: "pro", returnPath: "/billing" } });
  await db.prepare("UPDATE sub_subscription_starts SET expires_at = ? WHERE status = 'open'").bind(at(-0.1)).run();
  const list = await call("GET /plans/unapplied-payments", operator);
  expect(list.unconfirmed_starts).toHaveLength(1);
  expect(list.never_paid).toHaveLength(2);

  // Checkouts: one with nothing beside it, and one that replaces a plan, beside a subscription and another open checkout.
  await call("POST /subscriptions/checkout", free, { body: { planId: "pro" } });
  const buying = owner("ws_buying");
  await plans.subscribe("ws_buying", "basic");
  await subscribedToBasic("ws_buying", "buying");
  await call("POST /subscriptions/checkout", buying, { body: { planId: "ent" } });
  const checkout = await call("POST /subscriptions/checkout", buying, { body: { planId: "pro", customerPhone: "+15550100200" } });
  expect(checkout).toMatchObject({ replaces_plan: { plan_id: "basic" }, other_subscriptions: ["sub_buying"], open_checkouts: ["ent"] });
  declared.finish();
});
