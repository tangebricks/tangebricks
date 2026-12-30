# Payments (beta)

**Payments are in beta, and test mode only.** Do not take real money with Tangebricks yet. No real payment has been
taken through it.

## What works without a provider

The credit wallet (`credit-wallet`) and plans (`subscription-plans`) are in `reference-ai-saas`, and they work with no
payment provider at all:

- Workspaces hold credits, spend them, and see their balance and history.
- The LLM gateway and usage metering charge credits.
- Free plans work: a workspace starts on the default plan, which must be free.

What needs a provider is buying: creating a payment order, and a paid plan change. Without a provider, or without a
currency, those routes answer 503 `NOT_CONFIGURED`:

```json
{ "error": "NOT_CONFIGURED: no payment gateway or payment currency is configured; no order was created or verified.", "code": "NOT_CONFIGURED" }
```

Nothing is created and nothing is charged. This is the default, and it is not a fault.

## Trying payments in test mode

The wallet and plans take payments through Cashfree or Stripe by configuration, with no code of your own. Nothing is on
by default. Use test mode only.

| Setting | Value for test mode |
|---|---|
| `paymentProvider` | `cashfree` or `stripe` |
| `paymentEnvironment` | `sandbox` (test mode). With a provider and no environment, the routes answer 503. |
| `paymentCurrency` | an ISO 4217 code, such as `INR` |
| `publicOrigin` | the app's public `https://` address, so the provider can reach its webhooks |

The keys are Worker secrets, never settings. `.dev.vars.example` lists them, empty:

| Secret | What it is |
|---|---|
| `PX_PAYMENT_KEY_ID` | Cashfree's App ID (not used by Stripe) |
| `PX_PAYMENT_SECRET_KEY` | the provider's secret key; for Stripe a `sk_test_...` key in `sandbox` (a `sk_live_` key is refused there) |
| `PX_WALLET_WEBHOOK_SECRET` | Stripe only: the wallet's webhook endpoint signing secret |
| `PX_PLANS_WEBHOOK_SECRET` | Stripe only: the plans brick's webhook endpoint signing secret |
| `PX_PAYMENT_WEBHOOK_SECRET` | Stripe only: the shared fallback when a brick's own webhook secret is unset |

Set them in `.dev.vars` locally, and with `npx wrangler secret put <NAME>` on the deployed Worker. A configured provider
that lacks a secret or a setting answers 503 `NOT_CONFIGURED` and names only what is missing.

## How a payment is credited

- Credits and paid plans are granted only by the provider's **signed webhook**, after the brick fetches the order from
  the provider again and finds it paid, for exactly the stored amount, currency and customer. A return URL or a client's
  "verify" call never credits anything.
- Each order is applied once, however often the provider delivers its webhook.
- A forged, unsigned or stale webhook is refused (401). A mismatch is refused (409), and nothing is credited.

## Recurring plans: what happens when a renewal is not paid

This part is newer than the rest, and is not complete. subscription-plans 4.4.0 reads Stripe's signed events for a
recurring subscription and keeps the workspace's plan in step:

- a paid renewal extends the plan;
- a failed charge makes it `past_due`. The customer keeps everything for `pastDueGraceDays` (3 days by default), and with
  `dunningEmails` on, the people who manage billing get an email at each step;
- if nothing is paid by then, the workspace goes to the default plan. A later payment for a running period brings the plan
  back.

**Starting one** is there for Stripe's test mode only, behind the setting `recurringSubscriptions` (off by default). It was written
from Stripe's documentation and has not been run against Stripe yet; a live key is refused.

**Canceling, resuming and the customer portal** come with the same setting, and were not run against Stripe either. A cancel is a success only once Stripe has
confirmed it. For a subscription your own code linked, with the setting off, a cancel and a switch to a free plan change the plan in
the app only, while Stripe goes on charging: cancel at Stripe too.

**What is not there yet:** changing the plan of a running subscription. A payment with a coupon, tax or proration is not
applied to the plan; platform operators see it at `GET /plans/unapplied-payments` until your code settles it. Cashfree subscriptions are not supported.

How to turn it on, and what your customer sees at each step:
[subscription-plans README](../bricks/subscription-plans/README.md#past-due-plans-dunning-emails-and-plan-gates-beta-story-1411).
Every rule: [the design note](billing-past-due.md).

## Read before you configure

- [credit-wallet README](../bricks/credit-wallet/README.md): "Taking real payments by configuration" has every setting,
  secret and webhook rule.
- [subscription-plans README](../bricks/subscription-plans/README.md): "Paid plan changes" covers checkout and plan
  credits.
- [gateway-adapters README](../packages/gateway-adapters/README.md): the provider adapters behind the
  `PaymentGateway` interface.
- The [brick reference](bricks/README.md) has each brick's tier and test results.

Sources: the README's status lines, and the credit-wallet, subscription-plans and gateway-adapters READMEs.
