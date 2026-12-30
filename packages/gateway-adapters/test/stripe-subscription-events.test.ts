// Story 14.11: Stripe's subscription events, with locally signed bodies. No call to Stripe and no real key.
import { describe, expect, it } from "vitest";
import { createStripeGatewayCore } from "../src/stripe-core.ts";
import { hmacSha256, toHex } from "../src/webhook-signature.ts";

const SECRET = "whsec_local_fixture";
const NOW = Date.UTC(2026, 11, 30);
const T0 = Date.UTC(2026, 11, 1) / 1000;
const T1 = Date.UTC(2027, 0, 1) / 1000;
const core = createStripeGatewayCore({
  call: () => Promise.reject(new Error("no call expected")),
  webhookSecret: SECRET,
  providerError: (message) => new Error(message),
  now: () => NOW,
});
async function read(body: unknown, options: { secret?: string; at?: number; tamper?: string } = {}) {
  const raw = JSON.stringify(body);
  const t = Math.floor((options.at ?? NOW) / 1000);
  const signature = toHex(await hmacSha256(options.secret ?? SECRET, `${t}.${raw}`));
  return core.verifySubscriptionWebhook!(raw + (options.tamper ?? ""), new Headers({ "stripe-signature": `t=${t},v1=${signature}` }));
}
const line = { type: "subscription", proration: false, period: { start: T0, end: T1 } };
const invoice = (more: object = {}) => ({
  customer: "cus_a",
  subscription: "sub_a",
  billing_reason: "subscription_cycle",
  status: "paid",
  amount_paid: 4900,
  currency: "inr",
  period_start: T0 - 86_400 * 30,
  period_end: T0,
  lines: { data: [line] },
  ...more,
});
const event = (type: string, object: unknown) => ({ id: "evt_1", type, created: T0 + 60, data: { object } });
const PAID = {
  kind: "subscription",
  event: {
    eventId: "evt_1",
    type: "paid",
    occurredAt: "2026-12-01T00:01:00.000Z",
    subscriptionId: "sub_a",
    customerId: "cus_a",
    period: { start: "2026-12-01T00:00:00.000Z", end: "2027-01-01T00:00:00.000Z" },
    amountMinor: 4900,
    currency: "INR",
  },
};

describe("Stripe subscription events", () => {
  it("reads a paid renewal in the older and the current payload shape", async () => {
    expect(await read(event("invoice.paid", invoice()))).toEqual(PAID);
    const current = invoice({
      subscription: undefined,
      parent: { type: "subscription_details", subscription_details: { subscription: "sub_a" } },
      lines: { data: [{ period: line.period, parent: { type: "subscription_item_details", subscription_item_details: { proration: false } } }] },
    });
    expect(await read(event("invoice.paid", current))).toEqual(PAID);
  });

  it("reads a failed charge and an ended subscription", async () => {
    const failed = await read(event("invoice.payment_failed", invoice({ status: "open", amount_paid: 0 })));
    expect(failed).toMatchObject({ kind: "subscription", event: { type: "payment_failed", period: PAID.event.period } });
    expect(await read(event("customer.subscription.deleted", { id: "sub_a", customer: "cus_a" }))).toMatchObject({
      kind: "subscription",
      event: { type: "canceled", subscriptionId: "sub_a" },
    });
  });

  it("refuses a wrong secret, a changed body and an old signature", async () => {
    const body = event("invoice.paid", invoice());
    for (const options of [{ secret: "whsec_other" }, { tamper: " " }, { at: NOW - 6 * 60_000 }])
      expect(await read(body, options)).toEqual({ kind: "invalid" });
    expect(await core.verifySubscriptionWebhook!(JSON.stringify(body), new Headers())).toEqual({ kind: "invalid" });
  });

  it("reports a payment whose period it cannot read, with no period, so it is refused in sight", async () => {
    for (const more of [
      { billing_reason: "manual" },
      { billing_reason: "subscription_update" },
      { lines: { data: [{ ...line, proration: true }] } },
      { lines: { data: [line, { ...line, period: { start: T0, end: T1 + 86_400 } }] } },
      { lines: { data: [] } },
    ])
      expect(await read(event("invoice.paid", invoice(more))), JSON.stringify(more)).toEqual({ ...PAID, event: { ...PAID.event, period: undefined } });
  });

  it("ignores unpaid, free and unrelated events, and a failed charge whose period it cannot read", async () => {
    // A trial, a full coupon or a customer balance: the invoice is "paid", and no money was received.
    for (const reason of ["subscription_create", "subscription_cycle"])
      expect(await read(event("invoice.paid", invoice({ billing_reason: reason, amount_paid: 0 }))), reason).toEqual({ kind: "ignored" });
    for (const more of [{ billing_reason: "subscription_update", amount_paid: 0 }, { status: "open" }, { subscription: null }, { customer: null }])
      expect(await read(event("invoice.paid", invoice(more))), JSON.stringify(more)).toEqual({ kind: "ignored" });
    expect(await read(event("invoice.payment_succeeded", invoice()))).toEqual({ kind: "ignored" });
    expect(await read(event("invoice.payment_failed", invoice({ billing_reason: "manual" })))).toEqual({ kind: "ignored" });
  });

  it("a changed subscription is only named: what the event says about it may be old", async () => {
    const changed = { id: "sub_1", customer: "cus_1", cancel_at_period_end: true };
    expect(await read(event("customer.subscription.updated", changed))).toEqual({ kind: "changed", subscriptionId: "sub_1" });
    expect(await read(event("customer.subscription.updated", {}))).toEqual({ kind: "ignored" });
  });
});
