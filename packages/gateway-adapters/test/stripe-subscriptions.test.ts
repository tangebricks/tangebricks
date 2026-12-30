// Story 14.12: starting a subscription at Stripe. The answers are made from Stripe's documentation, not recorded, and the keys
// are made up. No call to Stripe.
import { describe, expect, it } from "vitest";
import type { SubscriptionStartInput } from "@tangebricks/sdk";
import { isProviderRefusal } from "@tangebricks/sdk";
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
