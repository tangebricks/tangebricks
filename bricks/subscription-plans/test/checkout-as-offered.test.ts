// Story 14.38: a checkout buys the plan as it was offered when it started: its interval and its credits, whatever the owner
// changed before the payment arrived. An order from before the upgrade has neither stored, and still completes.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyMigration } from "@tangebricks/sdk";
import type { D1Like } from "@tangebricks/sdk";

import { createFakeGateway } from "@tangebricks/credit-wallet";
import m0001 from "../migrations/0001_subscription_plans.sql?raw";
import m0002 from "../migrations/0002_plan_credits.sql?raw";
import m0003 from "../migrations/0003_plan_orders.sql?raw";
import m0004 from "../migrations/0004_past_due.sql?raw";
import m0005 from "../migrations/0005_provider_subscription_starts.sql?raw";
import m0006 from "../migrations/0006_provider_subscription_ends.sql?raw";
import m0007 from "../migrations/0007_plan_order_offer.sql?raw";
import { PlanService, confirmPlanOrder, createPlanRoutes, paidPeriodEnd, runPlanCreditSweep } from "../src/index.ts";
import type { PlanCreditCharger, PlanEnv, PlanRouteOptions } from "../src/index.ts";
import { db, link, reset } from "./support/billing.ts";

const DAY = 86_400_000;
const WS = "ws_a";
const service = new PlanService(db);
let gateway: ReturnType<typeof createFakeGateway>;
/** Milli-credits by ledger key: a key is granted once, as credit-wallet does. */
let ledger: Map<string, number>;
let marks: Set<string>;
const charger: PlanCreditCharger = {
  async grant(_db, _ws, milli, key) {
    const known = ledger.get(key);
    if (known === undefined) ledger.set(key, milli);
    return known === undefined || known === milli ? { ok: true, duplicate: known !== undefined } : { ok: false, code: "IDEMPOTENCY_KEY_REUSED" };
  },
  async markPaid(_db, _ws, key) {
    marks.add(key);
  },
};

beforeEach(async () => {
  await reset();
  gateway = createFakeGateway();
  ledger = new Map();
  marks = new Set();
});

function app(options: Partial<PlanRouteOptions> = {}) {
  const routes = new Hono<PlanEnv>();
  routes.use("*", async (c, next) => {
    c.set("ctx", { workspaceId: WS, userId: "u_owner", role: "owner" });
    await next();
  });
  routes.route("/api", createPlanRoutes({ gateway, currency: "INR", ...options }));
  return routes;
}

interface CheckoutAnswer {
  order_id: string;
  order: { amountMinor: number };
  replaces_plan?: { plan_id: string; paid_through: string };
  other_subscriptions?: string[];
  open_checkouts?: string[];
}
async function checkout(planId: string, options: Partial<PlanRouteOptions> = {}): Promise<CheckoutAnswer> {
  const init = { method: "POST", body: JSON.stringify({ planId }), headers: { "content-type": "application/json" } };
  const res = await app(options).request("/api/subscriptions/checkout", init, env);
  expect(res.status).toBe(201);
  return (await res.json()) as CheckoutAnswer;
}
async function pay(orderId: string, options: Partial<PlanRouteOptions> = {}) {
  gateway.setOrder(orderId, { status: "PAID" });
  const hook = await gateway.signWebhook(orderId);
  const res = await app(options).request("/api/plans/webhook", { method: "POST", ...hook }, env);
  return (await res.json()) as { status: string; refill?: string };
}
const periodEnd = async () => Date.parse((await service.getSubscription(WS)).current_period_end);
/** The period in force ends one `interval` after `from` (now, when not said), give or take the time the test took. */
async function expectPeriod(interval: string, from = Date.now()) {
  expect(Math.abs((await periodEnd()) - Date.parse(paidPeriodEnd(from, interval)))).toBeLessThan(60_000);
}

describe("the period a checkout buys", () => {
  it.each([
    ["month", "year"],
    ["month", "one_time"],
    ["year", "month"],
    ["one_time", "month"],
  ] as const)("a plan offered by the %s and changed to %s before the payment gives what was offered", async (offered, now) => {
    await service.createPlan("team", "Team", 900, offered);
    const { order_id: id } = await checkout("team");
    await service.createPlan("team", "Team", 900, now);
    expect(await pay(id)).toMatchObject({ status: "applied" });
    await expectPeriod(offered);
    const end = await periodEnd();
    expect(await pay(id)).toMatchObject({ status: "already_processed" });
    expect(await periodEnd()).toBe(end);
  });
});

const CREDITS = { charger, planCredits: "free:100,team:1000" };
const granted = (orderId: string) => ledger.get(`plan-credits:team:order:${orderId}`);
const order = (orderId: string) =>
  db.prepare("SELECT status, billing_interval, credits, refilled FROM sub_plan_orders WHERE order_id = ?").bind(orderId).first<Record<string, unknown>>();

describe("what else the payment decides", () => {
  beforeEach(async () => void (await service.createPlan("team", "Team", 900, "month", { seats: 5 })));

  it("a renewal adds the interval it was offered with to the period that runs", async () => {
    await pay((await checkout("team")).order_id);
    const first = await periodEnd();
    const renewal = await checkout("team");
    expect(renewal.replaces_plan).toBeUndefined(); // the same plan: nothing is given up
    await service.createPlan("team", "Team", 9000, "year");
    expect(await pay(renewal.order_id)).toMatchObject({ status: "applied" });
    expect(await periodEnd()).toBe(Date.parse(paidPeriodEnd(first, "month")));
    // A checkout started after the change buys the year.
    const third = await checkout("team");
    expect(third.order.amountMinor).toBe(9000);
    await pay(third.order_id);
    expect(await periodEnd()).toBe(Date.parse(paidPeriodEnd(Date.parse(paidPeriodEnd(first, "month")), "year")));
  });

  it("bought again after a cancel at once, it starts when it is paid; after a cancel at the period's end, it follows the period", async () => {
    await service.createPlan("team", "Team", 9000, "year");
    await pay((await checkout("team")).order_id);
    const end = await periodEnd();
    await service.cancelSubscription(WS, false);
    await pay((await checkout("team")).order_id);
    expect(await periodEnd()).toBe(Date.parse(paidPeriodEnd(end, "year")));
    expect(await service.getSubscription(WS)).toMatchObject({ status: "active", cancel_at_period_end: false });

    await service.cancelSubscription(WS, true);
    await pay((await checkout("team")).order_id);
    expect(await service.getSubscription(WS)).toMatchObject({ plan_id: "team", status: "active" });
    await expectPeriod("year");
    // The next one is a renewal again.
    const next = await periodEnd();
    await pay((await checkout("team")).order_id);
    expect(await periodEnd()).toBe(Date.parse(paidPeriodEnd(next, "year")));
  });

  it("deliveries at the same moment apply it once", async () => {
    const { order_id: id } = await checkout("team", CREDITS);
    await service.createPlan("team", "Team", 900, "year");
    const answers = await Promise.all(Array.from({ length: 5 }, () => pay(id, CREDITS)));
    expect(answers.filter((answer) => answer.status === "applied")).toHaveLength(1);
    await expectPeriod("month");
    expect(ledger.size - Number(ledger.has("plan-credits:free:0"))).toBe(1);
  });

  it("two checkouts of one plan, before and after the change, each give their own interval, in either order", async () => {
    for (const firstPaid of [0, 1]) {
      await reset();
      await service.createPlan("team", "Team", 900, "month");
      const old = await checkout("team");
      await db.prepare("UPDATE sub_plan_orders SET created_at = datetime('now', '-31 minutes')").run();
      await service.createPlan("team", "Team", 9000, "year");
      const ids = [old.order_id, (await checkout("team")).order_id];
      await pay(ids[firstPaid]!);
      const start = Date.now();
      await pay(ids[1 - firstPaid]!);
      const [a, b] = firstPaid === 0 ? ["month", "year"] : ["year", "month"];
      await expectPeriod(b!, Date.parse(paidPeriodEnd(start, a!)));
    }
  });

  it("a plan renamed, repriced or made free meanwhile is still applied once, for the interval that was paid", async () => {
    for (const [name, price] of [
      ["Squad", 900],
      ["Team", 90_000],
      ["Team", 0],
    ] as const) {
      await reset();
      await service.createPlan("team", "Team", 900, "month");
      const { order_id: id } = await checkout("team");
      await service.createPlan("team", name, price, "year", { seats: 9 });
      expect(await pay(id)).toMatchObject({ status: "applied" });
      const sub = await service.getSubscription(WS);
      expect(sub).toMatchObject({ plan_id: "team", status: "active", plan: { name, features: { seats: 9 } } });
      await expectPeriod("month");
    }
  });

  it("a plan that is gone is never applied: the order keeps what was sold, for the owner to settle", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { order_id: id } = await checkout("team", CREDITS);
    await db.prepare("DELETE FROM sub_plans WHERE id = 'team'").run();
    expect(await pay(id, CREDITS)).toMatchObject({ status: "verification_mismatch" });
    expect(await order(id)).toEqual({ status: "mismatch", billing_interval: "month", credits: 1000, refilled: 0 });
    expect(granted(id)).toBeUndefined();
  });

  it.each([
    ["raised", "team:5000"],
    ["lowered", "team:10"],
    ["taken away", "free:100"],
  ])("credits %s since the checkout: the ones that were offered are granted, once", async (_what, planCredits) => {
    const { order_id: id } = await checkout("team", CREDITS);
    const now = { charger, planCredits };
    expect(await pay(id, now)).toMatchObject({ status: "applied", refill: "granted" });
    expect(await pay(id, now)).toMatchObject({ status: "already_processed" });
    await runPlanCreditSweep({ env: { DB: db }, options: now });
    expect(granted(id)).toBe(1_000_000);
    expect(await order(id)).toMatchObject({ refilled: 1 });
  });

  it.each([
    ["before anything was stored", false],
    ["after it was stored", true],
  ])("a grant that throws %s leaves the other orders of the run alone, waits, and is granted once", async (_what, stored) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const { order_id: id } = await checkout("team", CREDITS);
      await pay(id); // no wallet yet: the credits stay due
      ids.push(id);
    }
    const down = new Set([ids[0]!]);
    let calls = 0;
    const flaky: PlanCreditCharger = {
      ...charger,
      async grant(...args) {
        const fails = [...down].some((id) => args[3].endsWith(id));
        if (fails) calls += 1;
        if (!fails || stored) await charger.grant(...args);
        if (fails) throw new Error("wallet down");
        return { ok: true, duplicate: false };
      },
    };
    const start = Date.now();
    const sweep = (minutes: number, used = flaky) =>
      runPlanCreditSweep({ controller: { scheduledTime: start + minutes * 60_000 }, env: { DB: db }, options: { charger: used, planCredits: "team:1000" } });
    expect((await sweep(1)).refills).toBe(2);
    expect(ids.map((id) => granted(id))).toEqual([stored ? 1_000_000 : undefined, 1_000_000, 1_000_000]);
    expect(await order(ids[0]!)).toMatchObject({ refilled: 0 });
    expect((await sweep(2)).refills).toBe(0);
    expect(calls).toBe(1); // it waits, so it does not come first in every run
    expect((await sweep(62, charger)).refills).toBe(stored ? 0 : 1);
    expect(ids.map((id) => granted(id))).toEqual([1_000_000, 1_000_000, 1_000_000]);
    expect(await order(ids[0]!)).toMatchObject({ refilled: 1 });
  });

  it("a plan offered without credits brings none, and the payment is still marked as one", async () => {
    const { order_id: id } = await checkout("team", { charger, planCredits: "free:100" });
    expect(await pay(id, CREDITS)).toMatchObject({ status: "applied", refill: "none" });
    expect(granted(id)).toBeUndefined();
    expect(marks).toEqual(new Set([`plan-order:${id}`]));
  });

  it("credits that were sold stay due while plan credits are off, and come once they are on again, also with no plan listed", async () => {
    const { order_id: id } = await checkout("team", CREDITS);
    expect(await pay(id)).toMatchObject({ status: "applied", refill: "failed" }); // no wallet
    expect(await order(id)).toMatchObject({ status: "applied", refilled: 0 });
    const sweep = () => runPlanCreditSweep({ env: { DB: db }, options: { charger, planCredits: "team:0" } });
    expect((await sweep()).refills).toBe(1);
    expect((await sweep()).refills).toBe(0);
    expect(granted(id)).toBe(1_000_000);
  });
});

describe("an order from before the upgrade", () => {
  /** A database of the last release (v0.6.0: migrations 0001 to 0003) with an open checkout for a month, then upgraded. */
  async function upgraded(): Promise<string> {
    for (const table of ["sub_plan_orders", "sub_provider_links", "sub_subscriptions", "sub_plans"]) await db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
    for (const sql of [m0001, m0002, m0003]) await applyMigration(db, sql);
    await db
      .prepare("INSERT INTO sub_plans (id, name, price_cents, billing_interval) VALUES ('free', 'Free', 0, 'month'), ('team', 'Team', 900, 'month')")
      .run();
    const id = `plan_${"0".repeat(24)}`;
    await gateway.createOrder({ orderId: id, amountMinor: 900, currency: "INR", customerId: "u_owner" });
    await db
      .prepare(
        "INSERT INTO sub_plan_orders (order_id, workspace_id, user_id, plan_id, amount_minor, currency, status) VALUES (?, ?, 'u_owner', 'team', 900, 'INR', 'pending')",
      )
      .bind(id, WS)
      .run();
    for (const sql of [m0004, m0005, m0006, m0007]) await applyMigration(db, sql);
    expect(await order(id)).toMatchObject({ status: "pending", billing_interval: null, credits: null });
    return id;
  }

  it("still completes, with the plan's interval and the credits of the settings as they are", async () => {
    const id = await upgraded();
    expect(await pay(id, CREDITS)).toMatchObject({ status: "applied", refill: "granted" });
    await expectPeriod("month");
    expect(granted(id)).toBe(1_000_000);
    expect(await pay(id, CREDITS)).toMatchObject({ status: "already_processed" });
  });

  it("keeps the interval the plan had when it is changed after the upgrade, by the operator or by the planCatalog setting", async () => {
    const byOperator = await upgraded();
    await service.createPlan("team", "Team", 900, "month"); // no change of interval: nothing to keep
    expect(await order(byOperator)).toMatchObject({ billing_interval: null });
    await service.createPlan("team", "Team", 9000, "year");
    await service.createPlan("team", "Team", 9000, "one_time"); // a second change does not move it again
    await pay(byOperator);
    await expectPeriod("month");

    const bySetting = await upgraded();
    expect(await pay(bySetting, { planCatalog: "free:0:month,team:9000:year" })).toMatchObject({ status: "applied" });
    await expectPeriod("month");
    // Nothing but this order's own row was touched.
    expect(await order(bySetting)).toMatchObject({ status: "applied", billing_interval: "month", credits: null });
  });

  it.each(["fetch", "claim"])("keeps it too when the plan is changed while its payment is confirmed (during the %s)", async (moment) => {
    const id = await upgraded();
    gateway.setOrder(id, { status: "PAID" });
    let changed = 0;
    const change = async () => void (changed++ === 0 && (await service.createPlan("team", "Team", 9000, "year")));
    const slow = { ...gateway, fetchOrder: async (...args: Parameters<typeof gateway.fetchOrder>) => (await change(), gateway.fetchOrder(...args)) };
    // The claim is the only batch of a confirmation.
    const racing: D1Like = { prepare: (sql) => db.prepare(sql), batch: async (statements) => (await change(), db.batch(statements)) } as D1Like;
    const result = await confirmPlanOrder(moment === "claim" ? racing : db, moment === "fetch" ? slow : gateway, id, { credits: {} });
    expect(result.status).toBe("applied");
    expect(changed).toBeGreaterThan(0);
    await expectPeriod("month");
  });

  it("its credits stay due while the setting lists none, and come with the ones it has then", async () => {
    const id = await upgraded();
    const down = { ...charger, grant: async () => ({ ok: false as const, code: "WALLET_NOT_FOUND" }) };
    expect(await pay(id, { ...CREDITS, charger: down })).toMatchObject({ status: "applied", refill: "failed" });
    const sweep = (planCredits: string) =>
      runPlanCreditSweep({ controller: { scheduledTime: Date.now() + 2 * DAY }, env: { DB: db }, options: { charger, planCredits } });
    expect((await sweep("team:0")).refills).toBe(0);
    expect(await order(id)).toMatchObject({ refilled: 0 });
    expect((await sweep("team:1000")).refills).toBe(1);
    expect(granted(id)).toBe(1_000_000);
  });

  it("leaves the open orders of other plans, and the ones that are done, as they are", async () => {
    await upgraded();
    const add = (id: string, plan: string, status: string) =>
      db
        .prepare("INSERT INTO sub_plan_orders (order_id, workspace_id, plan_id, amount_minor, currency, status) VALUES (?, 'ws_b', ?, 900, 'INR', ?)")
        .bind(id, plan, status)
        .run();
    await add("plan_other", "pro", "pending");
    await add("plan_done", "team", "applied");
    await service.createPlan("team", "Team", 9000, "year");
    expect(await order("plan_other")).toMatchObject({ billing_interval: null });
    expect(await order("plan_done")).toMatchObject({ billing_interval: null });
  });
});

describe("a checkout that takes the place of another paid plan", () => {
  beforeEach(async () => {
    await service.createPlan("life", "Life", 20_000, "one_time");
    await service.createPlan("team", "Team", 900, "month");
  });

  it("says which plan and until when it is paid for, and changes nothing before the payment", async () => {
    expect((await checkout("life")).replaces_plan).toBeUndefined(); // from the free plan
    await db.prepare("DELETE FROM sub_plan_orders").run();
    await pay((await checkout("life")).order_id);
    const until = (await service.getSubscription(WS)).current_period_end;
    const short = await checkout("team");
    expect(short.replaces_plan).toEqual({ plan_id: "life", paid_through: until });
    expect(await service.getSubscription(WS)).toMatchObject({ plan_id: "life", current_period_end: until });
    // It is what the payment does.
    await pay(short.order_id);
    expect(await service.getSubscription(WS)).toMatchObject({ plan_id: "team" });
    await expectPeriod("month");
  });

  it("names the other plans a checkout is still open for, not its own, a paid or an old one, nor another workspace's", async () => {
    await service.createPlan("squad", "Squad", 1200, "month");
    const first = await checkout("team");
    expect(first.open_checkouts).toBeUndefined();
    expect((await checkout("life")).open_checkouts).toEqual(["team"]);
    await pay(first.order_id);
    expect((await checkout("squad")).open_checkouts).toEqual(["life"]);
    await db.prepare("DELETE FROM sub_plan_orders WHERE plan_id = 'squad'").run();
    await db.prepare("UPDATE sub_plan_orders SET workspace_id = 'ws_b' WHERE plan_id = 'life'").run();
    expect((await checkout("squad")).open_checkouts).toBeUndefined();
    await db.prepare("DELETE FROM sub_plan_orders WHERE plan_id = 'squad'").run();
    await db.prepare("UPDATE sub_plan_orders SET workspace_id = ?, created_at = datetime('now', '-31 minutes') WHERE plan_id = 'life'").bind(WS).run();
    expect((await checkout("squad")).open_checkouts).toBeUndefined();
  });

  it("of two checkouts at the same moment at least one names the other", async () => {
    const both = await Promise.all([checkout("team"), checkout("life")]);
    expect(both.flatMap((answer) => answer.open_checkouts ?? []).length).toBeGreaterThan(0);
  });

  it("says nothing about a plan that has ended or was canceled at once", async () => {
    await pay((await checkout("life")).order_id);
    await service.cancelSubscription(WS, true);
    expect((await checkout("team")).replaces_plan).toBeUndefined();
    await db.prepare("DELETE FROM sub_plan_orders").run();
    await db
      .prepare("UPDATE sub_subscriptions SET status = 'active', current_period_end = ?")
      .bind(new Date(Date.now() - DAY).toISOString())
      .run();
    expect((await checkout("team")).replaces_plan).toBeUndefined();
  });

  it("also names the plan paid once that runs underneath a linked subscription", async () => {
    await service.subscribe(WS, "team");
    await link(WS);
    const paidThrough = new Date(Date.now() + 20 * DAY).toISOString();
    await db
      .prepare("UPDATE sub_provider_links SET paid_plan_id = 'pro', paid_through = ?, access_ends_at = ?, paid_since = '2026-01-01'")
      .bind(paidThrough, paidThrough)
      .run();
    await db
      .prepare(
        "UPDATE sub_subscriptions SET base_plan_id = plan_id, base_period_end = current_period_end, base_cancel_at_period_end = 0, plan_id = 'pro', current_period_end = ?, provider_subscription_id = 'sub_a'",
      )
      .bind(paidThrough)
      .run();
    await service.createPlan("top", "Top", 99_000, "month");
    expect(await checkout("top")).toMatchObject({ replaces_plan: { plan_id: "team" }, other_subscriptions: ["sub_a"] });
    await db.prepare("DELETE FROM sub_plan_orders").run();
    await db.prepare("UPDATE sub_provider_links SET canceled_at = '2026-01-02'").run();
    expect((await checkout("top")).other_subscriptions).toBeUndefined();
  });
});
