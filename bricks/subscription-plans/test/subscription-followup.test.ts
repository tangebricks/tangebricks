// Story 14.12: what happens when the provider's word did not arrive: no second charge, no lock-in, no false success. The
// provider is a stand-in written from Stripe's documentation, not recorded.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentGateway, SubscriptionGateway, SubscriptionStartNotice, SubscriptionStartState } from "@tangebricks/sdk";
import {
  PlanService,
  closeSubscriptionStart,
  confirmPlanOrder,
  endProviderSubscription,
  listUnappliedPayments,
  runSubscriptionStartSweep,
  subscriptionDeletionGuard,
} from "../src/index.ts";
import type { PlanRouteOptions, StartSweepOptions } from "../src/index.ts";
import { appWith, at, count, db, deliver, link, paid, planOf, reset } from "./support/billing.ts";
import { changesNothing } from "./support/provider.ts";

type Fault = "unreachable" | "bad_key" | "no_such_page" | null;
let fault: Fault;
let session: SubscriptionStartState | null;
/** Subscriptions that ended at the provider, and the customers it does not have. */
let ended: Map<string, string | null>;
let gone: Set<string>;
let asked: string[];
let orders: number;
let during: (() => Promise<unknown>) | null;
let notice: SubscriptionStartNotice | null;
const error = (more: object) => Object.assign(new Error("PROVIDER_ERROR"), { code: "PROVIDER_ERROR", ...more });
const check = () => {
  if (fault === "unreachable") throw error({});
  if (fault === "bad_key") throw error({ refused: true, unknown: null });
};

const subscriptions: SubscriptionGateway = {
  createCustomer: async ({ workspaceId, replaces }) => ({ customerId: replaces ? `cus_${workspaceId}_new` : `cus_${workspaceId}` }),
  startSubscription: async (input) => {
    check();
    if (gone.has(input.customerId)) throw error({ refused: true, unknown: "customer" });
    session = { sessionId: `cs_${input.startId}`, status: "open", url: "https://pay.example/1", subscriptionId: null, customerId: input.customerId };
    return session;
  },
  fetchStart: async (id) => {
    asked.push(id);
    check();
    if (fault === "no_such_page" || session?.sessionId !== id) throw error({ refused: true, unknown: "asked" });
    return session;
  },
  fetchSubscription: async (id) => {
    asked.push(id);
    check();
    const customer = (await db
      .prepare("SELECT customer_id FROM sub_provider_links WHERE provider_subscription_id = ?")
      .bind(id)
      .first<{ customer_id: string }>())!;
    return { subscriptionId: id, customerId: customer.customer_id, ended: ended.has(id), endedAt: ended.get(id) ?? null, endsAt: null, renews: !ended.has(id) };
  },
  ...changesNothing,
};
const gateway = {
  createOrder: async () => {
    orders += 1;
    const hook = during;
    during = null;
    await hook?.();
    return { providerRef: "ref", paymentSessionId: "ps" };
  },
  fetchOrder: async (orderId: string) => ({ orderId, status: "PAID", amountMinor: 50_000, currency: "INR", customerId: "u_owner" }),
  verifyWebhook: async () => ({ kind: "ignored" }),
  verifySubscriptionWebhook: async () => (notice ? { kind: "start", notice } : { kind: "invalid" }),
  subscriptions,
} as unknown as PaymentGateway;
const ON: Partial<PlanRouteOptions> = { gateway, recurringSubscriptions: true, paymentEnvironment: "sandbox", publicOrigin: "https://app.example" };
const OFF = { recurringSubscriptions: false };
const events = appWith();
const OPTIONS = { graceDays: 3, credits: {} };

async function post(path: string, body: object = {}, options: Partial<PlanRouteOptions> = {}) {
  const headers = { "x-ws": "ws_a", "x-role": "owner", "content-type": "application/json" };
  const res = await appWith({ ...ON, ...options }).request(`https://app.example/api${path}`, { method: "POST", body: JSON.stringify(body), headers }, env);
  const json = (await res.json()) as { error?: { code: string; message: string }; success?: boolean; status?: string };
  return { status: res.status, code: json.error?.code, json };
}
const start = (planId = "pro", options = {}) => post("/subscriptions/start", { planId }, options);
const buy = (planId = "life", options = {}) => post("/subscriptions/checkout", { planId }, options);
const cancel = (options = {}) => post("/subscriptions/cancel", {}, options);
const toFree = (options = {}) => post("/subscriptions/change", { planId: "free" }, options);
const firstPayment = { event: { customerId: "cus_ws_a" } };
/** The customer completes the page; nothing is delivered yet. */
const complete = () => Object.assign(session!, { status: "complete", url: null, subscriptionId: "sub_a" });
const deliverNotice = async () => {
  const row = (await db.prepare("SELECT start_id, provider_session_id FROM sub_subscription_starts LIMIT 1").first<Record<string, string>>())!;
  notice = { type: "completed", startId: row.start_id!, sessionId: row.provider_session_id!, subscriptionId: "sub_a", customerId: "cus_ws_a", live: false };
  return (await post("/plans/webhook")).json.status;
};
/** The page's time ended this many days ago. */
const ago = (days: number) => db.prepare("UPDATE sub_subscription_starts SET expires_at = ?, check_at = ?").bind(at(-days), at(-days)).run();
const subscribed = async () => {
  await start();
  complete();
  await deliverNotice();
};
const refusal = async () => (await subscriptionDeletionGuard.refusal(db, "ws_a"))?.code;
const startNow = async () =>
  (await db.prepare("SELECT status || COALESCE('/' || closed_reason, '') AS s FROM sub_subscription_starts ORDER BY created_at LIMIT 1").first<{ s: string }>())
    ?.s;
const sweep = (options: StartSweepOptions = {}) =>
  runSubscriptionStartSweep({ env: { DB: db }, options: { recurringSubscriptions: true, gateway, ...options } });

beforeEach(async () => {
  await reset();
  fault = null;
  session = null;
  ended = new Map();
  gone = new Set();
  asked = [];
  orders = 0;
  during = null;
  notice = null;
  await new PlanService(db).createPlan("year", "Year", 40_000, "year");
  await new PlanService(db).createPlan("life", "Life", 50_000, "one_time");
  for (const level of ["warn", "error", "log"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("nothing is charged twice", () => {
  it.each(["life", "pro", "ent"])("a subscription whose first payment was not seen yet: no checkout for %s", async (planId) => {
    await new PlanService(db).createPlan("ent", "Ent", 90_000, "month");
    await subscribed();
    expect(await buy(planId)).toMatchObject({ status: 409, code: "SUBSCRIPTION_UNPAID" });
    expect(await buy(planId, OFF)).toMatchObject({ status: 409, code: "SUBSCRIPTION_UNPAID" });
    expect([orders, await count("sub_plan_orders")]).toEqual([0, 0]);
  });

  it("the checkout that finds out that the page was completed does not sell either", async () => {
    await start();
    complete();
    await ago(0.01);
    expect(await buy()).toMatchObject({ status: 409, code: "SUBSCRIPTION_UNPAID" });
    expect(orders).toBe(0);
  });

  it("a subscription that is linked while the order is being made: no payment page is handed out", async () => {
    during = () => link("ws_a", "a");
    expect(await buy()).toMatchObject({ status: 409, code: "SUBSCRIPTION_UNPAID" });
    during = () => paid(events, -1, 29);
    await db.prepare("DELETE FROM sub_provider_links").run();
    during = async () => (await link("ws_a", "b"), await paid(events, -1, 29, { sub: "b" }));
    expect(await buy("pro")).toMatchObject({ status: 409, code: "PLAN_MANAGED_BY_PROVIDER" });
    expect(await count("sub_plan_orders", "status = 'pending'")).toBe(0);
  });

  it("a plan that is paid for between the check of a start and its insert: nothing is started", async () => {
    await buy();
    await db.prepare("UPDATE sub_plan_orders SET created_at = '2020-01-01 00:00:00'").run();
    const { order_id: orderId } = (await db.prepare("SELECT order_id FROM sub_plan_orders").first<{ order_id: string }>())!;
    const createCustomer = vi.spyOn(subscriptions, "createCustomer").mockImplementation(async () => {
      expect((await confirmPlanOrder(db, gateway, orderId, { credits: {} })).status).toBe("applied");
      return { customerId: "cus_ws_a" };
    });
    expect(await start()).toMatchObject({ status: 409, code: "PLAN_STILL_PAID" });
    expect(createCustomer).toHaveBeenCalledOnce();
    expect([session, await count("sub_subscription_starts")]).toEqual([null, 0]);
  });

  it("after the grace period no plan is sold until the subscription has ended at the provider", async () => {
    await subscribed();
    await paid(events, -40, -10, firstPayment);
    expect(await planOf()).toBe("free/active");
    for (const options of [{}, OFF]) {
      const res = await buy("pro", options);
      expect(res).toMatchObject({ status: 409, code: "SUBSCRIPTION_UNPAID" });
      expect(res.json.error!.message).toContain("pay the open invoice");
    }
    await paid(events, -10, 20, firstPayment); // the customer paid the invoice after all
    expect(await planOf()).toBe("pro/active");
    await reset();
    await new PlanService(db).createPlan("life", "Life", 50_000, "one_time");
    // One that host code linked, with the setting off, can be given up in the app, so nothing changes for it.
    await link();
    await paid(events, -40, -10);
    expect(await buy("pro", OFF)).toMatchObject({ status: 201 });
    expect(await buy("life")).toMatchObject({ status: 409, code: "SUBSCRIPTION_UNPAID" });
  });
});

describe("a page the provider cannot say anything about", () => {
  it.each([
    ["checkout", () => buy()],
    ["checkout with the setting off", () => buy("life", OFF)],
    ["start", () => start("year")],
  ])("is closed when the provider does not have it, and a %s goes on; the owner sees it", async (_name, go) => {
    await start();
    await ago(0.01);
    fault = "no_such_page";
    expect(await go()).toMatchObject({ status: 201 });
    expect(await startNow()).toBe("closed/not_known");
    const { unconfirmed_starts: listed } = await listUnappliedPayments(db);
    expect(listed).toMatchObject([{ workspace_id: "ws_a", plan_id: "pro", state: "not_known" }]);
    expect(await closeSubscriptionStart(db, "ws_b", listed[0]!.start_id, { credits: {} })).toBe(false);
    expect(await closeSubscriptionStart(db, "ws_a", listed[0]!.start_id, { credits: {} })).toBe(true);
    expect((await listUnappliedPayments(db)).unconfirmed_starts).toEqual([]);
  });

  it("is not closed before its time is over, and its notice links it even after that", async () => {
    await start();
    fault = "no_such_page";
    expect(await start()).toMatchObject({ status: 502 });
    expect(await startNow()).toBe("open");
    await ago(0.01);
    await toFree();
    expect(await startNow()).toBe("closed/not_known");
    expect(await deliverNotice()).toBe("linked");
    expect(await buy()).toMatchObject({ status: 409, code: "SUBSCRIPTION_UNPAID" });
  });

  it.each(["unreachable", "bad_key"] as const)("%s: a checkout waits a day at most; a start, a cancel and a deletion wait for an answer", async (how) => {
    await start();
    await ago(0.9);
    fault = how;
    expect(await buy()).toMatchObject({ status: 502 });
    await ago(1.1);
    expect(await buy()).toMatchObject({ status: 201 });
    expect(await start()).toMatchObject({ status: 502 });
    expect(await cancel()).toMatchObject({ status: 502, code: "GATEWAY_ERROR" });
    expect(await toFree()).toMatchObject({ status: 502, code: "GATEWAY_ERROR" });
    await ago(100);
    expect(await refusal()).toBe("SUBSCRIPTION_STARTING");
    const { unconfirmed_starts: listed } = await listUnappliedPayments(db);
    expect(listed).toMatchObject([{ state: "waiting" }]);
    expect(await closeSubscriptionStart(db, "ws_a", listed[0]!.start_id, { credits: {} })).toBe(true);
    expect(await refusal()).toBeUndefined();
  });

  it("a page that can still be paid is not the owner's to close", async () => {
    await start();
    const { start_id: id } = (await db.prepare("SELECT start_id FROM sub_subscription_starts").first<{ start_id: string }>())!;
    expect(await closeSubscriptionStart(db, "ws_a", id, { credits: {} })).toBe(false);
  });

  it("a customer the provider does not have is replaced once, and an older subscription stays the app's own", async () => {
    await subscribed();
    await paid(events, -40, -10, firstPayment);
    await deliver(events, "canceled", 0, 0, firstPayment);
    gone.add("cus_ws_a");
    expect(await start()).toMatchObject({ status: 201 });
    expect(session?.customerId).toBe("cus_ws_a_new");
    await db.prepare("UPDATE sub_provider_links SET canceled_at = NULL").run();
    await expect(new PlanService(db).subscribe("ws_a", "free")).rejects.toThrow("CANCEL_AT_PROVIDER");
    await db.prepare("DELETE FROM sub_subscription_starts WHERE status = 'open'").run();
    await db.prepare("DELETE FROM sub_provider_links").run();
    gone.add("cus_ws_a_new");
    expect(await start()).toMatchObject({ status: 502 });
  });
});

describe("nobody is locked in when the event that ended a subscription was missed", () => {
  it.each([
    ["never paid", async () => {}],
    ["in its paid period", () => paid(events, -1, 29, firstPayment)],
    ["lapsed", () => paid(events, -40, -10, firstPayment)],
  ])("%s: cancel, the free plan and a new start ask the provider and go on", async (name, prepare) => {
    for (const go of [cancel, toFree, start]) {
      await reset();
      await new PlanService(db).createPlan("life", "Life", 50_000, "one_time");
      ended.clear();
      await subscribed();
      await prepare();
      // This provider carries out no cancel, so nothing is certain until it says that the subscription has ended.
      expect(await go()).toMatchObject({ status: go === start ? 409 : 502 });
      ended.set("sub_a", at(-0.5));
      const paidStill = go === start && name === "in its paid period";
      expect(await go()).toMatchObject(paidStill ? { status: 409, code: "PLAN_STILL_PAID" } : { status: go === start ? 201 : 200 });
      expect(await count("sub_provider_links", "canceled_at IS NOT NULL")).toBe(1);
      expect(await count("sub_provider_events", "type = 'canceled'")).toBe(1);
      if (go !== start) expect(await refusal()).toBeUndefined();
    }
  });

  it("a checkout asks too, and a cancel of a lapsed one leaves the free plan alone", async () => {
    await subscribed();
    ended.set("sub_a", null); // the provider does not say when
    expect(await buy()).toMatchObject({ status: 201 });
    await reset();
    await subscribed();
    await planOf();
    expect(await post("/subscriptions/cancel", { immediately: true })).toMatchObject({ status: 200, json: { success: true } });
    expect(await planOf()).toBe("free/active");
  });

  it("a cancel is no success while another subscription goes on, or the provider does not answer", async () => {
    await subscribed();
    await link("ws_a", "b");
    ended.set("sub_b", at(-1));
    expect(await cancel()).toMatchObject({ status: 502, code: "CANCEL_NOT_CONFIRMED" });
    ended.set("sub_a", at(-1));
    fault = "unreachable";
    expect(await cancel()).toMatchObject({ status: 502, code: "CANCEL_NOT_CONFIRMED" });
    fault = null;
    expect(await cancel()).toMatchObject({ status: 200 });
  });

  it("a refused deletion has the schedule ask, once for each refusal", async () => {
    await subscribed();
    expect(await sweep()).toMatchObject({ ended: 0 });
    asked = [];
    expect(await refusal()).toBe("SUBSCRIPTION_ACTIVE");
    ended.set("sub_a", at(-1));
    expect(await sweep()).toMatchObject({ ended: 1 });
    expect(await sweep()).toMatchObject({ ended: 0 });
    expect(asked).toEqual(["sub_a"]);
    expect(await refusal()).toBeUndefined();
  });

  it("the owner can say that it ended when the provider cannot be asked, for the right workspace only", async () => {
    await subscribed();
    await paid(events, -1, 29, firstPayment);
    const audits: string[] = [];
    const auditRecorder = { record: async (_db: unknown, _ws: string, entry: { action: string }) => void audits.push(entry.action) };
    expect(await endProviderSubscription(db, "ws_b", "sub_a", OPTIONS)).toBe(false);
    expect(await endProviderSubscription(db, "ws_a", "sub_a", { graceDays: 3, credits: { auditRecorder } })).toBe(true);
    expect(await endProviderSubscription(db, "ws_a", "sub_a", OPTIONS)).toBe(false);
    expect(audits).toContain("subscription.provider_marked_ended");
    expect([await planOf(), await refusal()]).toEqual(["pro/active", undefined]); // what was paid for stays
  });
});

describe("a completed page whose notice never came", () => {
  it("is linked by the schedule, and shown while no payment of it was seen", async () => {
    await start();
    complete();
    expect(await sweep()).toEqual({ settled: 0, waiting: 0, ended: 0 });
    await ago(0.01);
    expect(await sweep({ recurringSubscriptions: false })).toEqual({ settled: 0, waiting: 0, ended: 0 });
    expect(await sweep()).toEqual({ settled: 1, waiting: 0, ended: 0 });
    expect(await startNow()).toBe("linked");
    await db.prepare("UPDATE sub_provider_links SET created_at = ?").bind(at(-0.1)).run();
    expect((await listUnappliedPayments(db)).never_paid).toMatchObject([{ workspace_id: "ws_a", provider_subscription_id: "sub_a", plan_id: "pro" }]);
    await paid(events, 0, 30, firstPayment);
    expect((await listUnappliedPayments(db)).never_paid).toEqual([]);
  });

  it("is asked about later when the provider cannot be asked, and not closed without a gateway", async () => {
    await start();
    await ago(0.01);
    fault = "unreachable";
    expect(await sweep()).toMatchObject({ waiting: 1 });
    expect(await sweep()).toMatchObject({ waiting: 0 });
    await ago(0.01);
    expect(await sweep({ gateway: { ...gateway, subscriptions: undefined } as PaymentGateway })).toMatchObject({ settled: 0, waiting: 1 });
    expect(await startNow()).toBe("open");
    fault = null;
    session!.status = "expired";
    await ago(0.01);
    expect(await sweep()).toMatchObject({ settled: 1 });
    expect([await startNow(), await refusal()]).toEqual(["closed/expired", undefined]);
  });

  it("a cancel and a switch to the free plan are no success, and link it", async () => {
    for (const go of [cancel, toFree]) {
      await reset();
      await start();
      complete();
      await ago(0.01);
      expect(await go()).toMatchObject({ status: 502, code: "CANCEL_NOT_CONFIRMED" });
      expect(await startNow()).toBe("linked");
    }
  });
});

describe("found by the review", () => {
  it("a repeated start does not hand out its page once something else was paid for or linked", async () => {
    await start();
    await new PlanService(db).subscribe("ws_a", "life", 3650);
    expect(await start()).toMatchObject({ status: 409, code: "PLAN_STILL_PAID" });
    await link("ws_a", "b");
    expect(await start()).toMatchObject({ status: 409, code: "ALREADY_SUBSCRIBED" });
  });

  it("a subscription that ended without a payment seen stays on the owner's list for 30 days", async () => {
    await subscribed();
    await db.prepare("UPDATE sub_provider_links SET created_at = ?").bind(at(-40)).run();
    await deliver(events, "canceled", 0, 0, { happened: -1, ...firstPayment });
    expect((await listUnappliedPayments(db)).never_paid).toMatchObject([{ provider_subscription_id: "sub_a", ended_at: at(-1) }]);
    expect((await listUnappliedPayments(db, Date.parse(at(30)))).never_paid).toEqual([]);
  });

  it("a refused deletion has a start asked about at once, however long the schedule would wait", async () => {
    await start();
    session!.status = "expired";
    await ago(2);
    await db.prepare("UPDATE sub_subscription_starts SET check_at = ?").bind(at(1)).run();
    expect(await sweep()).toMatchObject({ settled: 0 });
    expect(await refusal()).toBe("SUBSCRIPTION_STARTING");
    expect(await sweep()).toMatchObject({ settled: 1 });
    expect(await refusal()).toBeUndefined();
  });

  it("a cancel says so when another subscription goes on", async () => {
    await subscribed();
    await paid(events, -1, 29, firstPayment);
    await link("ws_a", "b");
    ended.set("sub_a", at(-0.1));
    expect(await cancel()).toMatchObject({ status: 200, json: { success: true, other_subscription_goes_on: true } });
    await db.prepare("DELETE FROM sub_subscriptions").run();
    await new PlanService(db).subscribe("ws_a", "life", 3650);
    expect(await cancel()).toMatchObject({ status: 200, json: { success: true, other_subscription_goes_on: true } });
  });

  it("a start is settled when the call stopped after the link, and the terms were changed since", async () => {
    await start();
    complete();
    await link("ws_a", "a", OPTIONS);
    await db.prepare("UPDATE sub_provider_links SET customer_id = 'cus_ws_a', plan_id = 'year', amount_minor = 40000").run();
    await ago(0.01);
    expect(await sweep()).toMatchObject({ settled: 1 });
    expect(await startNow()).toBe("linked");
  });

  it("a refused call does not close a start whose page a repeat got meanwhile", async () => {
    vi.spyOn(subscriptions, "startSubscription").mockImplementation(async () => {
      await db.prepare("UPDATE sub_subscription_starts SET provider_session_id = 'cs_repeat'").run();
      throw error({ refused: true });
    });
    expect(await start()).toMatchObject({ status: 502 });
    expect(await startNow()).toBe("open");
  });
});

it("a workspace without a subscription causes no provider call and only one query more for a cancel", async () => {
  const spy = vi.spyOn(db, "prepare");
  expect(await cancel()).toMatchObject({ status: 200 });
  expect(spy.mock.calls.filter(([sql]) => /sub_subscription_starts WHERE|sub_provider_customers/.test(sql))).toHaveLength(1);
  expect(await toFree()).toMatchObject({ status: 200 });
  expect(await buy()).toMatchObject({ status: 201 });
  expect(asked).toEqual([]);
});
