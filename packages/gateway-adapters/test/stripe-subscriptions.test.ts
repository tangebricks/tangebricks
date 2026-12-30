// Story 14.12: starting a subscription at Stripe. The answers are made from Stripe's documentation, not recorded, and the keys
// are made up. No call to Stripe.
import { describe, expect, it } from "vitest";
import type { SubscriptionStartInput } from "@tangebricks/sdk";
import { isProviderRefusal, providerUnknown } from "@tangebricks/sdk";
import { resolvePaymentGateway } from "../src/configured-payment-gateway.ts";
import { STRIPE_SUBSCRIPTIONS_API_VERSION } from "../src/stripe-subscriptions.ts";
import { hmacSha256, toHex } from "../src/webhook-signature.ts";

const SIGNING = "local-signing-fixture";
const key = (mode: string) => ["sk", mode, "fixture"].join("_");
const SESSION = {
  id: "cs_test_1",
  object: "checkout.session",
  mode: "subscription",
  livemode: false,
  status: "open",
  url: "https://checkout.stripe.com/c/pay/cs_test_1",
  subscription: null,
  customer: "cus_1",
  client_reference_id: "substart_1",
};
const INPUT: SubscriptionStartInput = {
  startId: "substart_1",
  customerId: "cus_1",
  planName: "Pro & more",
  amountMinor: 4900,
  currency: "INR",
  interval: "month",
  returnUrl: "https://app.example/billing?a=1&b=2",
  expiresAt: "2026-12-30T10:00:00.500Z",
};

function gatewayWith(answer: { status?: number; body?: unknown } | "unreachable", environment = "sandbox") {
  const sent: Array<{ url: string; method: string; headers: Headers; form: Record<string, string> }> = [];
  const gateway = resolvePaymentGateway({
    provider: "stripe",
    environment,
    env: { PX_PAYMENT_SECRET_KEY: key(environment === "sandbox" ? "test" : "live"), PX_PAYMENT_WEBHOOK_SECRET: SIGNING },
    notifyUrl: "https://app.example/api/plans/webhook",
    resolveHost: null,
    fetch: async (url, init) => {
      sent.push({
        url: String(url),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        form: Object.fromEntries(new URLSearchParams(String(init?.body ?? ""))),
      });
      if (answer === "unreachable") throw new Error("connection text");
      return Response.json(answer.body ?? {}, { status: answer.status ?? 200 });
    },
  });
  return { gateway, sent };
}

describe("starting a subscription at Stripe", () => {
  it("sends exactly the plan's price for our own customer, with nothing on the page that could change it", async () => {
    const { gateway, sent } = gatewayWith({ body: SESSION });
    expect(await gateway.subscriptions!.startSubscription(INPUT)).toEqual({
      sessionId: "cs_test_1",
      status: "open",
      url: SESSION.url,
      subscriptionId: null,
      customerId: "cus_1",
    });
    expect(sent[0]).toMatchObject({ url: "https://api.stripe.com/v1/checkout/sessions", method: "POST" });
    expect(sent[0]!.headers.get("idempotency-key")).toBe("substart:substart_1");
    expect(sent[0]!.headers.get("stripe-version")).toBe(STRIPE_SUBSCRIPTIONS_API_VERSION);
    expect(sent[0]!.form).toEqual({
      mode: "subscription",
      customer: "cus_1",
      client_reference_id: "substart_1",
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "inr",
      "line_items[0][price_data][unit_amount]": "4900",
      "line_items[0][price_data][recurring][interval]": "month",
      "line_items[0][price_data][product_data][name]": "Pro & more",
      "subscription_data[metadata][start_id]": "substart_1",
      "adaptive_pricing[enabled]": "false",
      allow_promotion_codes: "false",
      success_url: INPUT.returnUrl,
      cancel_url: INPUT.returnUrl,
      expires_at: String(Date.parse("2026-12-30T10:00:00Z") / 1000),
    });
  });

  it("makes one customer for a workspace and reads a page by its id", async () => {
    const customer = gatewayWith({ body: { id: "cus_9" } });
    expect(await customer.gateway.subscriptions!.createCustomer({ workspaceId: "ws_1" })).toEqual({ customerId: "cus_9" });
    expect(customer.sent[0]!.headers.get("idempotency-key")).toBe("subcustomer:ws_1");
    expect(customer.sent[0]!.form).toEqual({ "metadata[workspace_id]": "ws_1" });
    const done = gatewayWith({ body: { ...SESSION, status: "complete", url: null, subscription: { id: "sub_1" } } });
    expect(await done.gateway.subscriptions!.fetchStart("cs/../x")).toMatchObject({ status: "complete", url: null, subscriptionId: "sub_1" });
    expect(done.sent[0]).toMatchObject({ url: "https://api.stripe.com/v1/checkout/sessions/cs%2F..%2Fx", method: "GET" });
  });

  it.each([
    [400, true],
    [404, true],
    [409, false],
    [429, false],
    [500, false],
  ])("HTTP %i: refused for good is %s, and Stripe's words are not in the error", async (status, refused) => {
    const error = await gatewayWith({ status, body: { error: { message: "stripe text" } } })
      .gateway.subscriptions!.startSubscription(INPUT)
      .catch((e: unknown) => e);
    expect(isProviderRefusal(error)).toBe(refused);
    expect(String(error)).not.toContain("stripe text");
  });

  it("a lost answer is never taken for a refusal", async () => {
    const error = await gatewayWith("unreachable")
      .gateway.subscriptions!.startSubscription(INPUT)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(isProviderRefusal(error)).toBe(false);
    expect(String(error)).not.toContain("connection text");
  });

  it.each([{ livemode: true }, { mode: "payment" }, { id: undefined }, { status: "other" }])(
    "does not take %j for a test-mode subscription page",
    async (more) => {
      await expect(gatewayWith({ body: { ...SESSION, ...more } }).gateway.subscriptions!.startSubscription(INPUT)).rejects.toThrow("PROVIDER_ERROR");
    },
  );

  it("is not offered with a live key", () => {
    expect(gatewayWith({}, "production").gateway.subscriptions).toBeUndefined();
  });
});

describe("a signed notice about the page", () => {
  const read = async (body: object, environment = "sandbox") => {
    const raw = JSON.stringify(body);
    const t = Math.floor(Date.now() / 1000);
    const headers = new Headers({ "stripe-signature": `t=${t},v1=${toHex(await hmacSha256(SIGNING, `${t}.${raw}`))}` });
    return gatewayWith({}, environment).gateway.verifySubscriptionWebhook!(raw, headers);
  };
  const event = (more: object = {}, session: object = {}) => ({
    id: "evt_1",
    type: "checkout.session.completed",
    created: 1_800_000_000,
    livemode: false,
    data: { object: { ...SESSION, status: "complete", subscription: "sub_1", ...session } },
    ...more,
  });

  it("is read into the neutral shape", async () => {
    const notice = { type: "completed", startId: "substart_1", sessionId: "cs_test_1", subscriptionId: "sub_1", customerId: "cus_1", live: false };
    expect(await read(event())).toEqual({ kind: "start", notice });
    expect(await read(event({ type: "checkout.session.expired" }, { subscription: null }))).toEqual({
      kind: "start",
      notice: { ...notice, type: "expired", subscriptionId: null },
    });
  });

  it("is ignored in the other mode, without a mode, without our reference and for a page for one payment", async () => {
    expect(await read(event({ livemode: true }))).toEqual({ kind: "ignored" });
    expect(await read(event({ livemode: undefined }))).toEqual({ kind: "ignored" });
    expect(await read(event(), "production")).toEqual({ kind: "ignored" });
    expect(await read(event({}, { client_reference_id: null }))).toEqual({ kind: "ignored" });
    expect(await read(event({}, { mode: "payment" }))).toEqual({ kind: "ignored" });
  });
});

describe("what Stripe definitely does not have", () => {
  const missing = (param: string) => ({ error: { type: "invalid_request_error", code: "resource_missing", param, message: "No such thing: secret text" } });
  const unknown = async (answer: { status?: number; body?: unknown } | "unreachable", call: "fetchStart" | "fetchSubscription" | "startSubscription") => {
    const { subscriptions } = gatewayWith(answer).gateway;
    const asked = call === "startSubscription" ? subscriptions!.startSubscription(INPUT) : subscriptions![call]("cs_test_1");
    const error: unknown = await asked.catch((e: unknown) => e);
    expect(String(error)).not.toContain("secret text");
    return providerUnknown(error);
  };

  it("is only what its own error says, never a wrong key, an outage or a bare 404", async () => {
    expect(await unknown({ status: 404, body: missing("session") }, "fetchStart")).toBe("asked");
    expect(await unknown({ status: 404, body: missing("id") }, "fetchSubscription")).toBe("asked");
    expect(await unknown({ status: 400, body: missing("customer") }, "startSubscription")).toBe("customer");
    expect(await unknown({ status: 400, body: missing("line_items[0][price]") }, "startSubscription")).toBeNull();
    for (const answer of [
      { status: 404 },
      { status: 404, body: { error: "x" } },
      { status: 401, body: missing("session") },
      { status: 500 },
      "unreachable",
    ] as const)
      expect(await unknown(answer, "fetchStart"), JSON.stringify(answer)).toBeNull();
  });

  it("a replaced customer is made with another key than the first", async () => {
    const { gateway, sent } = gatewayWith({ body: { id: "cus_2" } });
    await gateway.subscriptions!.createCustomer({ workspaceId: "ws_a" });
    await gateway.subscriptions!.createCustomer({ workspaceId: "ws_a", replaces: "cus_1" });
    expect(sent.map((s) => s.headers.get("idempotency-key"))).toEqual(["subcustomer:ws_a", "subcustomer:ws_a:cus_1"]);
  });
});

describe("the state of a subscription", () => {
  const SUBSCRIPTION = { id: "sub_1", object: "subscription", livemode: false, customer: "cus_1", ended_at: null };
  const read = async (more: object) => gatewayWith({ body: { ...SUBSCRIPTION, ...more } }).gateway.subscriptions!.fetchSubscription("sub_1");

  it.each(["canceled", "incomplete_expired"])("%s: it has ended", async (status) => {
    expect(await read({ status, ended_at: 1_798_600_000 })).toEqual({
      subscriptionId: "sub_1",
      customerId: "cus_1",
      ended: true,
      endedAt: new Date(1_798_600_000_000).toISOString(),
      endsAt: null,
      renews: false,
    });
    expect(await read({ status })).toMatchObject({ ended: true, endedAt: null });
  });

  it.each(["incomplete", "trialing", "active", "past_due", "unpaid", "paused", "something_new"])("%s: it has not", async (status) => {
    expect(await read({ status, canceled_at: 1_798_600_000 })).toMatchObject({ ended: false });
  });

  it("another subscription, live mode or no status is an error", async () => {
    for (const wrong of [{ id: "sub_2", status: "canceled" }, { livemode: true, status: "canceled" }, {}])
      await expect(read(wrong)).rejects.toThrow("PROVIDER_ERROR");
  });
});

describe("canceling, resuming, closing a page and the portal at Stripe", () => {
  const T = 1_798_600_000;
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const RUNNING = { id: "sub_1", livemode: false, customer: "cus_1", status: "active", items: { data: [{ current_period_end: T }] } };
  const read = async (more: object) => gatewayWith({ body: { ...RUNNING, ...more } }).gateway.subscriptions!.fetchSubscription("sub_1");

  it("a planned end is read however it is set, and only one in this period stops the renewals", async () => {
    expect(await read({})).toMatchObject({ ended: false, endsAt: null, renews: true });
    expect(await read({ cancel_at_period_end: true })).toMatchObject({ endsAt: iso(T), renews: false });
    expect(await read({ cancel_at_period_end: true, items: {}, current_period_end: T })).toMatchObject({ endsAt: iso(T), renews: false });
    expect(await read({ cancel_at: T })).toMatchObject({ endsAt: iso(T), renews: false });
    expect(await read({ cancel_at: T + 1 })).toMatchObject({ endsAt: iso(T + 1), renews: true });
    expect(await read({ status: "canceled", cancel_at_period_end: true })).toMatchObject({ ended: true, endsAt: null, renews: false });
    await expect(read({ cancel_at_period_end: true, items: {} })).rejects.toThrow("PROVIDER_ERROR");
  });

  it("each POST has its own key, a DELETE has none, and all go to Stripe with its version", async () => {
    const { gateway, sent } = gatewayWith({ body: { ...RUNNING, cancel_at_period_end: true } });
    const calls = gateway.subscriptions!;
    await calls.endAtPeriodEnd({ subscriptionId: "sub_1", attemptId: "t1" });
    await calls.endNow("sub_1");
    await calls.resume({ subscriptionId: "sub_1", attemptId: "t2" });
    await calls.expireStart({ sessionId: "cs_1", attemptId: "t3" });
    expect(sent.map((s) => [s.method, s.url.replace("https://api.stripe.com/v1", ""), s.form, s.headers.get("idempotency-key")])).toEqual([
      ["POST", "/subscriptions/sub_1", { cancel_at_period_end: "true" }, "subend:sub_1:t1"],
      ["DELETE", "/subscriptions/sub_1", {}, null],
      ["GET", "/subscriptions/sub_1", {}, null],
      ["POST", "/subscriptions/sub_1", { cancel_at_period_end: "false" }, "subresume:sub_1:t2"],
      ["POST", "/checkout/sessions/cs_1/expire", {}, "subexpire:cs_1:t3"],
    ]);
    expect(sent.every((s) => s.headers.get("stripe-version") === STRIPE_SUBSCRIPTIONS_API_VERSION)).toBe(true);
  });

  it("a resume clears an end that is set as a date, and changes nothing when none is planned", async () => {
    const forms = async (more: object) => {
      const { gateway, sent } = gatewayWith({ body: { ...RUNNING, ...more } });
      await gateway.subscriptions!.resume({ subscriptionId: "sub_1", attemptId: "t" });
      return sent.filter((s) => s.method === "POST").map((s) => s.form);
    };
    expect(await forms({ cancel_at: T })).toEqual([{ cancel_at: "" }]);
    expect(await forms({})).toEqual([]);
    expect(await forms({ cancel_at: T + 1 })).toEqual([]); // a later period: the owner's own end
  });

  const PORTAL = {
    url: "https://billing.stripe.com/p/session/x",
    livemode: false,
    customer: "cus_1",
    configuration: { features: { subscription_update: { enabled: false } } },
  };
  const open = (body: object) =>
    gatewayWith({ body }).gateway.subscriptions!.createPortalLink({ customerId: "cus_1", returnUrl: "https://app.example/", attemptId: "t" });

  it("the portal is for the customer that was named, and says whether plans can be changed there", async () => {
    expect(await open(PORTAL)).toEqual({ url: PORTAL.url, planChanges: false });
    expect(await open({ ...PORTAL, configuration: { features: { subscription_update: { enabled: true } } } })).toMatchObject({ planChanges: true });
    const { gateway, sent } = gatewayWith({ body: PORTAL });
    await gateway.subscriptions!.createPortalLink({ customerId: "cus_1", returnUrl: "https://app.example/", attemptId: "t" });
    expect(sent[0]!.form).toEqual({ customer: "cus_1", return_url: "https://app.example/", "expand[]": "configuration" });
  });

  it.each([
    { customer: "cus_2" },
    { livemode: true },
    { url: "http://x.example" },
    { url: null },
    { configuration: "bpc_1" },
    { configuration: { features: {} } },
  ])("an answer with %j is an error", async (wrong) => {
    await expect(open({ ...PORTAL, ...wrong })).rejects.toThrow("PROVIDER_ERROR");
  });
});
