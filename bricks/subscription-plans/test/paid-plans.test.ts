// Story 14.12: which of several paid plans is in force. Nobody who paid for a plan loses it to a lower one because of how the
// prices of a month, a year and a payment for life compare.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { PaymentGateway } from "@tangebricks/sdk";
import { PlanService, confirmPlanOrder, linkProviderSubscription } from "../src/index.ts";
import { appWith, at, count, db, failed, paid, planOf, reset } from "./support/billing.ts";

const PRICES = {
  basic: [4900, "month"],
  pro: [9900, "month"],
  basicyear: [9900, "year"],
  proyear: [40_000, "year"], // 3333 a month: discounted below a month of basic
  enterprise: [50_000, "one_time"], // for life
} as const;
type PlanId = keyof typeof PRICES;
const service = new PlanService(db);
const app = appWith();
const OPTIONS = { graceDays: 3, credits: {} };
const amount = (planId: PlanId) => ({ event: { amountMinor: PRICES[planId][0] } });
const link = (planId: PlanId) =>
  linkProviderSubscription(db, "ws_a", { subscriptionId: "sub_a", customerId: "cus_a", planId, amountMinor: PRICES[planId][0], currency: "INR" }, OPTIONS);
const beside = async () => {
  const res = await app.request("/api/subscriptions/current", { headers: { "x-ws": "ws_a" } }, env);
  return (((await res.json()) as { paid_not_in_force?: Array<{ plan_id: string }> }).paid_not_in_force ?? []).map((plan) => plan.plan_id);
};

/** Records a checkout for the plan, then has a stand-in provider confirm it. */
async function buyOnce(planId: PlanId, tag = ""): Promise<void> {
  const [amountMinor] = PRICES[planId];
  await db
    .prepare(
      "INSERT INTO sub_plan_orders (order_id, workspace_id, user_id, plan_id, amount_minor, currency, created_at) VALUES (?, 'ws_a', 'u', ?, ?, 'INR', ?)",
    )
    .bind(`plan_${planId}${tag}`, planId, amountMinor, at(0))
    .run();
  const gateway = { fetchOrder: async (orderId: string) => ({ orderId, status: "PAID", amountMinor, currency: "INR", customerId: "u" }) };
  expect((await confirmPlanOrder(db, gateway as unknown as PaymentGateway, `plan_${planId}${tag}`, { credits: {} })).status).toBe("applied");
}

async function checkout(planId: PlanId): Promise<number> {
  const gateway = { createOrder: async () => ({ providerRef: "ref", paymentSessionId: "ps" }) } as unknown as PaymentGateway;
  const init = { method: "POST", body: JSON.stringify({ planId }), headers: { "x-ws": "ws_a", "content-type": "application/json" } };
  return (await appWith({ gateway }).request("/api/subscriptions/checkout", init, env)).status;
}

async function setUp(): Promise<void> {
  await reset();
  for (const [id, [price, interval]] of Object.entries(PRICES)) await service.createPlan(id, id, price, interval, { [id]: true });
}
beforeEach(setUp);

const days = (planId: PlanId) => (PRICES[planId][1] === "year" ? 365 : 30);
const later = (day: number) => new PlanService(db, "free", {}, () => Date.parse(at(day))).getSubscription("ws_a");
const payLinked = (planId: PlanId, from = 0) => paid(app, from, from + days(planId), { happened: from, ...amount(planId) });

describe("two paid plans with different intervals: the one that was paid for first stays", () => {
  it.each([
    ["an enterprise plan for life is not displaced by a linked basic plan at 4900 a month", "enterprise", "basic"],
    ["a yearly pro plan, discounted below a month of basic, is not displaced by a linked monthly basic plan", "proyear", "basic"],
    ["a yearly basic plan bought first stays beside a linked monthly pro plan, which is shown as paid for", "basicyear", "pro"],
  ] as const)("%s", async (_name, once, linked) => {
    await buyOnce(once);
    await link(linked);
    await payLinked(linked, 0.01);
    expect(await planOf()).toBe(`${once}/active`);
    expect(await beside()).toEqual([linked]);
  });

  it.each([
    ["a linked monthly pro plan is not displaced by a yearly basic plan", "pro", "basicyear"],
    ["a linked yearly pro plan is not displaced by a dearer-looking month of basic", "proyear", "basic"],
    ["a linked basic plan stays when an old enterprise checkout is paid late, and that plan takes over when it ends", "basic", "enterprise"],
  ] as const)("%s", async (_name, linked, once) => {
    await link(linked);
    await payLinked(linked, -0.01);
    await buyOnce(once);
    expect(await planOf()).toBe(`${linked}/active`);
    expect(await beside()).toEqual([once]);
    await new PlanService(db).cancelSubscription("ws_a", true);
    expect(await planOf()).toBe(`${once}/active`);
  });

  it("stays through the renewals of the other one", async () => {
    await buyOnce("enterprise");
    await link("basic");
    for (const from of [0.01, 30.01, 60.01]) await payLinked("basic", from);
    expect((await later(75)).plan_id).toBe("enterprise");
  });
});

describe("two paid plans with the same interval", () => {
  it.each([
    ["basic", "pro"],
    ["pro", "basic"],
  ] as const)("the dearer one is in force, whichever came first (%s once, %s linked)", async (once, linked) => {
    await buyOnce(once);
    await link(linked);
    await payLinked(linked, 0.01);
    expect(await planOf()).toBe("pro/active");
    expect(await beside()).toEqual(["basic"]);
  });
});

describe("a linked plan that lapsed, or was canceled here, while another one was bought", () => {
  it("does not come back over it when the provider charges again", async () => {
    await link("basic");
    await payLinked("basic", -40); // ended ten days ago, unpaid since
    await buyOnce("enterprise");
    await payLinked("basic", 0.01);
    expect(await planOf()).toBe("enterprise/active");
  });

  it("nor when the period it missed is paid late as well, in either order", async () => {
    await link("basic");
    await payLinked("basic", -45);
    await buyOnce("enterprise");
    const missed = () => paid(app, -15, 15, { happened: 0.02, ...amount("basic") });
    const next = () => paid(app, 15, 45, { happened: 0.03, ...amount("basic") });
    await next();
    await missed();
    expect(await planOf()).toBe("enterprise/active");
  });

  it("nor when a new charge lifts a cancel", async () => {
    await link("basic");
    await payLinked("basic", -10);
    await new PlanService(db).cancelSubscription("ws_a", true);
    await buyOnce("enterprise");
    await payLinked("basic", 20); // what the provider goes on charging
    expect(await planOf()).toBe("enterprise/active");
    expect(await beside()).toEqual(["basic"]);
  });
});

it("the order in which the events of two linked plans arrive does not matter", async () => {
  const events: Array<() => Promise<unknown>> = [
    () => paid(app, -50, -20, { happened: -50, ...amount("basic") }),
    () => paid(app, -20, 10, { happened: -20, ...amount("basic") }),
    () => paid(app, -30, 335, { sub: "b", happened: -30, ...amount("proyear") }),
  ];
  for (const order of [
    [0, 1, 2],
    [2, 1, 0],
    [1, 2, 0],
    [0, 2, 1],
  ]) {
    await setUp();
    await link("basic");
    await linkProviderSubscription(
      db,
      "ws_a",
      { subscriptionId: "sub_b", customerId: "cus_b", planId: "proyear", amountMinor: 40_000, currency: "INR" },
      OPTIONS,
    );
    for (const i of order) await events[i]!();
    expect(await planOf(), order.join()).toBe("basic/active");
    expect((await later(14)).plan_id, order.join()).toBe("proyear");
  }
});

describe("a purchase beside a linked plan", () => {
  it("is refused, before anything is charged, when it would not come into force", async () => {
    await link("basic");
    await payLinked("basic");
    for (const plan of ["basic", "basicyear", "proyear", "enterprise"] as const) expect(await checkout(plan), plan).toBe(409);
    expect(await count("sub_plan_orders", "status = 'pending'")).toBe(0);
    expect(await checkout("pro")).toBe(201);
  });

  it("is refused while a failed renewal can still be paid, and sold when the grace period is over", async () => {
    await link("basic");
    await payLinked("basic", -31);
    await failed(app, -1, 29, { happened: -1, ...amount("basic") });
    expect(await planOf()).toBe("basic/past_due");
    expect(await checkout("proyear")).toBe(409); // the provider's next try would put basic back over it
    await db.prepare("UPDATE sub_provider_links SET access_ends_at = ?").bind(at(-0.1)).run();
    expect(await checkout("proyear")).toBe(201);
  });

  it("is sold once the linked plan was canceled at once", async () => {
    await link("basic");
    await payLinked("basic");
    await new PlanService(db).cancelSubscription("ws_a", true);
    expect(await checkout("enterprise")).toBe(201);
  });

  it("keeps its place when it is renewed", async () => {
    await buyOnce("basicyear");
    await link("pro");
    await payLinked("pro", 0.01);
    await buyOnce("basicyear", "again");
    expect(await planOf()).toBe("basicyear/active");
    expect((await later(500)).plan_id).toBe("basicyear");
  });
});

describe("an app without a linked plan", () => {
  it("has the plan bought last in force, as before", async () => {
    await buyOnce("enterprise");
    await buyOnce("basic");
    expect(await planOf()).toBe("basic/active");
    expect(await beside()).toEqual([]);
    expect(await checkout("basicyear")).toBe(201);
    expect(await service.changePlan("ws_a", "pro")).toMatchObject({ ok: false, status: 402 });
  });
});
