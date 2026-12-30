// Story 14.25: which switches between paid plans are free. A switch takes no payment, so it may only lead to a plan that is
// known not to be dearer: one with the same interval, at the same price or less.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { D1Like, PaymentGateway } from "@tangebricks/sdk";
import { PlanService, confirmPlanOrder } from "../src/index.ts";
import { comparePlans } from "../src/plan-state.ts";
import { appWith, at, count, db, reset } from "./support/billing.ts";

const PRICES = {
  basic: [4900, "month"],
  basic2: [4900, "month"],
  pro: [9900, "month"],
  tiny: [100, "month"],
  liteyear: [9000, "year"], // 750 a month
  proyear: [40_000, "year"], // 3333 a month: discounted below a month of basic
  life: [20_000, "one_time"],
  smalllife: [50, "one_time"],
} as const;
type PlanId = keyof typeof PRICES;
const service = new PlanService(db);

/** Pays once for the plan, through the same path as a checkout the provider confirmed. */
async function buy(planId: PlanId, order = planId as string): Promise<void> {
  const [amountMinor] = PRICES[planId];
  await db
    .prepare(
      "INSERT INTO sub_plan_orders (order_id, workspace_id, user_id, plan_id, amount_minor, currency, created_at) VALUES (?, 'ws_a', 'u', ?, ?, 'INR', ?)",
    )
    .bind(`plan_${order}`, planId, amountMinor, at(0))
    .run();
  const gateway = { fetchOrder: async (orderId: string) => ({ orderId, status: "PAID", amountMinor, currency: "INR", customerId: "u" }) };
  expect((await confirmPlanOrder(db, gateway as unknown as PaymentGateway, `plan_${order}`, { credits: {} })).status).toBe("applied");
}

async function post(path: string, planId: string, options = {}) {
  const init = { method: "POST", body: JSON.stringify({ planId }), headers: { "x-ws": "ws_a", "content-type": "application/json" } };
  const res = await appWith(options).request(`/api/subscriptions/${path}`, init, env);
  return { status: res.status, body: (await res.json()) as { code?: string; error?: { message: string } } };
}
const switchTo = (planId: string) => post("change", planId);
const row = () => db.prepare("SELECT * FROM sub_subscriptions WHERE workspace_id = 'ws_a'").first<Record<string, unknown>>();

beforeEach(async () => {
  await reset();
  for (const [id, [price, interval]] of Object.entries(PRICES)) await service.createPlan(id, id, price, interval, { [id]: true });
});

describe("a switch between paid plans", () => {
  it.each<[PlanId, PlanId]>([
    ["pro", "basic"],
    ["basic", "tiny"],
    ["basic", "basic2"], // equal prices
    ["proyear", "liteyear"],
    ["life", "smalllife"],
  ])("from %s to %s is free and keeps the period that was paid for", async (from, to) => {
    await buy(from);
    const before = await row();
    expect((await switchTo(to)).status).toBe(200);
    expect(await row()).toEqual({ ...before, plan_id: to, updated_at: expect.any(String) });
  });

  it.each<[PlanId, PlanId]>([
    ["liteyear", "basic"], // the fault: the rest of a year of 9000 on a plan of 4900 a month
    ["liteyear", "tiny"],
    ["life", "pro"], // ten years of a monthly plan
    ["life", "liteyear"],
    ["basic", "smalllife"],
    ["pro", "liteyear"],
    ["pro", "proyear"],
    ["basic", "pro"],
    ["liteyear", "proyear"],
    ["smalllife", "life"],
  ])("from %s to %s needs a payment, and changes nothing until then", async (from, to) => {
    await buy(from);
    const before = await row();
    expect(await switchTo(to)).toMatchObject({ status: 402, body: { code: "PAYMENT_REQUIRED" } });
    expect(await row()).toEqual(before);
    expect(await service.hasFeature("ws_a", from)).toBe(true);
    expect(await count("sub_plan_orders")).toBe(1); // nothing was ordered for the member
    const gateway = { createOrder: async () => ({ providerRef: "ref", paymentSessionId: "ps" }) } as unknown as PaymentGateway;
    expect((await post("checkout", to, { gateway })).status).toBe(201);
  });

  it("says, for another interval, what a payment does to the time that is left", async () => {
    await buy("liteyear");
    expect((await switchTo("basic")).body.error?.message).toMatch(/starts at once.*not carried over\. To use that time first, buy/);
    expect((await switchTo("proyear")).body.error?.message).toMatch(/costs more than the current plan/);
    await buy("life");
    const forLife = (await switchTo("basic")).body.error?.message;
    expect(forLife).toMatch(/not carried over\. The plan was not changed/); // nobody is told to wait ten years
  });

  it("is refused once the plan is set to cancel, also to a cheaper one, as before", async () => {
    await buy("pro");
    await service.cancelSubscription("ws_a");
    expect((await switchTo("basic")).status).toBe(402);
    expect(await row()).toMatchObject({ plan_id: "pro", cancel_at_period_end: 1 });
  });

  it("cannot be reached in steps", async () => {
    await buy("liteyear");
    await service.createPlan("minyear", "Min", 5000, "year");
    expect((await switchTo("minyear")).status).toBe(200);
    for (const planId of ["tiny", "basic", "smalllife", "liteyear"]) expect((await switchTo(planId)).status, planId).toBe(402);
    expect((await switchTo("free")).status).toBe(200);
    for (const planId of ["tiny", "basic", "minyear"]) expect((await switchTo(planId)).status, planId).toBe(402);
  });

  it.each<PlanId>(["basic", "liteyear", "life"])("from %s to the free plan stays free", async (from) => {
    await buy(from);
    expect((await switchTo("free")).status).toBe(200);
    expect((await row())?.plan_id).toBe("free");
  });
});

describe("the prices the plans have now decide", () => {
  it("when the owner changed them after the purchase: both plans are compared as they are sold today", async () => {
    await buy("basic");
    await service.createPlan("basic", "Basic", 9800, "month"); // every price doubled
    await service.createPlan("tiny", "Tiny", 5000, "month"); // more than was paid for basic, and still the lower plan
    expect((await switchTo("pro")).status).toBe(402);
    expect((await switchTo("tiny")).status).toBe(200);
  });

  it("and the interval they have now, but a repeat of the plan that is held is never refused", async () => {
    await buy("liteyear");
    await service.createPlan("liteyear", "Lite", 900, "month");
    const before = await row();
    expect((await switchTo("liteyear")).status).toBe(200);
    expect((await switchTo("basic")).status).toBe(402);
    expect(await row()).toEqual(before);
  });
});

/** The database, with `act` run once, just before the first statement that matches. */
function meanwhile(match: RegExp, act: () => Promise<unknown>): D1Like {
  type Statement = ReturnType<D1Like["prepare"]>;
  let done = false;
  const wrap = (statement: Statement): Statement => {
    const first = async () => {
      if (!done) {
        done = true;
        await act();
      }
    };
    return {
      bind: (...values: never[]) => wrap(statement.bind(...values)),
      run: async () => (await first(), statement.run()),
      first: async () => (await first(), statement.first()),
      all: async () => (await first(), statement.all()),
    } as unknown as Statement;
  };
  return { prepare: (sql) => (match.test(sql) ? wrap(db.prepare(sql)) : db.prepare(sql)), batch: (list) => db.batch(list) } as D1Like;
}

describe("something else happens during a switch", () => {
  it.each([/sub_subscriptions/, /sub_provider_links l /, /WHERE id IN/])("the owner raises both prices (before %s)", async (match) => {
    await buy("basic");
    const raise = async () => {
      await service.createPlan("basic", "Basic", 10_000, "month");
      await service.createPlan("pro", "Pro", 20_000, "month");
    };
    expect(await new PlanService(meanwhile(match, raise)).changePlan("ws_a", "pro")).toMatchObject({ ok: false, status: 402 });
    expect((await row())?.plan_id).toBe("basic");
  });

  it("a year is paid for: the switch to a cheaper month is worked out again, and refused", async () => {
    await buy("pro");
    const racing = meanwhile(/^INSERT INTO sub_subscriptions/, () => buy("proyear"));
    expect(await new PlanService(racing).changePlan("ws_a", "basic")).toMatchObject({ ok: false, status: 402 });
    expect((await row())?.plan_id).toBe("proyear");
  });
});

it("a switch made before the upgrade stays: the plan and its period are not looked at again", async () => {
  await buy("liteyear");
  await db.prepare("UPDATE sub_subscriptions SET plan_id = 'basic' WHERE workspace_id = 'ws_a'").run(); // what 4.x stored
  const before = await row();
  expect((await service.getSubscription("ws_a")).plan_id).toBe("basic");
  expect((await switchTo("basic")).status).toBe(200);
  expect(await row()).toEqual(before);
  expect(await service.hasFeature("ws_a", "basic")).toBe(true);
});

it("comparePlans names a dearer plan only between plans with the same interval", () => {
  const plan = (price: number, interval: string | null) => ({ price, interval });
  expect(comparePlans(plan(2, "month"), plan(1, "month"))).toBe("dearer");
  expect(comparePlans(plan(1, "year"), plan(2, "year"))).toBe("cheaper");
  expect(comparePlans(plan(1, "one_time"), plan(1, "one_time"))).toBe("same");
  expect(comparePlans(plan(12, "year"), plan(1, "month"))).toBe("unknown");
  expect(comparePlans(plan(1, "month"), plan(1, null))).toBe("unknown");
});
