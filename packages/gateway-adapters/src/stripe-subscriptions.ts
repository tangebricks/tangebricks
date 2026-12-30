import type { SubscriptionGateway, SubscriptionStartState, SubscriptionState } from "@tangebricks/sdk";
import { STRIPE_UNSUPPORTED_CURRENCIES } from "./stripe-core.ts";
import { idOf, isoOf, object } from "./stripe-subscription-events.ts";

/**
 * Story 14.12 (beta, test mode): recurring subscriptions through Stripe's hosted Checkout page. Written from Stripe's
 * documentation for the API version below; not yet run against Stripe.
 *
 * Every POST carries an idempotency key made from the brick's own id, so a repeat of the same call answers what the first
 * one did for at least a day.
 */
export const STRIPE_SUBSCRIPTIONS_API_VERSION = "2026-12-16.endive";

export interface StripeSubscriptionsOptions {
  baseUrl: string;
  secretKey: string;
  /** A fetch that follows no redirect: the key is in a header. */
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Builds the error a failure throws: no provider text, no secret. */
  providerError: (message: string, status: number) => Error;
}

/** Answers after which nothing was made. 409 is a call with the same key that is still running, and 429 can be tried again. */
const REFUSED = new Set([400, 401, 402, 403, 404]);

/** What a refusal says Stripe does not have. Only its own error object counts: a 404 of something in between says nothing. */
async function unknownOf(response: Response, asked: boolean): Promise<"asked" | "customer" | null> {
  const { error } = object(await response.json().catch(() => null));
  const { code, param } = object(error);
  if (code !== "resource_missing") return null;
  if (asked) return response.status === 404 ? "asked" : null;
  return param === "customer" ? "customer" : null;
}

export function createStripeSubscriptions(options: StripeSubscriptionsOptions): SubscriptionGateway {
  const send = async (what: string, path: string, post?: { form: Record<string, string>; idempotencyKey: string }): Promise<Record<string, unknown>> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.secretKey}`,
      accept: "application/json",
      "stripe-version": STRIPE_SUBSCRIPTIONS_API_VERSION,
    };
    let response: Response;
    try {
      response = await options.fetch(`${options.baseUrl}${path}`, {
        method: post ? "POST" : "GET",
        headers: post ? { ...headers, "content-type": "application/x-www-form-urlencoded", "idempotency-key": post.idempotencyKey } : headers,
        ...(post ? { body: new URLSearchParams(post.form).toString() } : {}),
      });
    } catch {
      throw options.providerError(`PROVIDER_ERROR: Stripe ${what} could not be reached`, 0);
    }
    if (response.status < 200 || response.status >= 300) {
      const error = options.providerError(`PROVIDER_ERROR: Stripe ${what} answered HTTP ${response.status}`, response.status);
      throw REFUSED.has(response.status) ? Object.assign(error, { refused: true, unknown: await unknownOf(response, !post) }) : error;
    }
    try {
      return object(await response.json());
    } catch {
      throw options.providerError(`PROVIDER_ERROR: Stripe ${what} answered no JSON`, response.status);
    }
  };

  const stateOf = (what: string, session: Record<string, unknown>): SubscriptionStartState => {
    const sessionId = idOf(session.id);
    const { status, url } = session;
    if (!sessionId || session.mode !== "subscription" || session.livemode !== false || (status !== "open" && status !== "complete" && status !== "expired"))
      throw options.providerError(`PROVIDER_ERROR: Stripe ${what} answered no test-mode subscription page`, 200);
    const page = status === "open" && typeof url === "string" && url.startsWith("https://") ? url : null;
    return { sessionId, status, url: page, subscriptionId: idOf(session.subscription), customerId: idOf(session.customer) };
  };

  return {
    async createCustomer({ workspaceId, replaces }) {
      const form = { "metadata[workspace_id]": workspaceId };
      // A replaced one needs another key: the first key would answer the customer that is gone.
      const idempotencyKey = `subcustomer:${workspaceId}${replaces ? `:${replaces}` : ""}`;
      const customerId = idOf((await send("createCustomer", "/customers", { form, idempotencyKey })).id);
      if (!customerId) throw options.providerError("PROVIDER_ERROR: Stripe createCustomer answered no customer", 200);
      return { customerId };
    },

    async startSubscription(input) {
      if (STRIPE_UNSUPPORTED_CURRENCIES.includes(input.currency.toUpperCase()))
        throw Object.assign(options.providerError("NOT_SUPPORTED: Stripe's amounts in this currency are not in its minor unit", 0), { refused: true });
      const form = {
        mode: "subscription",
        customer: input.customerId,
        client_reference_id: input.startId,
        "line_items[0][quantity]": "1",
        "line_items[0][price_data][currency]": input.currency.toLowerCase(),
        "line_items[0][price_data][unit_amount]": String(input.amountMinor),
        "line_items[0][price_data][recurring][interval]": input.interval,
        "line_items[0][price_data][product_data][name]": input.planName,
        "subscription_data[metadata][start_id]": input.startId,
        // The payment has to be exactly the plan's price, so nothing on the page may change it. The account's own setting
        // could otherwise let the customer pay in another currency.
        "adaptive_pricing[enabled]": "false",
        allow_promotion_codes: "false",
        success_url: input.returnUrl,
        cancel_url: input.returnUrl,
        expires_at: String(Math.floor(Date.parse(input.expiresAt) / 1000)),
      };
      return stateOf("startSubscription", await send("startSubscription", "/checkout/sessions", { form, idempotencyKey: `substart:${input.startId}` }));
    },

    fetchStart: async (sessionId) => stateOf("fetchStart", await send("fetchStart", `/checkout/sessions/${encodeURIComponent(sessionId)}`)),

    async fetchSubscription(subscriptionId): Promise<SubscriptionState> {
      const found = await send("fetchSubscription", `/subscriptions/${encodeURIComponent(subscriptionId)}`);
      const { status } = found;
      if (idOf(found.id) !== subscriptionId || found.livemode !== false || typeof status !== "string")
        throw options.providerError("PROVIDER_ERROR: Stripe fetchSubscription answered no test-mode subscription", 200);
      return {
        subscriptionId,
        customerId: idOf(found.customer),
        // The two states a subscription never leaves. An `unpaid` or `paused` one can still charge again.
        ended: status === "canceled" || status === "incomplete_expired",
        endedAt: isoOf(found.ended_at),
      };
    },
  };
}
