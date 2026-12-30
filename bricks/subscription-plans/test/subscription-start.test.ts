// Story 14.12: starting a recurring subscription. The provider is a stand-in written from Stripe's documentation, not
// recorded: a repeated call with the same key answers what the first one did, and other values under it are refused.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaymentGateway, SubscriptionGateway, SubscriptionStartInput, SubscriptionStartNotice, SubscriptionStartState } from "@tangebricks/sdk";
import { PlanService, confirmPlanOrder, subscriptionDeletionGuard } from "../src/index.ts";
import type { PlanRouteOptions } from "../src/index.ts";
import { appWith, at, count, db, deliver, link, paid, planOf, reset } from "./support/billing.ts";
import { changesNothing } from "./support/provider.ts";

type Fault = "refused" | "lost" | "down" | null;
let calls: string[];
let fault: Fault;
let pages: Map<string, { input: SubscriptionStartInput; state: SubscriptionStartState }>;
let land: (() => Promise<unknown>) | null;
const failure = (refused: boolean) => Object.assign(new Error("PROVIDER_ERROR: provider text"), { code: "PROVIDER_ERROR", refused });

const subscriptions: SubscriptionGateway = {
  createCustomer: async ({ workspaceId }) => {
    calls.push("customer");
    if (fault === "down") throw failure(false);
    return { customerId: `cus_${workspaceId}` };
  },
  startSubscription: async (input) => {
    calls.push(`start ${input.startId}`);
    if (fault === "refused") throw failure(true);
    if (fault === "down") throw failure(false);
    const known = pages.get(input.startId);
    if (known) expect(input).toEqual(known.input);
    else {
      if (Date.parse(input.expiresAt) < Date.now() + 30 * 60_000) throw failure(true);
      const sessionId = `cs_test_${pages.size + 1}`;
      pages.set(input.startId, {
        input,
        state: { sessionId, status: "open", url: `https://pay.example/${sessionId}`, subscriptionId: null, customerId: input.customerId },
      });
    }
    await land?.();
    if (fault === "lost") throw failure(false);
    const { sessionId } = pages.get(input.startId)!.state;
    return { ...pages.get(input.startId)!.state, status: "open", url: `https://pay.example/${sessionId}` };
  },
  fetchStart: async (sessionId) => {
    calls.push(`fetch ${sessionId}`);
    if (fault === "down") throw failure(false);
    return [...pages.values()].find((page) => page.state.sessionId === sessionId)!.state;
  },
  // Every subscription goes on at the provider here; subscription-followup.test.ts is about those that ended.
  fetchSubscription: async (subscriptionId) => ({ subscriptionId, customerId: null, ended: false, endedAt: null, endsAt: null, renews: true }),
  ...changesNothing,
};
let notice: SubscriptionStartNotice | null;
const gateway = {
  createOrder: async () => (await land?.(), { providerRef: "ref", paymentSessionId: "ps" }),
  fetchOrder: () => Promise.reject(new Error("not expected")),
  verifyWebhook: async () => ({ kind: "ignored" }),
  verifySubscriptionWebhook: async () => (notice ? { kind: "start", notice } : { kind: "invalid" }),
  subscriptions,
} as unknown as PaymentGateway;
const ON: Partial<PlanRouteOptions> = { gateway, recurringSubscriptions: true, paymentEnvironment: "sandbox", publicOrigin: "https://app.example" };
const events = appWith();
const cancel = (more: Parameters<typeof deliver>[4] = {}) => deliver(events, "canceled", 0, 0, more);

async function post(path: string, body: object = {}, how: { ws?: string; role?: string; options?: Partial<PlanRouteOptions> } = {}) {
  const headers = { "x-ws": how.ws ?? "ws_a", "x-role": how.role ?? "owner", "content-type": "application/json" };
  const res = await appWith({ ...ON, ...how.options }).request(`https://app.example/api${path}`, { method: "POST", body: JSON.stringify(body), headers }, env);
  const json = (await res.json()) as { url?: string; error?: { code: string; message: string }; status?: string };
  return { status: res.status, code: json.error?.code, json };
}
const start = (planId = "pro", more: object = {}, how = {}) => post("/subscriptions/start", { planId, ...more }, how);
const page = () => [...pages.values()].at(-1)!;
/** The customer pays on the provider's page; the provider's notice about it is sent, or not. */
function complete(subscriptionId = "sub_a"): SubscriptionStartNotice {
  const { input, state } = page();
  Object.assign(state, { status: "complete", url: null, subscriptionId });
  return { type: "completed", startId: input.startId, sessionId: state.sessionId, subscriptionId, customerId: input.customerId, live: false };
}
async function send(what: SubscriptionStartNotice) {
  notice = what;
  return (await post("/plans/webhook")).json.status;
}
const expireRow = () => db.prepare("UPDATE sub_subscription_starts SET expires_at = ?").bind(at(-0.1)).run();
const firstPayment = { event: { customerId: "cus_ws_a" } };

beforeEach(async () => {
  await reset();
  calls = [];
  fault = null;
  pages = new Map();
  land = null;
  notice = null;
  await new PlanService(db).createPlan("year", "Year", 40_000, "year");
  await new PlanService(db).createPlan("life", "Life", 50_000, "one_time");
  for (const level of ["warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a start", () => {
  it("leads to a page for the server's own plan and price, and to the plan only once it is paid", async () => {
    const res = await start("pro", { amountMinor: 1, price: 1, currency: "JPY", customerId: "cus_other", workspaceId: "ws_b", returnPath: "/billing?done=1" });
    expect(res).toMatchObject({ status: 201, json: { url: "https://pay.example/cs_test_1", plan_id: "pro" } });
    expect(page().input).toMatchObject({
      amountMinor: 4900,
      currency: "INR",
      interval: "month",
      planName: "Pro",
      customerId: "cus_ws_a",
      returnUrl: "https://app.example/billing?done=1",
    });
    expect(await planOf()).toBe("free/active");
    expect(await send(complete())).toBe("linked");
    expect(await planOf()).toBe("free/active");
    await paid(events, 0, 30, firstPayment);
    expect(await planOf()).toBe("pro/active");
    await paid(events, 30, 60, { happened: 30, ...firstPayment });
    expect((await new PlanService(db, "free", {}, () => Date.parse(at(45))).getSubscription("ws_a")).plan_id).toBe("pro");
  });

  it("applies a first payment that arrives before the notice", async () => {
    await start();
    await paid(events, 0, 30, firstPayment);
    expect(await planOf()).toBe("free/active");
    expect(await send(complete())).toBe("linked");
    expect(await planOf()).toBe("pro/active");
    expect(await send(complete())).toBe("linked"); // delivered twice
    expect(await count("sub_provider_links", "1 = 1")).toBe(1);
  });

  it("is refused without the permission, and does not exist while the setting is off", async () => {
    expect(await start("pro", {}, { role: "member" })).toMatchObject({ status: 403 });
    expect(await start("pro", {}, { options: { recurringSubscriptions: false } })).toMatchObject({ status: 404 });
    expect(calls).toEqual([]);
  });

  it.each([
    ["production", { paymentEnvironment: "production" }],
    ["no environment", { paymentEnvironment: "" }],
    ["a provider that has no subscriptions", { gateway: { ...gateway, subscriptions: undefined } as PaymentGateway }],
  ])("needs the test mode: %s is not configured", async (_name, options) => {
    expect(await start("pro", {}, { options })).toMatchObject({ status: 503, code: "NOT_CONFIGURED" });
    expect(calls).toEqual([]);
  });

  it("is only for a plan with a monthly or yearly price", async () => {
    expect(await start("free")).toMatchObject({ status: 400, code: "PLAN_NOT_RECURRING" });
    expect(await start("life")).toMatchObject({ status: 400, code: "PLAN_NOT_RECURRING" });
    expect(await start("nothing")).toMatchObject({ status: 404, code: "PLAN_NOT_FOUND" });
  });

  it.each(["//evil.example", "/\\evil.example", "https://evil.example", "evil", "/a\\b", "/\t/evil.example", "/ok\n"])(
    "refuses the return address %j",
    async (returnPath) => {
      expect(await start("pro", { returnPath })).toMatchObject({ status: 400 });
      expect(calls).toEqual([]);
    },
  );
});

describe("a repeated start", () => {
  it("answers the same page, for two clicks at once as well", async () => {
    const both = await Promise.all([start(), start()]);
    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect(new Set([...both, await start()].map((r) => r.json.url)).size).toBe(1);
    expect(pages.size).toBe(1);
    expect(await count("sub_subscription_starts", "1 = 1")).toBe(1);
  });

  it("goes on with the page that was made when its answer was lost", async () => {
    fault = "lost";
    expect(await start()).toMatchObject({ status: 502 });
    fault = null;
    expect(await start("pro", { returnPath: "/elsewhere" })).toMatchObject({ status: 201 });
    expect(pages.size).toBe(1);
  });

  it("starts anew after the provider refused, and never shows the provider's words", async () => {
    fault = "refused";
    const res = await start();
    expect(res).toMatchObject({ status: 502, code: "GATEWAY_ERROR" });
    expect(JSON.stringify(res.json)).not.toContain("provider text");
    fault = null;
    expect(await start("year")).toMatchObject({ status: 201 });
  });

  it("is refused for another plan while the first page can still be paid", async () => {
    await start();
    expect(await start("basic")).toMatchObject({ status: 409, code: "START_PENDING" });
    expect(pages.size).toBe(1);
  });

  it("asks the provider about an expired start first, and starts nothing when it was completed", async () => {
    await start();
    complete();
    await expireRow();
    expect(await start("year")).toMatchObject({ status: 409, code: "ALREADY_SUBSCRIBED" });
    expect(pages.size).toBe(1);
    await paid(events, 0, 30, firstPayment); // the notice itself never came
    expect(await planOf()).toBe("pro/active");
  });

  it("starts anew once the provider says that the page expired, or that there never was one", async () => {
    await start();
    page().state.status = "expired";
    await expireRow();
    expect(await start("year")).toMatchObject({ status: 201 });
    await db.prepare("DELETE FROM sub_subscription_starts").run();
    fault = "down";
    expect(await start()).toMatchObject({ status: 502 });
    await expireRow();
    fault = null; // no page was ever handed out for it, so there is nothing to ask
    expect(await start("year")).toMatchObject({ status: 201 });
    expect(await count("sub_subscription_starts", "status = 'open'")).toBe(1);
  });
});

describe("a start whose page has ended without a notice", () => {
  it("is not taken for over while the provider cannot be asked", async () => {
    await start();
    await expireRow();
    fault = "down";
    expect(await start("year")).toMatchObject({ status: 502 });
    expect(await post("/subscriptions/checkout", { planId: "life" })).toMatchObject({ status: 502 });
    expect(await count("sub_subscription_starts", "status = 'open'")).toBe(1);
  });

  it.each([
    ["the setting off", { recurringSubscriptions: false }],
    ["a gateway without test mode", { gateway: { ...gateway, subscriptions: undefined } as PaymentGateway }],
  ])("does not block a checkout with %s", async (_name, options) => {
    await start();
    expect(await post("/subscriptions/checkout", { planId: "life" }, { options })).toMatchObject({ status: 409, code: "START_PENDING" });
    page().state.status = "expired";
    await expireRow();
    expect(await post("/subscriptions/checkout", { planId: "life" }, { options })).toMatchObject({ status: 201 });
  });

  it("is linked by the next checkout when it had been completed, and keeps the workspace until then", async () => {
    await start();
    complete();
    await expireRow();
    expect((await subscriptionDeletionGuard.refusal(db, "ws_a"))?.code).toBe("SUBSCRIPTION_STARTING");
    await paid(events, -1, 29, firstPayment);
    expect(await post("/subscriptions/checkout", { planId: "life" })).toMatchObject({ status: 409, code: "PLAN_MANAGED_BY_PROVIDER" });
    expect(await planOf()).toBe("pro/active");
  });
});

describe("a workspace that pays already", () => {
  it.each([
    ["is linked and never paid", async () => {}],
    [
      "was canceled here only",
      async () => {
        await paid(events, -1, 29);
        await new PlanService(db).cancelSubscription("ws_a", true);
      },
    ],
  ])("is not charged a second time when its subscription %s", async (_name, prepare) => {
    await link();
    await prepare();
    expect(await start()).toMatchObject({ status: 409, code: "ALREADY_SUBSCRIBED" });
    expect(calls).toEqual([]);
  });

  it("is told so while a plan paid once runs, or a canceled subscription's last period", async () => {
    await new PlanService(db).subscribe("ws_a", "life", 3650);
    expect(await start()).toMatchObject({ status: 409, code: "PLAN_STILL_PAID" });
    await link("ws_b", "b");
    await paid(events, -1, 29, { sub: "b" });
    await cancel({ sub: "b" });
    expect(await start("pro", {}, { ws: "ws_b" })).toMatchObject({ status: 409, code: "PLAN_STILL_PAID" });
    expect(calls).toEqual([]);
    await new PlanService(db).cancelSubscription("ws_b", true);
    expect(await start("pro", {}, { ws: "ws_b" })).toMatchObject({ status: 201 });
  });

  it("waits for a pending checkout, and a checkout waits for a start", async () => {
    expect(await post("/subscriptions/checkout", { planId: "life" })).toMatchObject({ status: 201 });
    expect(await start()).toMatchObject({ status: 409, code: "CHECKOUT_PENDING" });
    await db.prepare("DELETE FROM sub_plan_orders").run();
    expect(await start()).toMatchObject({ status: 201 });
    expect(await post("/subscriptions/checkout", { planId: "life" })).toMatchObject({ status: 409, code: "START_PENDING" });
  });

  it("gets no payment page when a start lands while its checkout is being made", async () => {
    land = async () => {
      land = null;
      expect(await start()).toMatchObject({ status: 201 });
    };
    expect(await post("/subscriptions/checkout", { planId: "life" })).toMatchObject({ status: 409, code: "START_PENDING" });
    expect(await count("sub_plan_orders", "1 = 1")).toBe(0);
  });
});

describe("a signed notice", () => {
  it("links nothing for another customer, another page, an unknown start or live mode", async () => {
    await start();
    const good = complete();
    for (const bad of [
      { customerId: "cus_ws_b" },
      { customerId: null },
      { sessionId: "cs_other" },
      { startId: "substart_guess" },
      { live: true },
      { subscriptionId: null },
    ])
      expect(await send({ ...good, ...bad }), JSON.stringify(bad)).toBe("ignored");
    expect(await count("sub_provider_links", "1 = 1")).toBe(0);
    expect(await send(good)).toBe("linked");
    expect(await send({ ...good, sessionId: "cs_other", subscriptionId: "sub_second" })).toBe("ignored");
    expect(await count("sub_provider_links", "1 = 1")).toBe(1);
  });

  it("frees the workspace when its page expired, but not for another page", async () => {
    await start();
    const good = complete();
    expect(await send({ ...good, type: "expired", sessionId: "cs_other" })).toBe("ignored");
    expect(await count("sub_subscription_starts", "status = 'open'")).toBe(1);
    expect(await send({ ...good, type: "expired" })).toBe("closed");
    expect(await count("sub_subscription_starts", "status = 'open'")).toBe(0);
    expect(await send(good)).toBe("linked"); // completed after all: it will be charged for, so it is not lost
  });
});

describe("while only the provider can cancel", () => {
  const begin = async () => {
    await start();
    await send(complete());
    await paid(events, -1, 29, firstPayment);
  };

  it("a cancel and a switch to the free plan are no success, and change nothing, while the provider does not carry them out", async () => {
    await begin();
    for (const [path, body] of [
      ["/subscriptions/cancel", {}],
      ["/subscriptions/cancel", { immediately: true }],
      ["/subscriptions/change", { planId: "free" }],
    ] as const) {
      expect(await post(path, body), path).toMatchObject({ status: 502, code: "CANCEL_NOT_CONFIRMED" });
      // Also with the setting turned off again: this app started it.
      expect(await post(path, body, { options: { recurringSubscriptions: false } }), path).toMatchObject({ status: 502 });
    }
    expect(await planOf()).toBe("pro/active");
    expect(await count("sub_provider_links", "stopped_at IS NOT NULL")).toBe(0);
    await cancel({ ...firstPayment });
    expect(await post("/subscriptions/cancel", { immediately: true })).toMatchObject({ status: 200, json: { success: true } });
  });

  it("a cancel or a switch to the free plan is no success while the page can be paid", async () => {
    await start();
    expect(await post("/subscriptions/cancel")).toMatchObject({ status: 409, code: "START_PENDING" });
    expect(await post("/subscriptions/change", { planId: "free" })).toMatchObject({ status: 409, code: "START_PENDING" });
  });

  it("a cancel of an unpaid one, which is not in force any more, is no success either", async () => {
    await start();
    await send(complete());
    expect(await post("/subscriptions/cancel")).toMatchObject({ status: 502, code: "CANCEL_NOT_CONFIRMED" });
  });

  it("a subscription that host code linked is canceled here as before while the setting is off", async () => {
    await link();
    await paid(events, -1, 29);
    expect(await post("/subscriptions/cancel", {}, { options: { recurringSubscriptions: false } })).toMatchObject({ status: 200, json: { success: true } });
  });

  it("the workspace cannot be deleted, nor while a start is open", async () => {
    const refusal = async () => (await subscriptionDeletionGuard.refusal(db, "ws_a"))?.code;
    expect(await refusal()).toBeUndefined();
    await start();
    expect(await refusal()).toBe("SUBSCRIPTION_STARTING");
    // Time alone does not tell whether the page was paid.
    await db.prepare("UPDATE sub_subscription_starts SET expires_at = ?").bind(at(-30)).run();
    expect(await refusal()).toBe("SUBSCRIPTION_STARTING");
    await send(complete());
    expect(await refusal()).toBe("SUBSCRIPTION_ACTIVE");
    await cancel({ ...firstPayment });
    expect(await refusal()).toBeUndefined();
  });
});

it("a checkout older than half an hour that is paid beside a new subscription is kept and shown", async () => {
  await post("/subscriptions/checkout", { planId: "life" });
  await db.prepare("UPDATE sub_plan_orders SET created_at = '2020-01-01 00:00:00'").run();
  const { order_id: orderId } = (await db.prepare("SELECT order_id FROM sub_plan_orders").first<{ order_id: string }>())!;
  await start();
  await send(complete());
  await paid(events, 0, 30, { happened: -0.01, ...firstPayment });
  const fetchOrder = async () => ({ orderId, status: "PAID", amountMinor: 50_000, currency: "INR", customerId: "u_owner" });
  expect(await confirmPlanOrder(db, { fetchOrder } as unknown as PaymentGateway, orderId, { credits: {} })).toMatchObject({ status: "applied" });
  expect(await planOf()).toBe("pro/active");
  expect((await new PlanService(db, "free", {}, () => Date.parse(at(40))).getSubscription("ws_a")).plan_id).toBe("life");
});
