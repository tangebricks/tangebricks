// Story 14.11: plans under change: reads and writes that meet at the same moment, changed terms, and cancels made in the app.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { D1Like, PaymentGateway } from "@tangebricks/sdk";
import { PlanService, applySubscriptionEvent, changeLinkedTerms, confirmPlanOrder, linkProviderSubscription, runPlanCreditSweep } from "../src/index.ts";
import type { PlanCreditsConfig } from "../src/index.ts";
import { TERMS, appWith, at, count, db, failed, link, paid, planOf, reset, sweepAt } from "./support/billing.ts";

const app = appWith();
const credits = {};
const OPTIONS = { graceDays: 3, credits };
const service = new PlanService(db);
const time = (days: number) => Date.parse(at(days));
const serviceAt = (days: number, used: D1Like = db) => new PlanService(used, "free", {}, () => time(days));
const row = async (ws = "ws_a") => (await db.prepare("SELECT * FROM sub_subscriptions WHERE workspace_id = ?").bind(ws).first<Record<string, unknown>>())!;
const facts = async () => (await db.prepare("SELECT * FROM sub_provider_links WHERE workspace_id = 'ws_a'").first<Record<string, unknown>>())!;
const terms = (planId: string, amountMinor: number) => changeLinkedTerms(db, "ws_a", "sub_a", { planId, amountMinor, currency: "INR" }, { credits });
const linkAs = (planId: string, amountMinor: number, used = OPTIONS) =>
  linkProviderSubscription(db, "ws_a", { ...TERMS, planId, amountMinor, subscriptionId: "sub_a", customerId: "cus_a" }, used);
const amount = (amountMinor: number) => ({ event: { amountMinor } });

/** A plan paid once, confirmed by a stand-in provider. */
async function buyOnce(planId: string, amountMinor: number, id = "plan_x"): Promise<void> {
  await db
    .prepare(
      "INSERT INTO sub_plan_orders (order_id, workspace_id, user_id, plan_id, amount_minor, currency, created_at) VALUES (?, 'ws_a', 'u', ?, ?, 'INR', ?)",
    )
    .bind(id, planId, amountMinor, at(0))
    .run();
  const gateway = { fetchOrder: async (orderId: string) => ({ orderId, status: "PAID", amountMinor, currency: "INR", customerId: "u" }) };
  expect((await confirmPlanOrder(db, gateway as unknown as PaymentGateway, id, { credits })).status).toBe("applied");
}

/** The database, where `land` runs just before a write to the plan tables: another request that gets in between. */
function racing(land: () => Promise<unknown>, times = 1): D1Like {
  let left = times;
  const hit = async () => {
    if (left <= 0) return;
    left -= 1;
    await land();
  };
  type Statement = ReturnType<D1Like["prepare"]>;
  const real = new Map<unknown, Statement>();
  const wrap = (statement: Statement): Statement => {
    const wrapped = {
      bind: (...binds: never[]) => wrap(statement.bind(...binds)),
      run: async () => (await hit(), statement.run()),
      first: async () => (await hit(), statement.first()),
      all: async () => (await hit(), statement.all()),
    } as unknown as Statement;
    real.set(wrapped, statement);
    return wrapped;
  };
  return {
    prepare: (sql) => (/^\s*(UPDATE|INSERT)[^(]*sub_(subscriptions|provider_links)/i.test(sql) ? wrap(db.prepare(sql)) : db.prepare(sql)),
    batch: async (list) => {
      if (list.some((s) => real.has(s))) await hit();
      return db.batch(list.map((s) => real.get(s) ?? s));
    },
    exec: (sql) => db.exec(sql),
  };
}

beforeEach(async () => {
  await reset();
  await service.createPlan("year", "Year", 9000, "year", { deep_ai: true });
  await service.createPlan("proyear", "Pro, a year", 4900, "year", { deep_ai: true });
  await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws_a', 'a', 'olga')").run();
  await db
    .prepare("INSERT INTO \"user\" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('olga', 'o', 'olga@example.test', 1, ?, ?)")
    .bind(at(0), at(0))
    .run();
  await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES ('ws_a', 'olga', 'owner')").run();
});

describe("reads at the moment a plan ends, in an app that links nothing", () => {
  beforeEach(async () => {
    await service.createPlan("free", "Free", 0, "month", { exports: true });
    await service.subscribe("ws_a", "pro", 30);
  });

  it("all answer the plan that follows", async () => {
    const reads = await Promise.all([1, 2, 3, 4].map(() => serviceAt(31).getSubscription("ws_a")));
    expect(reads.map((sub) => sub.plan_id)).toEqual(["free", "free", "free", "free"]);
    await service.subscribe("ws_a", "pro", 30);
    expect(await Promise.all([1, 2, 3, 4].map(() => serviceAt(31).hasFeature("ws_a", "exports")))).toEqual([true, true, true, true]);
  });

  it("see a renewal that is confirmed between the read and the lapse", async () => {
    const renew = () => db.prepare("UPDATE sub_subscriptions SET current_period_end = ?").bind(at(61)).run();
    expect(await serviceAt(31, racing(renew)).hasFeature("ws_a", "deep_ai")).toBe(true);
  });

  it("see it too when other writers kept getting in first", async () => {
    let n = 0;
    const busy = () =>
      db
        .prepare("UPDATE sub_subscriptions SET current_period_end = ?")
        .bind(n++ < 6 ? at(30 - n / 100) : at(61))
        .run();
    expect(await serviceAt(31, racing(busy, 7)).hasFeature("ws_a", "deep_ai")).toBe(true);
  });
});

describe("a failure from before a change of terms", () => {
  it("stays cleared when it had been paid, and nobody is written to", async () => {
    await linkAs("year", 9000);
    await failed(app, -30, 335, { happened: -30 });
    await failed(app, -30, 335, { happened: -28 });
    await paid(app, -30, 335, { happened: -29, ...amount(9000) });
    await terms("pro", 4900);
    await paid(app, 0, 30);
    expect(await planOf()).toBe("pro/active");
    await paid(app, 30, 60, { happened: 30 });
    expect(await facts()).toMatchObject({ paid_plan_id: "pro", failed_period: null, failed_since: null, dunning_next_at: null });
    const box: string[] = [];
    const mailer = {
      send: async (_env: unknown, mail: { kind?: string }) => (
        box.push(mail.kind ?? ""),
        { status: "sent" as const, externalId: "m", delivered: true as const }
      ),
    };
    for (const day of [30, 60, 61, 62]) await sweepAt(day, { mailer });
    expect(box).toEqual([]);
  });

  it("is cleared by the first payment on the new terms when the old period was never paid", async () => {
    await linkAs("year", 9000);
    await paid(app, -366, -1, { happened: -366, ...amount(9000) });
    await failed(app, -1, 364, { happened: -1 });
    await terms("pro", 4900);
    await paid(app, 0, 30);
    expect(await planOf()).toBe("pro/active");
  });

  it("stays cleared when the provider tries the old invoice once more", async () => {
    await linkAs("year", 9000);
    await paid(app, -366, -1, { happened: -366, ...amount(9000) });
    await failed(app, -1, 364, { happened: -1 });
    await terms("pro", 4900);
    await paid(app, 0, 30);
    await failed(app, -1, 364, { happened: 2 });
    expect(await facts()).toMatchObject({ failed_period: null, dunning_next_at: null });
    expect(await planOf()).toBe("pro/active");
  });

  it("does not hide a failure on the new terms inside the year that was paid before", async () => {
    await linkAs("year", 9000);
    await paid(app, -10, 355, { happened: -10, ...amount(9000) });
    await terms("pro", 4900);
    await failed(app, 30, 60, { happened: 30 });
    await paid(app, 0, 30);
    expect(await planOf()).toBe("pro/past_due");
  });
});

describe("a cancel in the app, then a new payment on changed terms", () => {
  it.each([true, false])("gives what was paid for the same period (canceled at once: %s)", async (atOnce) => {
    await linkAs("basic", 900);
    await paid(app, 0, 30, { id: "evt_basic", ...amount(900) });
    await service.cancelSubscription("ws_a", atOnce);
    expect((await paid(app, 0, 30, { id: "evt_basic", ...amount(900) })).body.status).toBe("already_processed");
    expect(await planOf()).toBe(atOnce ? "basic/canceled" : "basic/active");
    await terms("pro", 4900);
    expect((await paid(app, 0, 30)).body.status).toBe("applied");
    expect(await service.getSubscription("ws_a")).toMatchObject({ plan_id: "pro", status: "active", cancel_at_period_end: false, grace_ends_at: at(33) });
    expect(await service.hasFeature("ws_a", "deep_ai")).toBe(true);
  });

  it("is not undone when a later payment reaches the period that was canceled", async () => {
    await linkAs("year", 9000);
    await paid(app, 0, 60, amount(9000));
    await service.cancelSubscription("ws_a", true);
    await terms("pro", 4900);
    await paid(app, 0, 30);
    expect(await planOf()).toBe("pro/active");
    await paid(app, 30, 60, { happened: 30 });
    expect(await planOf()).toBe("pro/active");
  });

  it.each([
    [true, "canceled", 1],
    [false, "active", 1],
  ])("covers a payment made before it that arrives after it (at once: %s)", async (atOnce, status) => {
    await linkAs("proyear", 4900);
    await paid(app, -20, 345, { happened: -20 });
    await terms("pro", 4900);
    await service.cancelSubscription("ws_a", atOnce);
    await paid(app, -1, 29, { happened: -1 });
    await paid(app, -1, 29, { happened: -1 }); // the same payment in another event
    expect(await row()).toMatchObject({ plan_id: "pro", status, current_period_end: at(29), cancel_at_period_end: atOnce ? 0 : 1, grace_ends_at: at(29) });
    await paid(app, 29, 59, { happened: 29 });
    expect(await row()).toMatchObject({ plan_id: "pro", status: "active", cancel_at_period_end: 0, grace_ends_at: at(62) });
  });
});

describe("a switch to the free plan before a linked subscription was paid", () => {
  it.each([
    [-0.05, "free/active", "canceled"],
    [0.01, "pro/active", "active"],
  ])("covers a payment made before it, and not one made after it (day %s)", async (happened, plan, second) => {
    await link();
    await service.subscribe("ws_a", "basic");
    await service.changePlan("ws_a", "free");
    await paid(app, 0, 30, { happened });
    if (second === "canceled") expect(await service.hasFeature("ws_a", "deep_ai")).toBe(false);
    else expect(await planOf()).toBe(plan);
    await paid(app, 30, 60, { happened: 30 });
    expect(await planOf()).toBe("pro/active");
  });
});

describe("a plan bought once beside a canceled subscription that is still paid for", () => {
  const gateway = {
    createOrder: async () => ({ providerRef: "ref", paymentSessionId: "ps" }),
    fetchOrder: () => Promise.reject(new Error("not expected")),
    verifyWebhook: async () => ({ kind: "invalid" }),
  } as unknown as PaymentGateway;
  const buy = async (planId: string) => {
    const init = { method: "POST", body: JSON.stringify({ planId }), headers: { "x-ws": "ws_a", "content-type": "application/json" } };
    const res = await appWith({ gateway }).request("/api/subscriptions/checkout", init, env);
    return [res.status, ((await res.json()) as { error?: { code: string } }).error?.code];
  };
  const REFUSED = [409, "PLAN_MANAGED_BY_PROVIDER"];

  it("is refused at the same price per month when it would end first, and sold when it would not", async () => {
    await service.createPlan("proyear", "Pro, a year", 12 * 4900, "year", { deep_ai: true }); // as much a month as pro
    await linkAs("proyear", 12 * 4900);
    await paid(app, 0, 365, amount(12 * 4900));
    await service.cancelSubscription("ws_a");
    expect(await buy("pro")).toEqual(REFUSED);
    expect(await buy("basic")).toEqual(REFUSED);
    expect(await count("sub_plan_orders", "status = 'pending'")).toBe(0);
    expect((await buy("proyear"))[0]).toBe(201); // the same plan: the period is added after the one that runs
    await service.createPlan("top", "Top", 9900, "month");
    expect((await buy("top"))[0]).toBe(201); // dearer: in force at once
  });

  it("is sold at the same price per month when it outlasts what is paid for", async () => {
    await service.createPlan("proyear", "Pro, a year", 12 * 4900, "year", { deep_ai: true }); // as much a month as pro
    await linkAs("proyear", 12 * 4900);
    await paid(app, -355, 10, amount(12 * 4900));
    await service.cancelSubscription("ws_a");
    expect((await buy("pro"))[0]).toBe(201);
    await buyOnce("pro", 4900);
    expect(await planOf()).toBe("pro/active");
  });
});

describe("plan credits for one period that was paid for two plans", () => {
  it.each(["basic", "pro"])("are granted once each, and the one that failed (%s) is tried again", async (broken) => {
    const granted: string[] = [];
    let down = true;
    const settings = {
      planCredits: "basic:1,pro:2",
      charger: {
        grant: async (_db: unknown, _ws: string, milli: number, key: string) => {
          if (down && key.startsWith(`plan-credits:${broken}:`)) return { ok: false as const, code: "WALLET_NOT_FOUND" };
          const duplicate = granted.includes(`${milli} ${key}`);
          if (!duplicate) granted.push(`${milli} ${key}`);
          return { ok: true as const, duplicate };
        },
      },
    } as unknown as PlanCreditsConfig;
    const paying = appWith(settings);
    await linkAs("basic", 900, { graceDays: 3, credits: settings });
    await paid(paying, 0, 30, amount(900));
    await terms("pro", 4900);
    await paid(paying, 0, 30);
    expect(granted).toHaveLength(1);
    down = false;
    for (const hours of [2, 4]) await runPlanCreditSweep({ controller: { scheduledTime: Date.now() + hours * 3_600_000 }, env: { DB: db }, options: settings });
    expect(granted.map((g) => g.split(" ")[0]).sort()).toEqual(["1000", "2000"]);
    expect(await count("sub_plan_orders", "refilled = 0")).toBe(0);
  });
});

it("records and credits a payment for the plan it was applied to, when the terms change at that moment", async () => {
  await linkAs("proyear", 4900);
  let looked = false;
  const changing: D1Like = {
    prepare: (sql) => {
      const statement = db.prepare(sql);
      if (looked || !sql.includes("FROM sub_provider_events WHERE event_id")) return statement;
      looked = true;
      return {
        bind: (...binds: never[]) => ({ first: async () => (await terms("pro", 4900), statement.bind(...binds).first()) }),
      } as unknown as typeof statement;
    },
    batch: (list) => db.batch(list),
    exec: (sql) => db.exec(sql),
  };
  const event = {
    eventId: "evt_t",
    type: "paid" as const,
    occurredAt: at(0),
    subscriptionId: "sub_a",
    customerId: "cus_a",
    amountMinor: 4900,
    currency: "INR",
  };
  await applySubscriptionEvent(changing, { ...event, period: { start: at(0), end: at(30) } }, OPTIONS);
  expect(await facts()).toMatchObject({ paid_plan_id: "pro" });
  expect(await count("sub_plan_orders", "plan_id = 'pro'")).toBe(1);
});

describe("a cancel that meets another write", () => {
  it.each([true, false])("cancels the plan paid once, not the linked plan that was paid meanwhile (at once: %s)", async (atOnce) => {
    await link();
    await buyOnce("basic", 900);
    expect(await new PlanService(racing(() => paid(app, 0, 60))).cancelSubscription("ws_a", atOnce)).toBe(true);
    expect(await row()).toMatchObject({
      plan_id: "pro",
      status: "active",
      cancel_at_period_end: 0,
      ...(atOnce ? { base_plan_id: null } : { base_plan_id: "basic", base_cancel_at_period_end: 1 }),
    });
    expect(await facts()).toMatchObject({ stopped_period: null });
  });

  it.each([true, false])("leaves another plan alone that was bought meanwhile, and says that nothing was canceled (at once: %s)", async (atOnce) => {
    await service.subscribe("ws_a", "basic");
    expect(await new PlanService(racing(() => buyOnce("pro", 4900))).cancelSubscription("ws_a", atOnce)).toBe(false);
    expect(await row()).toMatchObject({ plan_id: "pro", status: "active", cancel_at_period_end: 0 });
  });

  it("leaves the same subscription alone when it was paid for another plan meanwhile", async () => {
    await linkAs("basic", 900);
    await paid(app, 0, 30, amount(900));
    await terms("pro", 4900);
    expect(await new PlanService(racing(() => paid(app, 0, 30))).cancelSubscription("ws_a", true)).toBe(false);
    expect(await planOf()).toBe("pro/active");
  });

  it.each([true, false])("is stored however often another write is first (at once: %s)", async (atOnce) => {
    await link();
    await paid(app, 0, 30);
    const touch = () => db.prepare("UPDATE sub_provider_links SET revision = revision + 1").run();
    expect(await new PlanService(racing(touch, 8)).cancelSubscription("ws_a", atOnce)).toBe(true);
    expect(await row()).toMatchObject({ status: atOnce ? "canceled" : "active", cancel_at_period_end: atOnce ? 0 : 1 });
  });

  it("is never reported as done when it could not be stored", async () => {
    await link();
    await paid(app, 0, 30);
    const touch = () => db.prepare("UPDATE sub_provider_links SET revision = revision + 1").run();
    await expect(new PlanService(racing(touch, 1000)).cancelSubscription("ws_a", true)).rejects.toThrow("try again");
    expect(await planOf()).toBe("pro/active");
    expect(await facts()).toMatchObject({ stopped_period: null });
  });

  it("puts a linked plan that is paid for in force in the same write", async () => {
    await linkAs("basic", 900);
    await paid(app, 0, 30, amount(900));
    await service.subscribe("ws_a", "pro");
    await service.cancelSubscription("ws_a", true);
    expect(await row()).toMatchObject({ plan_id: "basic", status: "active", provider_subscription_id: "sub_a" });
  });

  it("answers false when the workspace has no plan row", async () => {
    expect(await service.cancelSubscription("ws_none", true)).toBe(false);
  });
});
