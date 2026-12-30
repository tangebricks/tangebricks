import { NotConfiguredError, createPublicUrlFetch } from "@tangebricks/sdk";
import type { BaseFetcher, HostResolver, PaymentGateway } from "@tangebricks/sdk";
import { createCashfreePaymentGateway } from "./cashfree-payment-gateway.ts";
import { createStripeGatewayCore } from "./stripe-core.ts";
import type { StripeCall } from "./stripe-core.ts";
import { createStripeSubscriptions } from "./stripe-subscriptions.ts";

/**
 * Story 3.6: a real payment gateway chosen by configuration, for an assembled app. A brick's settings name the provider
 * and its environment; the keys are Worker secrets read from the request's `env`, never settings, vars or logs. There is
 * no fake and no default provider: an empty provider, a missing key or a key for the other environment is
 * NOT_CONFIGURED, and the brick answers 503.
 *
 * The assembler hands `resolvePaymentGateway` to a brick that declares it (a `$import` route option); the brick calls it
 * per request with its own settings, its `env`, its webhook URL and the customer's phone (Cashfree needs one).
 */

/** The Worker secrets the configured gateway reads. Each brick that takes payments declares them (optional). */
export const PAYMENT_SECRET_NAMES = Object.freeze({
  /** Cashfree: the App ID (`x-client-id`). Not used by Stripe. */
  keyId: "PX_PAYMENT_KEY_ID",
  /** Cashfree: the secret key (`x-client-secret`, which also signs its webhooks). Stripe: the secret key (`sk_test_...`). */
  secretKey: "PX_PAYMENT_SECRET_KEY",
  /** Stripe: the webhook endpoint's signing secret (`whsec_...`). Not used by Cashfree. */
  webhookSecret: "PX_PAYMENT_WEBHOOK_SECRET",
});

/** The providers this module can build. */
export const PAYMENT_PROVIDERS: readonly string[] = Object.freeze(["cashfree", "stripe"]);

/** The Cashfree PG API version the adapter's request and response shapes follow. */
export const CASHFREE_API_VERSION = "2023-08-01";

const STRIPE_API_BASE = "https://api.stripe.com/v1";

export interface PaymentGatewayRequest {
  /** The brick's provider setting: "cashfree" or "stripe". Empty means no provider (NOT_CONFIGURED). */
  provider: string | undefined;
  /** The brick's environment setting: "sandbox" (test mode) or "production" (live). Production is never assumed. */
  environment: string | undefined;
  /** The Worker's env, where the secrets are. */
  env: unknown;
  /** The https URL of the brick's own webhook route; Cashfree is told to notify it about every order. */
  notifyUrl: string;
  /** The paying customer's phone number (Cashfree refuses an order without one). Only createOrder reads it. */
  customerPhone?: string | undefined;
  /**
   * The brick's own Worker secret for its webhook endpoint's signing secret (Stripe), such as `PX_CHECKOUT_WEBHOOK_SECRET`.
   * Each Stripe endpoint has its own signing secret, so two bricks taking Stripe webhooks need two. When the brick's
   * secret is unset, the shared `PX_PAYMENT_WEBHOOK_SECRET` is used.
   */
  webhookSecretName?: string | undefined;
  /** Tests only: the fetch the egress guard wraps, host resolution and the webhook clock. */
  fetch?: BaseFetcher;
  resolveHost?: HostResolver | null;
  now?: () => number;
}

/** A configured gateway's failure with a code a brick can map to an answer (never a key or a provider's text). */
export class PaymentConfigError extends Error {
  readonly code: "CUSTOMER_DETAILS_REQUIRED";
  constructor(message: string) {
    super(`CUSTOMER_DETAILS_REQUIRED: ${message}`);
    this.name = "PaymentConfigError";
    this.code = "CUSTOMER_DETAILS_REQUIRED";
  }
}

/** The type of `resolvePaymentGateway`, which a brick takes as a route option. */
export type PaymentGatewayResolver = (request: PaymentGatewayRequest) => PaymentGateway;

const secretOf = (env: unknown, name: string): string => {
  const value = env && typeof env === "object" ? (env as Record<string, unknown>)[name] : undefined;
  return typeof value === "string" ? value.trim() : "";
};

/** A phone number Cashfree takes: digits with an optional leading +, 8 to 15 digits. */
export const CUSTOMER_PHONE = /^\+?[0-9]{8,15}$/;

/**
 * Builds the gateway for one request. Throws NotConfiguredError (naming what is missing, never a value) when the
 * provider, the environment or a key is missing, unknown or meant for the other environment.
 */
export const resolvePaymentGateway: PaymentGatewayResolver = (request) => {
  const provider = (request.provider ?? "").trim();
  const environment = (request.environment ?? "").trim();
  if (provider === "") throw new NotConfiguredError("no payment provider is configured (the paymentProvider setting is empty)");
  if (!PAYMENT_PROVIDERS.includes(provider)) throw new NotConfiguredError(`unknown payment provider (expected ${PAYMENT_PROVIDERS.join(" or ")})`);
  if (environment !== "sandbox" && environment !== "production") {
    throw new NotConfiguredError('the payment environment must be "sandbox" or "production"; production is never assumed');
  }
  const secretKey = secretOf(request.env, PAYMENT_SECRET_NAMES.secretKey);

  if (provider === "cashfree") {
    const keyId = secretOf(request.env, PAYMENT_SECRET_NAMES.keyId);
    const missing = [!keyId && PAYMENT_SECRET_NAMES.keyId, !secretKey && PAYMENT_SECRET_NAMES.secretKey].filter(Boolean);
    if (missing.length > 0) throw new NotConfiguredError(`Cashfree needs the Worker secret(s) ${missing.join(", ")}`);
    return createCashfreePaymentGateway({
      environment,
      clientId: keyId,
      clientSecret: secretKey,
      apiVersion: CASHFREE_API_VERSION,
      notifyUrl: request.notifyUrl,
      customerDetails: () => {
        const phone = (request.customerPhone ?? "").trim();
        if (!CUSTOMER_PHONE.test(phone)) throw new PaymentConfigError("Cashfree needs the customer's phone number (customerPhone) to create an order");
        return { customer_phone: phone };
      },
      ...(request.fetch ? { fetch: request.fetch } : {}),
      ...(request.resolveHost !== undefined ? { resolveHost: request.resolveHost } : {}),
      ...(request.now ? { now: request.now } : {}),
    });
  }

  // Stripe: the key's own mode must be the configured environment, so a live key never runs as "sandbox" or the reverse.
  const ownSecretName = request.webhookSecretName && /^[A-Z][A-Z0-9_]{0,63}$/.test(request.webhookSecretName) ? request.webhookSecretName : undefined;
  const webhookSecret = (ownSecretName ? secretOf(request.env, ownSecretName) : "") || secretOf(request.env, PAYMENT_SECRET_NAMES.webhookSecret);
  const missing = [
    !secretKey && PAYMENT_SECRET_NAMES.secretKey,
    !webhookSecret && (ownSecretName ? `${ownSecretName} (or ${PAYMENT_SECRET_NAMES.webhookSecret})` : PAYMENT_SECRET_NAMES.webhookSecret),
  ].filter(Boolean);
  if (missing.length > 0) throw new NotConfiguredError(`Stripe needs the Worker secret(s) ${missing.join(", ")}`);
  const mode = /^(sk|rk)_(test|live)_/.exec(secretKey)?.[2];
  if (mode !== (environment === "sandbox" ? "test" : "live")) {
    throw new NotConfiguredError(
      `the Stripe secret key is not a ${environment === "sandbox" ? "test-mode" : "live-mode"} key for the "${environment}" environment`,
    );
  }
  const guarded = createPublicUrlFetch(request.fetch ?? ((url, init) => fetch(url, init)), {
    ...(request.resolveHost !== undefined ? { resolveHost: request.resolveHost } : {}),
    // The key travels in a header a cross-origin redirect would not strip, so no redirect is ever followed.
    maxRedirects: 0,
  });
  const call: StripeCall = async (operation, args, { idempotencyKey }) => {
    const auth = { authorization: `Bearer ${secretKey}`, accept: "application/json" };
    let response: Response;
    try {
      if (operation === "createPaymentIntent") {
        const form = new URLSearchParams();
        form.set("amount", String(args.amount));
        form.set("currency", String(args.currency));
        const metadata = (args.metadata ?? {}) as { order_id?: unknown; customer_id?: unknown };
        form.set("metadata[order_id]", String(metadata.order_id));
        form.set("metadata[customer_id]", String(metadata.customer_id));
        response = await guarded(`${STRIPE_API_BASE}/payment_intents`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/x-www-form-urlencoded", ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
          body: form.toString(),
        });
      } else {
        response = await guarded(`${STRIPE_API_BASE}/payment_intents/${encodeURIComponent(String(args.intentId))}`, { method: "GET", headers: auth });
      }
    } catch {
      throw new NotConfiguredError(`Stripe ${operation} could not be reached`, "PROVIDER_ERROR");
    }
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, body };
  };
  const providerError = (message: string, status: number) =>
    Object.assign(new NotConfiguredError(message.replace(/^PROVIDER_ERROR: /, ""), "PROVIDER_ERROR"), { status });
  const core = createStripeGatewayCore({ call, webhookSecret, providerError, live: mode === "live", ...(request.now ? { now: request.now } : {}) });
  // Story 14.12 (beta): recurring subscriptions are started with a test-mode key only.
  return mode === "test" ? { ...core, subscriptions: createStripeSubscriptions({ baseUrl: STRIPE_API_BASE, secretKey, fetch: guarded, providerError }) } : core;
};
