// Story 14.11: a workspace with several linked subscriptions and a plan paid once. The plan follows from the facts alone:
// in any order, a payer is never locked out, access never outlives what was paid plus the grace period, and nobody who has
// paid is asked for money.
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { D1Like, PaymentGateway, PermissionResolver, SubscriptionEvent, TransactionalEmail } from "@tangebricks/sdk";
import {
  PlanService,
  applySubscriptionEvent,
  changeLinkedTerms,
  checkEntitlement,
  confirmPlanOrder,
  linkCovers,
  linkProviderSubscription,
  listUnappliedPayments,
  planLookup,
  runPlanCreditSweep,
  settleUnappliedPayment,
} from "../src/index.ts";
import type { PlanAuditRecorder } from "../src/index.ts";
import { TERMS, appWith, at, count, db, deliver, failed, link, paid, planOf, reset, sweepAt } from "./support/billing.ts";

const app = appWith();
const OPTIONS = { graceDays: 3, credits: {} };
const NOW = Date.parse(at(0));
const box: string[] = [];
const mailer = {
  send: async (_env: unknown, mail: TransactionalEmail) => {
    box.push(mail.kind ?? "");
    return { status: "sent" as const, externalId: "m", delivered: true as const };
  },
};
const sweep = (days: number) => sweepAt(days, { mailer });
const customer = { customerId: "cus_a" };
/** A second subscription of ws_a, for the same customer. */
const linkSecond = (planId = "pro", amountMinor = 4900) =>
  linkProviderSubscription(db, "ws_a", { ...TERMS, planId, amountMinor, subscriptionId: "sub_new", customerId: "cus_a" }, OPTIONS);
const linkBasic = () =>
  linkProviderSubscription(db, "ws_a", { ...TERMS, planId: "basic", amountMinor: 900, subscriptionId: "sub_a", customerId: "cus_a" }, OPTIONS);
const planAt = async (days: number, ws = "ws_a") => (await new PlanService(db, "free", {}, () => Date.parse(at(days))).getSubscription(ws)).plan_id;
const current = async () =>
  (await (await app.request("/api/subscriptions/current", { headers: { "x-ws": "ws_a" } }, env)).json()) as {
    unapplied_payment?: { reason: string };
    paid_not_in_force?: Array<{ plan_id: string }>;
  };
const cancel = (sub = "a") => deliver(app, "canceled", 0, 0, { sub, event: customer });

/** A plan paid once by ws_a, confirmed by a stand-in provider. */
async function buyOnce(planId: string, amountMinor: number): Promise<void> {
  await db
    .prepare(
      "INSERT INTO sub_plan_orders (order_id, workspace_id, user_id, plan_id, amount_minor, currency, created_at) VALUES ('plan_x', 'ws_a', 'u', ?, ?, 'INR', ?)",
    )
    .bind(planId, amountMinor, at(0))
    .run();
  const gateway = { fetchOrder: async (orderId: string) => ({ orderId, status: "PAID", amountMinor, currency: "INR", customerId: "u" }) };
  expect((await confirmPlanOrder(db, gateway as unknown as PaymentGateway, "plan_x", { credits: {} })).status).toBe("applied");
}

beforeEach(async () => {
  await reset();
  box.length = 0;
  await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES ('ws_a', 'a', 'olga')").run();
  await db
    .prepare("INSERT INTO \"user\" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('olga', 'o', 'olga@example.test', 1, ?, ?)")
    .bind(at(0), at(0))
    .run();
  await db.prepare("INSERT INTO mw_members (workspace_id, user_id, role) VALUES ('ws_a', 'olga', 'owner')").run();
});

describe("several linked subscriptions", () => {
  it("restores the plan and stops the emails when a new subscription is paid during the grace period", async () => {
    await link();
    await paid(app, -30, 0);
    await failed(app, 0, 30);
    await sweep(0);
    await linkSecond();
    await paid(app, 0, 30, { sub: "new", event: customer });
    expect(await planOf()).toBe("pro/active");
    for (const day of [1.6, 2.1, 3.1]) await sweep(day);
    expect(box).toEqual(["billing-payment-failed"]);
  });

  it("applies an upgrade by a second subscription, and goes back to the first when that one ends", async () => {
    await linkBasic();
    await paid(app, -1, 364, { event: { amountMinor: 900 } });
    await linkSecond();
    expect((await paid(app, 0, 30, { sub: "new", event: customer })).body.status).toBe("applied");
    expect(await planOf()).toBe("pro/active");
    expect((await current()).paid_not_in_force).toMatchObject([{ plan_id: "basic" }]);
    expect((await listUnappliedPayments(db)).paid_not_in_force).toMatchObject([{ workspace_id: "ws_a", plan_id: "basic" }]);
    await cancel("new");
    expect(await planOf()).toBe("pro/active");
    expect(await planAt(30)).toBe("basic");
  });

  it("goes back to a cheaper paid plan as soon as the renewal of the other is unpaid, and writes nothing", async () => {
    await linkBasic();
    await linkSecond();
    await paid(app, -1, 60, { event: { amountMinor: 900 } });
    await paid(app, -30, 0.5, { sub: "new", event: customer });
    await failed(app, 0.5, 30, { sub: "new", event: customer });
    expect(await planOf()).toBe("pro/past_due"); // the period that was paid still runs
    for (const day of [0, 0.6, 2.6, 3.6]) await sweep(day);
    expect(await planAt(0.6)).toBe("basic");
    expect(box).toEqual([]);
  });

  it("starts the emails when the plan that covered an unpaid one ends", async () => {
    await linkBasic();
    await linkSecond();
    await paid(app, -29, 1, { event: { amountMinor: 900 } });
    await cancel();
    await paid(app, -30, 0, { sub: "new", event: customer });
    await failed(app, 0, 30, { sub: "new", event: customer });
    await sweep(0.5);
    expect(box).toEqual([]);
    await sweep(1);
    await sweep(3);
    expect(box).toEqual(["billing-payment-failed", "billing-plan-ended"]);
  });

  it("writes one plan-ended email when two unpaid plans end together", async () => {
    await linkBasic();
    await linkSecond();
    await paid(app, -30, 0, { event: { amountMinor: 900 } });
    await paid(app, -30, 0, { sub: "new", event: customer });
    await failed(app, 0, 30);
    await failed(app, 0, 30, { sub: "new", event: customer });
    for (const day of [0, 0.1, 3, 3.1, 3.2]) await sweep(day);
    expect(box).toEqual(["billing-payment-failed", "billing-plan-ended"]);
  });

  it("refuses to sell a plan once that a linked subscription already pays for", async () => {
    await link();
    await paid(app, -1, 29);
    const buy = (planId: string) =>
      app.request(
        "/api/subscriptions/checkout",
        {
          method: "POST",
          body: JSON.stringify({ planId }),
          headers: { "x-ws": "ws_a", "content-type": "application/json" },
        },
        env,
      );
    const refused = await buy("basic");
    expect([refused.status, ((await refused.json()) as { error: { code: string } }).error.code]).toEqual([409, "PLAN_MANAGED_BY_PROVIDER"]);
    expect(await count("sub_plan_orders", "status = 'pending'")).toBe(0);
  });
});

describe("a failed charge", () => {
  it("is cleared only by a payment that reaches its period, whatever arrives first", async () => {
    await link();
    await link("ws_b", "b");
    for (const [from, to] of [
      [-60, -30],
      [-30, 0],
    ] as const)
      await paid(app, from, to);
    await failed(app, 0, 30);
    await paid(app, -60, -30, { sub: "b" });
    await failed(app, 0, 30, { sub: "b" });
    await paid(app, -30, 0, { sub: "b", happened: -30 });
    expect([await planOf(), await planOf("ws_b")]).toEqual(["pro/past_due", "pro/past_due"]);
    await paid(app, 0, 30, { sub: "b" });
    expect(await planOf("ws_b")).toBe("pro/active");
  });

  it("that arrives after the plan ended still says why, and is written about once (no grace period)", async () => {
    const strict = appWith({ pastDueGraceDays: 0 });
    await link();
    await paid(strict, -30, -0.01);
    expect(await planOf()).toBe("free/active");
    await failed(strict, -0.01, 30);
    expect(await checkEntitlement(db, "ws_a", { feature: "deep_ai" })).toMatchObject({ reason: "payment_overdue" });
    await sweep(0);
    await sweep(0.1);
    expect(box).toEqual(["billing-plan-ended"]);
  });
});

describe("a payment that was refused", () => {
  const audits: string[] = [];
  const auditRecorder = {
    record: async (_db: unknown, ws: string, entry: { action: string }) => void audits.push(`${ws} ${entry.action}`),
  } as unknown as PlanAuditRecorder;
  const credits = { auditRecorder };
  beforeEach(() => void (audits.length = 0));

  it("is applied when it is sent again after the linked terms were put right", async () => {
    await link();
    const event = { id: "evt_r", event: { amountMinor: 5782 } };
    await paid(app, -1, 29, event);
    const terms = { planId: "pro", amountMinor: 5782, currency: "inr" };
    expect(await changeLinkedTerms(db, "ws_b", "sub_a", terms, { credits })).toBe(false);
    expect(await changeLinkedTerms(db, "ws_a", "sub_a", terms, { credits })).toBe(true);
    expect(await planOf()).toBe("free/active"); // terms are not a payment
    expect((await paid(app, -1, 29, event)).body.status).toBe("applied");
    expect(await planOf()).toBe("pro/active");
    expect((await paid(app, -1, 29, event)).body.status).toBe("already_processed");
    expect((await listUnappliedPayments(db)).payments).toEqual([]);
    expect(audits).toEqual(["ws_a subscription.provider_terms_changed"]);
  });

  it("does not give a dearer plan for terms that were changed and not paid", async () => {
    await linkBasic();
    await paid(app, -1, 29, { event: { amountMinor: 900 } });
    await changeLinkedTerms(db, "ws_a", "sub_a", TERMS, { credits });
    await failed(app, 29, 59);
    expect(await planAt(1)).toBe("basic");
    await paid(app, 29, 59);
    expect(await planAt(1)).toBe("pro");
  });

  it("puts a dearer plan in force when it is paid for a shorter period than the plan it replaced", async () => {
    await linkBasic();
    await paid(app, -10, 355, { event: { amountMinor: 900 } });
    await changeLinkedTerms(db, "ws_a", "sub_a", TERMS, { credits });
    expect((await paid(app, -40, -10)).body.status).toBe("recorded"); // a period that is over replaces nothing
    expect(await planOf()).toBe("basic/active");
    expect((await paid(app, -1, 29)).body.status).toBe("applied");
    expect(await planOf()).toBe("pro/active");
    await failed(app, 29, 59);
    expect(await planOf()).toBe("pro/past_due");
  });

  it("stays on the operator's list after the next renewal, until it is settled, and is never applied after that", async () => {
    await link();
    await paid(app, -30, 0, { happened: -30 });
    await paid(app, -10, 0, { id: "evt_x", happened: -10, event: { amountMinor: 1500, period: undefined } });
    await paid(app, 0, 30);
    expect(await current()).not.toHaveProperty("unapplied_payment");
    expect((await listUnappliedPayments(db)).payments).toMatchObject([{ event_id: "evt_x", amount_minor: 1500 }]);
    expect(await settleUnappliedPayment(db, "ws_b", "evt_x", { credits })).toBe(false);
    expect(await settleUnappliedPayment(db, "ws_a", "evt_x", { credits })).toBe(true);
    expect(await settleUnappliedPayment(db, "ws_a", "evt_x", { credits })).toBe(false);
    expect((await listUnappliedPayments(db)).payments).toEqual([]);
    expect((await paid(app, 30, 60, { id: "evt_x" })).body.status).toBe("already_processed");
    expect(audits).toEqual(["ws_a subscription.provider_payment_settled"]);
  });

  it("does not silence the emails or the reason of another subscription", async () => {
    await link();
    await paid(app, -60, -30, { happened: -60, event: { amountMinor: 5782 } });
    await cancel();
    await linkSecond();
    await paid(app, -30, 0, { sub: "new", event: customer });
    await failed(app, 0, 30, { sub: "new", event: customer });
    for (const day of [0, 1.6, 2.1, 3.1]) await sweep(day);
    expect(box).toHaveLength(4);
    expect(await current()).not.toHaveProperty("unapplied_payment");
    expect(await checkEntitlement(db, "ws_a", { feature: "deep_ai" })).toMatchObject({ reason: "payment_overdue" });
  });

  it("in the second the paid period ends, with no period given, still concerns the renewal", async () => {
    await link();
    await paid(app, -30, 0);
    await paid(app, 0, 30, { happened: 0, event: { period: undefined } });
    await failed(app, 0, 30);
    await sweep(0);
    expect((await current()).unapplied_payment).toMatchObject({ reason: "period" });
    expect(box).toEqual([]);
  });
});

describe("linking and canceling", () => {
  it.each([
    ["a member", 29],
    ["the provider", 364],
  ])("adds a period bought once after what %s canceled and is still paid for", async (who, until) => {
    await link();
    await paid(app, -1, until);
    if (who === "a member") await new PlanService(db).cancelSubscription("ws_a");
    else await cancel();
    await buyOnce("pro", 4900);
    expect([await planOf(), await planAt(until + 20), await planAt(until + 32)]).toEqual(["pro/active", "pro", "free"]);
  });

  it("sells no cheaper plan underneath a canceled one that is still paid for", async () => {
    await link();
    await paid(app, -1, 29);
    await cancel();
    const covers = (id: string, price_cents: number) => linkCovers(db, "ws_a", { id, price_cents, billing_interval: "month" });
    expect([await covers("basic", 900), await covers("pro", 4900)]).toEqual([true, false]);
  });

  it("goes back to a linked plan that is paid for when a plan the app granted ends", async () => {
    await linkBasic();
    await paid(app, -1, 364, { event: { amountMinor: 900 } });
    expect((await new PlanService(db).subscribe("ws_a", "pro", 30)).plan_id).toBe("pro");
    expect(await planAt(31)).toBe("basic");
  });

  it("puts a dearer linked plan in force when the plan beside it is moved down", async () => {
    await new PlanService(db).createPlan("mini", "Mini", 100, "month");
    await linkBasic();
    await paid(app, -1, 29, { event: { amountMinor: 900 } });
    await new PlanService(db).subscribe("ws_a", "pro");
    expect(await new PlanService(db).changePlan("ws_a", "mini")).toMatchObject({ ok: true, subscription: { plan_id: "basic" } });
  });

  it.each(["free", "basic"])("never overwrites a payment that lands during a switch to %s", async (target) => {
    await link();
    if (target === "basic") await new PlanService(db).subscribe("ws_a", "pro");
    else await paid(app, -31, -1);
    let landed = false;
    const racing: D1Like = {
      prepare: (sql) => {
        const statement = db.prepare(sql);
        if (landed || !sql.startsWith("INSERT INTO sub_subscriptions")) return statement;
        return { bind: (...binds: never[]) => statement.bind(...binds) } as typeof statement;
      },
      batch: async (list) => (await land(), db.batch(list)),
      exec: (sql) => db.exec(sql),
    };
    const land = async () => {
      if (landed) return;
      landed = true;
      await paid(app, -1, 29);
    };
    if (target === "basic") {
      const prepare = racing.prepare;
      racing.prepare = (sql) => {
        if (landed || !sql.startsWith("INSERT INTO sub_subscriptions")) return prepare(sql);
        return {
          bind: (...binds: never[]) => ({
            run: async () => (
              await land(),
              db
                .prepare(sql)
                .bind(...binds)
                .run()
            ),
          }),
        } as unknown as ReturnType<typeof prepare>;
      };
    }
    await new PlanService(racing).changePlan("ws_a", target);
    expect(landed).toBe(true);
    // The free plan is what was asked for, and is recorded on the link; a cheaper paid one gives way to the linked plan.
    expect(await planOf()).toBe(target === "free" ? "free/active" : "pro/active");
    expect(await count("sub_provider_links", "stopped_period = paid_through")).toBe(target === "free" ? 1 : 0);
  });

  it("still says that an unpaid plan ended when a canceled one ran beside it", async () => {
    await linkBasic();
    await linkSecond();
    await paid(app, -29.5, 0.5, { event: { amountMinor: 900 } });
    await paid(app, -30, 0, { sub: "new", event: customer });
    await planAt(0);
    await db.prepare("UPDATE sub_subscriptions SET provider_subscription_id = 'sub_a', plan_id = 'basic'").run();
    await new PlanService(db).cancelSubscription("ws_a");
    await failed(app, 0, 30, { sub: "new", event: customer });
    for (const day of [0.6, 3.1]) await sweep(day);
    expect(box.at(-1)).toBe("billing-plan-ended");
  });

  it("needs the settings of the routes, so an early payment's credits are not lost", async () => {
    await expect(
      (linkProviderSubscription as (...args: unknown[]) => Promise<boolean>)(db, "ws_a", { ...TERMS, subscriptionId: "s", customerId: "c" }),
    ).rejects.toThrow(TypeError);
    const grants: string[] = [];
    const credits = {
      planCredits: "pro:100",
      charger: { grant: async (_db: unknown, _ws: string, _milli: number, key: string) => (grants.push(key), { ok: true as const, duplicate: false }) },
    };
    await paid(app, -1, 29);
    await link("ws_a", "a", { graceDays: 3, credits });
    await runPlanCreditSweep({ controller: { scheduledTime: Date.now() + 7_200_000 }, env: { DB: db }, options: credits });
    expect(grants).toHaveLength(1);
  });

  it("keeps a plan canceled here until its end, and gives it back in full when the provider renews it", async () => {
    await link();
    await paid(app, -29, 1);
    await new PlanService(db).cancelSubscription("ws_a");
    await failed(app, 1, 31);
    expect(await planOf()).toBe("pro/active");
    await paid(app, 1, 31);
    expect(await new PlanService(db).isPaid("ws_a")).toBe(true);
    expect((await new PlanService(db).getSubscription("ws_a")).cancel_at_period_end).toBe(false);
  });

  it("stays on the free plan a member chose, whatever arrives for the paid period", async () => {
    await link();
    await paid(app, -1, 29);
    await new PlanService(db).changePlan("ws_a", "free");
    await failed(app, 29, 59);
    await paid(app, -31, -1);
    expect(await planOf()).toBe("free/active");
    await paid(app, 29, 59);
    expect(await planOf()).toBe("pro/active");
  });
});

it("keeps one run of the email schedule well under the 1,000 statements D1 allows", async () => {
  for (let w = 0; w < 10; w += 1) {
    await db.prepare("INSERT INTO mw_workspaces (id, name, owner_id) VALUES (?, 'b', 'olga')").bind(`big${w}`).run();
    const people = "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 100)";
    await db
      .prepare(
        `${people} INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) SELECT ?1 || i, 'n', ?1 || i || '@example.test', 1, ?2, ?2 FROM c`,
      )
      .bind(`u${w}_`, at(0))
      .run();
    await db.prepare(`${people} INSERT INTO mw_members (workspace_id, user_id, role) SELECT ?, ? || i, 'member' FROM c`).bind(`big${w}`, `u${w}_`).run();
    await link(`big${w}`, `big${w}`);
    await paid(app, -30, 0, { sub: `big${w}` });
    await failed(app, 0, 30, { sub: `big${w}` });
  }
  let statements = 0;
  const counting = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => ((statements += key === "prepare" ? 1 : 0), Reflect.apply(value, target, args) as unknown);
    },
  }) as D1Like;
  // Three reads for each member, as a role brick makes; one member in fifty may manage billing.
  const permissions = (used: D1Like) =>
    (async ({ ctx }: { ctx: { userId: string } }) => {
      for (let i = 0; i < 3; i += 1) await used.prepare("SELECT 1").first();
      return /_(50|99)$/.test(ctx.userId);
    }) as unknown as PermissionResolver;
  const seen: number[] = [];
  for (let run = 0; run < 8; run += 1) {
    statements = 0;
    await sweepAt(run / 100, { mailer, permissions }, counting);
    seen.push(statements);
  }
  expect(Math.max(...seen)).toBeLessThan(800);
  expect(box).toHaveLength(20); // everybody was reached, over several runs
});

describe("random orders", () => {
  // A small generator with a fixed seed (mulberry32), so a failure can be repeated.
  let seed = 14_110_001;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const pick = (n: number) => Math.floor(random() * n);
  const shuffled = <T>(list: T[]): T[] => {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = pick(i + 1);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  };
  type Step = "once" | { sub: "low" | "high"; type: SubscriptionEvent["type"]; from: number; to: number; happened: number };
  const paidFor = (sub: "low" | "high", from: number, to: number): Step => ({ sub, type: "paid", from, to, happened: from });
  const unpaid = (sub: "low" | "high", from: number, to: number, late = 0): Step => ({ sub, type: "payment_failed", from, to, happened: from + late });
  const ended = (sub: "low" | "high", happened: number): Step => ({ sub, type: "canceled", from: 0, to: 0, happened });
  const ALL: Step[] = [
    paidFor("low", -32, -2),
    unpaid("low", -2, 28),
    unpaid("low", -2, 28, 1),
    paidFor("low", -2, 28),
    unpaid("low", 28, 58),
    ended("low", 5),
    paidFor("high", -50, -20),
    paidFor("high", -20, 10),
    unpaid("high", 10, 40),
    unpaid("high", 10, 40, 2),
    paidFor("high", 10, 40),
    ended("high", 6),
    "once",
  ];
  const PRICE = { low: 900, high: 4900 };
  const DAYS = [0, 0.9, 1.1, 9.9, 10.1, 12.9, 13.1, 27.9, 28.1, 30.9, 32, 39.9, 40.1, 42.9, 43.1, 60];

  it("lead to one end state, access for exactly what was paid plus the grace period, and credits once per paid period", async () => {
    await new PlanService(db).createPlan("middle", "Middle", 2000, "month");
    let ws = 0;
    for (let round = 0; round < 25; round += 1) {
      const events = round === 0 ? ALL : ALL.filter(() => random() < 0.6);
      const outcomes = new Set<string>();
      for (let run = 0; run < 6; run += 1) {
        const id = `r${ws++}`;
        const keys: string[] = [];
        const credits = {
          planCredits: "basic:1,middle:1,pro:1",
          charger: {
            grant: async (_db: unknown, _ws: string, _milli: number, key: string) => {
              const duplicate = keys.includes(key);
              if (!duplicate) keys.push(key);
              return { ok: true as const, duplicate };
            },
          },
        };
        const options = { graceDays: 3, credits, nowMs: NOW };
        for (const sub of ["low", "high"] as const)
          await linkProviderSubscription(
            db,
            id,
            { subscriptionId: `${sub}_${id}`, customerId: `cus_${id}`, planId: sub === "low" ? "basic" : "pro", amountMinor: PRICE[sub], currency: "INR" },
            options,
          );
        await db
          .prepare(
            "INSERT INTO sub_plan_orders (order_id, workspace_id, user_id, plan_id, amount_minor, currency, created_at) VALUES (?, ?, 'u', 'middle', 2000, 'INR', ?)",
          )
          .bind(`plan_${id}`, id, at(0))
          .run();
        const gateway = {
          fetchOrder: async (orderId: string) => ({ orderId, status: "PAID", amountMinor: 2000, currency: "INR", customerId: "u" }),
        } as unknown as PaymentGateway;
        const deliveries = shuffled([...events, ...events.filter(() => random() < 0.4)]);
        const order = `round ${round}, run ${run}: ${JSON.stringify(deliveries)}`;
        for (const step of deliveries) {
          if (step === "once") {
            await confirmPlanOrder(db, gateway, `plan_${id}`, { credits, nowMs: NOW });
            continue;
          }
          await applySubscriptionEvent(
            db,
            {
              eventId: `${id}_${ALL.indexOf(step)}`,
              type: step.type,
              occurredAt: at(step.happened),
              subscriptionId: `${step.sub}_${id}`,
              customerId: `cus_${id}`,
              ...(step.type === "canceled" ? {} : { period: { start: at(step.from), end: at(step.to) } }),
              ...(step.type === "paid" ? { amountMinor: PRICE[step.sub], currency: "INR" } : {}),
            },
            options,
          );
        }

        const facts = await db
          .prepare(
            "SELECT plan_id, paid_plan_id, paid_through, access_ends_at, canceled_at, failed_period, failed_since, dunning_next_at FROM sub_provider_links WHERE workspace_id = ? ORDER BY plan_id",
          )
          .bind(id)
          .all();
        // What was paid, and until when that gives access, worked out here from the events alone.
        const oneOff = events.includes("once")
          ? (await db
              .prepare("SELECT COALESCE(base_period_end, current_period_end) AS e FROM sub_subscriptions WHERE workspace_id = ?")
              .bind(id)
              .first<{ e: string }>())!.e
          : null;
        const month = new Date(NOW);
        month.setUTCMonth(month.getUTCMonth() + 1);
        const ends: number[] = oneOff ? [Math.min(Date.parse(at(31)), month.getTime())] : [];
        const paidEnds: number[] = [...ends];
        for (const sub of ["low", "high"] as const) {
          const own = events.filter((e) => e !== "once").filter((e) => e.sub === sub);
          const last = Math.max(...own.filter((e) => e.type === "paid").map((e) => e.to));
          if (!Number.isFinite(last)) continue;
          paidEnds.push(Date.parse(at(last)));
          ends.push(Date.parse(at(last + (own.some((e) => e.type === "canceled") ? 0 : 3))));
        }
        const seen: string[] = [];
        for (const day of DAYS) {
          const time = Date.parse(at(day));
          const sub = await new PlanService(db, "free", credits, () => time).getSubscription(id);
          const access = sub.plan!.price_cents > 0 && sub.status !== "canceled";
          if (paidEnds.some((end) => end > time)) expect(access, `${order}: paid, day ${day}`).toBe(true);
          expect(access, `${order}: day ${day}`).toBe(ends.some((end) => end > time));
          seen.push(`${sub.plan_id}/${sub.status}/${sub.plan_id === "free" ? "" : sub.current_period_end}/${sub.past_due_since ?? ""}`);
        }
        const periods = new Set(events.map((e) => (e === "once" ? "once" : e.type === "paid" ? `${e.sub} ${e.to}` : "")).filter(Boolean));
        expect(new Set(keys).size, `${order}: credits`).toBe(periods.size);
        outcomes.add(JSON.stringify([facts.results, seen, keys.length]));
      }
      expect([...outcomes], `round ${round}`).toHaveLength(1);
    }
    expect(await planLookup.currentPlanId(db, "ws_none")).toBeNull();
  }, 120_000);
});
