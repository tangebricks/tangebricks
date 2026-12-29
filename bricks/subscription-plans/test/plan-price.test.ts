// Story 14.12: plans with different intervals are compared by what they cost over the same time, so nobody pays monthly for
// a plan that a cheaper yearly one keeps out of force.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { PaymentGateway } from "@tangebricks/sdk";
import { PlanService, changeLinkedTerms, confirmPlanOrder, linkProviderSubscription } from "../src/index.ts";
import { appWith, at, count, db, paid, planOf, reset } from "./support/billing.ts";

const PRICES = { basic: [900, "month"], pro: [4900, "month"], cheapyear: [9000, "year"], topyear: [90_000, "year"], forever: [90_000, "one_time"] } as const;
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
async function buyOnce(planId: PlanId): Promise<void> {
  const [amountMinor] = PRICES[planId];
  await db
    .prepare(
      "INSERT INTO sub_plan_orders (order_id, workspace_id, user_id, plan_id, amount_minor, currency, created_at) VALUES (?, 'ws_a', 'u', ?, ?, 'INR', ?)",
    )
    .bind(`plan_${planId}`, planId, amountMinor, at(0))
    .run();
  const gateway = { fetchOrder: async (orderId: string) => ({ orderId, status: "PAID", amountMinor, currency: "INR", customerId: "u" }) };
  expect((await confirmPlanOrder(db, gateway as unknown as PaymentGateway, `plan_${planId}`, { credits: {} })).status).toBe("applied");
}

async function checkout(planId: PlanId): Promise<number> {
  const gateway = { createOrder: async () => ({ providerRef: "ref", paymentSessionId: "ps" }) } as unknown as PaymentGateway;
  const init = { method: "POST", body: JSON.stringify({ planId }), headers: { "x-ws": "ws_a", "content-type": "application/json" } };
  return (await appWith({ gateway }).request("/api/subscriptions/checkout", init, env)).status;
}

beforeEach(async () => {
  await reset();
  for (const [id, [price, interval]] of Object.entries(PRICES)) await service.createPlan(id, id, price, interval, { [id]: true });
});

describe("a plan paid once beside a linked one", () => {
  it.each([
    // bought once, linked, in force
    ["cheapyear", "pro", "pro"], // 750 a month against 4900
    ["topyear", "pro", "topyear"], // 7500 a month against 4900
    ["pro", "cheapyear", "pro"],
    ["pro", "topyear", "topyear"],
    ["basic", "cheapyear", "basic"], // 900 a month against 750
    ["forever", "pro", "pro"], // ten years: 750 a month
  ] as const)("%s once and %s linked: %s is in force, whichever was paid first", async (once, linked, winner) => {
    await link(linked);
    await buyOnce(once);
    await paid(app, 0, PRICES[linked][1] === "year" ? 365 : 30, amount(linked));
    expect(await planOf()).toBe(`${winner}/active`);
    expect(await beside()).toEqual([winner === once ? linked : once]);

    await reset();
    for (const [id, [price, interval]] of Object.entries(PRICES)) await service.createPlan(id, id, price, interval);
    await link(linked);
    await paid(app, 0, PRICES[linked][1] === "year" ? 365 : 30, amount(linked));
    await buyOnce(once);
    expect(await planOf()).toBe(`${winner}/active`);
  });

  it("hands over to the yearly plan when the monthly one lapses, and back when it is paid again", async () => {
    await buyOnce("cheapyear");
    await link("pro");
    await paid(app, 0, 30, amount("pro"));
    const later = (days: number) => new PlanService(db, "free", {}, () => Date.parse(at(days))).getSubscription("ws_a");
    expect((await later(29)).plan_id).toBe("pro");
    expect((await later(34)).plan_id).toBe("cheapyear");
    await paid(app, 30, 60, { happened: 30, ...amount("pro") });
    expect(await planOf()).toBe("pro/active");
  });

  it("is compared again when the linked terms change", async () => {
    await buyOnce("cheapyear");
    await link("basic");
    await paid(app, 0, 30, amount("basic"));
    expect(await planOf()).toBe("basic/active");
    await changeLinkedTerms(db, "ws_a", "sub_a", { planId: "forever", amountMinor: 700, currency: "INR" }, { credits: {} });
    await paid(app, 30, 60, { happened: 30, event: { amountMinor: 700 } });
    // 90000 for ten years is as much as 9000 a year; the one that ends later goes first.
    expect(await planOf()).toBe("cheapyear/active");
  });
});

describe("a purchase that would not come into force", () => {
  it("is refused before anything is charged", async () => {
    await link("pro");
    await paid(app, 0, 30, amount("pro"));
    expect(await checkout("cheapyear")).toBe(409);
    expect(await checkout("forever")).toBe(409);
    expect(await count("sub_plan_orders", "status = 'pending'")).toBe(0);
    expect(await checkout("topyear")).toBe(201);
  });

  it("is sold when it costs more a month than the linked yearly plan", async () => {
    await link("cheapyear");
    await paid(app, 0, 365, amount("cheapyear"));
    expect(await checkout("basic")).toBe(201);
    await buyOnce("basic");
    expect(await planOf()).toBe("basic/active");
  });
});

it("changes nothing for an app without a linked plan: the plan bought last is the one in force", async () => {
  await buyOnce("topyear");
  await buyOnce("basic");
  expect(await planOf()).toBe("basic/active");
  expect(await service.changePlan("ws_a", "pro")).toMatchObject({ ok: false, status: 402 });
});
