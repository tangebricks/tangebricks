# @tangebricks/subscription-plans

Plans and each workspace's subscription: a platform-wide plan catalog with prices and features, one subscription per
workspace (provisioned on the default tier the first time it is read), feature and quota checks, and optional plan
credits granted through credit-wallet once per period.

Exports: `createPlanRoutes`, `createPlanEntitlementMiddleware`, `planEntitlementMiddleware`, `requireFeature`,
`PlanService`, `runPlanCreditSweep`, `confirmPlanOrder`, `parsePlanCatalog` and the types; in beta (story 14.11)
`requireEntitlement`, `requireLimit`, `checkEntitlement`, `linkProviderSubscription`, `changeLinkedTerms`,
`settleUnappliedPayment` and `runDunningSweep`. Tables:
`sub_plans` (global), `sub_subscriptions`, `sub_plan_orders`, `sub_provider_links`, `sub_provider_events`,
`sub_dunning_emails`, `sub_subscription_starts`, `sub_provider_customers` and `sub_pending_provider_events` (global: events no workspace is linked to yet). Every error answer is
`{ error: { code, message } }`.

## Using it

The brick is part of the Reference AI SaaS template (`presets/reference-ai-saas`). There it is mounted at `/api`; the
`/api/subscriptions` routes sit behind the workspace guard and act on the workspace named by `x-workspace-id` (the
caller must be a member). Sign in with core-auth first so `cookies.txt` holds the session.

Every cookie-authenticated `POST`, `PUT`, `PATCH` or `DELETE` below sends `Origin: $APP`: the app's CSRF guard refuses
a cookie-authenticated write from any other origin (403 `CSRF_ORIGIN_MISMATCH`), and curl sends no `Origin` by itself.
Reads and API-key (bearer) calls need none.

```sh
curl "$APP/api/plans" -b cookies.txt                                              # the public plan catalog
curl "$APP/api/subscriptions/current" -b cookies.txt -H "x-workspace-id: $WS"     # provisions the default tier once

# Owner or admin only. A retry to the plan the workspace already holds changes nothing.
curl -X POST "$APP/api/subscriptions/change" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS" \
  -H "Content-Type: application/json" -d '{"planId":"free"}'
curl -X POST "$APP/api/subscriptions/cancel" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS" \
  -H "Content-Type: application/json" -d '{"immediately":false}'

# A platform operator (PX_PLATFORM_OPERATORS) creates or updates a plan. Workspace roles cannot.
curl -X POST "$APP/api/plans" -b cookies.txt -H "Origin: $APP" -H "Content-Type: application/json" \
  -d '{"id":"pro","name":"Pro","priceCents":4900,"billingInterval":"month","features":{"deep_ai":true,"max_members":10}}'
```

Gate one of your routes on a plan feature:

```ts
import { requireFeature } from "@tangebricks/subscription-plans";

app.post("/api/ai/deep-analysis", requireFeature("deep_ai"), handler); // 403 FEATURE_NOT_AVAILABLE otherwise
```

- A switch to a priced plan is free only from a paid plan with the same interval that costs as much or more, by the prices
  both plans have now. The period keeps its end. Any other switch to a priced plan is 402 `PAYMENT_REQUIRED` and is paid for
  through `POST /subscriptions/checkout` (below): a dearer plan, and any plan with another interval, because a year, a month and
  a plan paid once cannot be compared by price. The new plan then starts at once and replaces the current one, whose remaining
  time is not carried over, so tell the customer before you open the payment page: the checkout answers it as `replaces_plan`. A plan that is set to cancel does not count as
  paid here. Where a linked subscription that is active and not set to cancel pays for the plan, the answer is 409
  `PLAN_MANAGED_BY_PROVIDER` instead. A plan id with no plan row is 404 `PLAN_NOT_FOUND`.
- With the `planCredits` setting (`"free:100,pro:1000"`) and credit-wallet enabled, each free plan's credits (a plan
  priced 0) are granted once per `creditPeriod`: when its plan is read, when its wallet is read or is short for a charge (so an AI call can
  be the first thing a new workspace does), and by the per-minute sweep. A suspended workspace gets none. A priced plan's credits are
  granted only with a verified payment (story 3.7, below).

## Paid plan changes (story 3.7)

A plan upgrade, and the credits that come with it, happen only after the payment provider confirms the payment through
a signed webhook. No client call, return URL, "verify" call, plan-change route or MCP tool upgrades a plan or grants a
priced plan's credits.

| Setting | Values | Default |
| --- | --- | --- |
| `planCatalog` | `plan:price:interval` entries, such as `free:0:month,pro:100:month` (price in the currency's minor unit) | empty |
| `paymentProvider` | `cashfree`, `stripe`, or empty (no provider) | empty |
| `paymentEnvironment` | `sandbox` or `production`; must be set with a provider | empty |
| `paymentCurrency` | an ISO 4217 code, such as `INR` | empty |
| `publicOrigin` | the app's public address, `https://host[:port]` | empty: the request's host, over https |

The Worker secrets are credit-wallet's (`PX_PAYMENT_KEY_ID`, `PX_PAYMENT_SECRET_KEY`; see its README), plus for Stripe
this brick's own endpoint signing secret `PX_PLANS_WEBHOOK_SECRET` (falling back to `PX_PAYMENT_WEBHOOK_SECRET`). The
assembler then passes `resolvePaymentGateway` from `@tangebricks/gateway-adapters/configured`; the brick never imports a provider
package. A host can pass its own `gateway` route option instead.

```sh
# Owner or admin (subscription-plans/subscriptions.change). Records a pending order for the plan's price; the plan does
# not change here. Cashfree needs customerPhone.
curl -X POST "$APP/api/subscriptions/checkout" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS" \
  -H "Content-Type: application/json" -d '{"planId":"pro","customerPhone":"9999999999"}'
# -> 201 { "order": { "orderId", "planId", "amountMinor", "currency", "status": "pending" }, "order_id", "payment_session_id",
#          "replaces_plan": { "plan_id", "paid_through" },    only when another paid plan would be given up
#          "other_subscriptions": ["sub_..."],                only when a recurring subscription has not ended (beta)
#          "open_checkouts": ["team"] }                       only when a checkout for another plan is still open
```

- **Plans by configuration.** Each `planCatalog` entry makes that plan exist with exactly that price and interval (its
  name and features are kept as an operator set them). `POST /plans` answers 409 `PLAN_CONFIGURED` for a declared plan;
  change the setting instead.
- **Default tier.** The default tier (`defaultTier`) must be a free plan. The routes refuse to build when `planCatalog`
  prices it above 0. Provisioning refuses a default plan priced above 0 and inserts nothing, so no workspace is ever put
  on a priced plan without a payment.
- **A plan canceled at once is given up.** Bought again, it starts when it is paid. After a cancel at the period's end it follows the period
  that still runs.
- **Checkout.** `POST /subscriptions/checkout { planId, customerPhone? }` records a pending plan order
  (`sub_plan_orders`) with the plan's current price, interval and `planCredits`, the configured currency and the caller,
  and creates the provider order for exactly that amount. Nothing about the subscription changes. Renewing the plan the workspace holds
  is allowed. When the workspace holds another plan paid once (or assigned by your code), the answer has `replaces_plan`: that plan ends as soon as this
  one is paid, and the time left until its `paid_through` is not carried over. It says how things stand at that moment.
  `open_checkouts` names the other plans with a checkout from the last 30 minutes that is not paid yet: if both are paid, the later payment
  counts, so ask the customer to finish only one. `other_subscriptions` lists the recurring subscriptions (beta, below) that have not ended at the
  provider: this payment does not end them, and they go on being charged unless they were canceled.

  | Answer | When |
  | --- | --- |
  | 404 `PLAN_NOT_FOUND` | the plan does not exist |
  | 400 `PLAN_NOT_PRICED` | a free plan: use `/subscriptions/change` |
  | 409 `PLAN_MANAGED_BY_PROVIDER` | a linked recurring subscription (beta, below) stays in force, so this plan would not be; or a subscription is being started (`START_PENDING`). |
  | 409 `CHECKOUT_PENDING` | a checkout for the same plan has waited less than 30 minutes for its payment. An older one no longer blocks, and is still applied if its payment arrives. |
  | 400 `CUSTOMER_DETAILS_REQUIRED` | Cashfree without a phone number |
  | 503 `NOT_CONFIGURED` or `NOTIFY_URL_UNAVAILABLE` | no payment configuration, or no public address (set `publicOrigin`) |
  | 502 | a provider error |

- **The verified webhook.** `POST /plans/webhook` is the provider's endpoint.
  - Cashfree is told to notify `https://<app>/api/plans/webhook` on each order. For Stripe, add an endpoint for that
    URL with `payment_intent.succeeded`.
  - It is outside the workspace guard, has no user, and is rate-limited per IP (`plans-webhook`).

  It answers each delivery as follows:

  | Situation | Answer | Effect |
  | --- | --- | --- |
  | Missing, forged or stale signature | 401 | Nothing changes. A warning is logged with no header, body or secret. |
  | Order this brick did not create or record (another brick's, or unknown) | 200 | Nothing changes. |
  | Provider does not show the order `PAID` yet (its webhook can arrive first) | 409 `PAYMENT_NOT_CONFIRMED` | Nothing changes. The provider retries. |
  | Provider unreachable | 502 | Nothing changes. The provider retries. |
  | Re-fetched order differs from the stored one (id, amount, currency or customer), or its plan no longer exists | 200 `verification_mismatch` | Order marked `mismatch` once: terminal, audited (`subscription.plan_payment_mismatch`). The log names the field only. It is never applied, and the provider is not asked to retry. |
  | Paid and matches | 200 | Applied at the price stored with the order, which is what the provider charged, and for the interval and credits stored with it, even if the plan was changed since. An order from before 5.0.0 has none stored: it gets the interval the plan had before its first change after the upgrade, and today's `planCredits`. |

  Applying is one D1 batch. It claims the order (`pending` to `applied`, with a fresh token) and switches the
  subscription only if the claim is this call's. The subscription gets:
  - the plan and status `active`, not set to cancel;
  - a paid period of one calendar month (clamped: Jan 31 plus a month is the end of February) or year. For a
    `one_time` plan, ten years. The interval is the one the checkout was started with.

  A renewal of the plan the workspace holds extends from the end of its running period; anything else starts now. A
  replayed or concurrent delivery finds the order claimed and answers 200 `already_processed`.
- **The credit refill.** After the switch, the plan's `planCredits`, as they were when the checkout started, are granted through credit-wallet under the ledger
  key `plan-credits:<plan>:order:<orderId>`, so each paid order adds its credits once however often the webhook
  arrives. credit-wallet refuses client idempotency keys starting with `plan-credits:` (400
  `IDEMPOTENCY_KEY_RESERVED`). Story 6.9: the grant passes `{ paid: true }`, so credit-wallet (2.1.0 and later) marks
  the row paid and its `hasPaid` answers true for the workspace from then on. A free plan's period grant is not paid.
  A paid plan with no `planCredits` grants nothing; its payment is recorded with credit-wallet's `markPaid` (key
  `plan-order:<orderId>`) instead, before the order is marked refilled, so a mark that fails is retried like a refill.

  A grant can fail: the workspace has no wallet and is not live, or the key is held by another operation (logged
  `plan_refill_key_reused`). The order then stays unrefilled. It is retried by a replayed webhook, and by the
  per-minute sweep after an hour (`refill_retry_after`). Stuck orders, such as a workspace that is gone, wait out their
  delay and cannot block newer ones. A plan with no credits grants nothing.
  Credits stored with an order stay due in the same way when the setting is turned off before they are granted.
- **When a paid period ends.** (A plan linked to a recurring subscription also has a grace period: see below.) A priced
  plan whose period has ended falls back to the default tier on the next read of
  the subscription. This covers a renewal that was not paid and a plan set to cancel at period end; a plan set to cancel
  keeps its features until then.
  - The row is rewritten to the default tier: `active`, ten years, not set to cancel.
  - The lapse is audited once (`subscription.plan_lapsed`).
  - Every entitlement read goes through that path: `GET /subscriptions/current`, the entitlement middleware,
    `requireFeature`, `hasFeature` and `getQuota`.
  - The write is conditional on the period end it read, so a renewal applied meanwhile is never undone.
  - No credit is taken back. Getting the plan back needs a new payment.
- **Free plans.** A new workspace on a plan priced 0 gets its credits once per period (`plan-credits:<plan>:<period>`),
  at most once even under concurrent reads, charges and repeated sweeps.
- **Free credits and the AI cap.** Free-plan credits are real credits. With llm-gateway's caps, the free users together
  can use up the app's global daily AI call cap (`dailyCallCap`), leaving none for paying workspaces that day. The
  per-workspace cap bounds each one. Its `planDailySpendCaps` setting caps
  what each plan's workspaces may spend a day in money (story 14.6); call caps per plan are not built.
- **Priced plans reached another way.** A paid workspace may still switch to a cheaper priced plan with the same interval with
  `POST /subscriptions/change` (the period end is kept), but that plan's credits are not granted: a priced plan's
  credits come only with its own verified payment. A subscription that host code or an operator puts on a priced plan
  gets no credits either.
- **Audit.** With audit-trail enabled (`auditRecorder`, optional), each of these is written once, as a system action,
  keyed by the order, the ledger key or the lapsed period:
  - a paid upgrade (`subscription.plan_upgraded`);
  - a mismatched payment (`subscription.plan_payment_mismatch`);
  - a lapse (`subscription.plan_lapsed`);
  - each real credit grant, periodic or paid (`subscription.plan_credits_granted`).

  Without audit-trail, the same events are log lines.
- **Erasure.** A user's erasure anonymizes `sub_plan_orders.user_id`; the order rows, the money record, are kept. An
  anonymized order that is still pending can never be applied: its customer no longer matches.
- **Downgrades and cancellations** do what they did before: no refund, no credit taken back (refunds are epic 5).
- **MCP.** The app's MCP tools are its workspace-guarded API routes called with an API key, under the same checks: a
  key can start a checkout but cannot apply one. The webhook is not a tool.

## Past-due plans, dunning emails and plan gates (beta, story 14.11)

**Beta, and test mode only.** This is for a plan paid by a recurring Stripe subscription. The brick does not start such a
subscription yet, and does not cancel one at Stripe: both come with the next story. Until then only your own code can link
one. Without a link, plans work as described above.

**Canceling in the app does not stop Stripe from charging.** `POST /subscriptions/cancel` and a switch to a free plan
change the plan in the app only. Cancel the subscription at Stripe as well, or the next payment puts the plan back.

### Turning it on

1. Configure payments for Stripe in test mode (the table above: `paymentProvider` `stripe`, `paymentEnvironment`
   `sandbox`, a `paymentCurrency`, and the secrets).
2. At Stripe, add these events to the endpoint for `https://<app>/api/plans/webhook`: `invoice.paid`,
   `invoice.payment_failed` and `customer.subscription.deleted`. Cashfree subscriptions are not supported.
3. Choose the two settings:

   | Setting | What it does | Default |
   | --- | --- | --- |
   | `pastDueGraceDays` | Days a customer keeps the plan after the paid period ends without a payment (0 to 60). With 0, a paying customer can lose the plan for the moment between the period's end and the renewal's event. | `3` |
   | `dunningEmails` | Sends the emails below, from a schedule that runs every minute. | `false` |

4. For the emails, enable omnichannel-outbound and set up a sender ([email guide](../../docs/email.md)). Without a sender
   they stay in the app's outbox. Without the brick, nothing is sent and the log says `dunning_email_not_configured`.
5. When your code creates a subscription at Stripe, link it to the workspace. Pass the same grace period and credit
   settings as the app has, or the credits of a payment that arrived first are not granted:

   ```ts
   import { linkProviderSubscription } from "@tangebricks/subscription-plans";

   const linked = await linkProviderSubscription(
     env.DB,
     workspaceId, // the verified workspace, never one the caller named
     { subscriptionId, customerId, planId: "pro", amountMinor: 4900, currency: "INR" },
     { graceDays: 3, credits: {} },
   );
   // false: the subscription or the customer belongs to another workspace, or it is linked with other terms.
   ```

### What your customer sees

| When | The plan | The email, with `dunningEmails` on |
| --- | --- | --- |
| The renewal is paid | Goes on for the new period | None |
| The charge fails | `past_due`: everything still works. `GET /subscriptions/current` has `grace_ends_at` for a banner. | "Payment for your Pro plan failed", at once |
| Halfway through the grace period | The same | "Your Pro plan is still unpaid" |
| One day before it ends (a grace period of 3 days or more) | The same | "Your Pro plan ends soon" |
| Stripe's retry goes through | `active` again | No more |
| The grace period ends unpaid | The default tier. The gates answer 402 `payment_overdue`. | "Your paid plan has ended" |
| A late payment arrives for a period that still runs | `active` again | None |

The emails go to the members who may change the subscription (`subscription-plans/subscriptions.change`, by role or custom
role) and have a verified email address, 20 at most. Each person gets each email once; if the app stops in the middle of a send, that email is skipped
rather than sent twice.

### A payment that was not applied

A payment is applied only when the customer, amount and currency are exactly the linked ones. A coupon, tax or a
prorated invoice is therefore refused for now. Such a payment is recorded, not lost: `GET /subscriptions/current` answers
`unapplied_payment` with the reason, and no dunning email about that subscription is sent. Platform operators see the list
at `GET /plans/unapplied-payments`, and a payment stays on it until your code does one of two things:

```ts
import { changeLinkedTerms, settleUnappliedPayment } from "@tangebricks/subscription-plans";

// The price was changed at Stripe: accept it from now on, then resend the event from Stripe's dashboard.
await changeLinkedTerms(env.DB, workspaceId, subscriptionId, { planId: "pro", amountMinor: 5900, currency: "INR" }, { credits });
// Or you refunded it: take it off the list. That event is never applied after this.
await settleUnappliedPayment(env.DB, workspaceId, eventId, { credits });
```

Both are audited and act only on the workspace you name. They are not routes: check who is asking first.

### Starting a subscription (story 14.12, beta, test mode)

With `recurringSubscriptions` on, Stripe as the provider, `paymentEnvironment` `sandbox` and a test-mode key,
`POST /subscriptions/start` `{ "planId": "pro", "returnPath": "/billing" }` answers the `url` of Stripe's payment page. The plan
changes when Stripe's signed events arrive. It was written from Stripe's documentation and has not been run against
Stripe yet; a live key is refused.

`POST /subscriptions/start/close` closes that page, to choose another plan before its hour is over. `POST /subscriptions/cancel` and a switch to a
free plan end the subscription at Stripe first, and are a success only once Stripe has confirmed it (else 502
`CANCEL_NOT_CONFIRMED`; a repeat is safe). `POST /subscriptions/resume` takes back a cancel at the period's end, and
`POST /subscriptions/portal` answers a link to Stripe's page for the card and the invoices. A workspace cannot be deleted before its subscription has
ended. In Stripe, leave "Switch plan" off in the customer portal's settings. Every rule: `docs/billing-past-due.md`.

### Two plans at once

A workspace can have several linked subscriptions, and a plan it paid for once. A plan gives way only to a dearer one with the
same interval; otherwise the one that has been paid for longest stays in force, and the other takes over when it ends.
`GET /subscriptions/current` lists what is paid for and not in
force as `paid_not_in_force`, and the operator's list does too. No dunning email is sent while any of the subscriptions is
paid for.

An invoice of 0 (a free trial, a full coupon, a customer balance) is ignored: it neither shows a notice nor starts or extends
the plan. Free trials are not supported yet. Refunds and disputes at Stripe change nothing in the app yet.

### Gating your routes

```ts
import { requireEntitlement, requireLimit } from "@tangebricks/subscription-plans";

app.post("/api/reports", requireEntitlement("deep_ai"), handler);
app.post("/api/projects", requireLimit("max_projects", (c) => countProjects(c)), handler);
```

Mount them after the workspace guard. A refusal is 402 `ENTITLEMENT_REQUIRED` with a `reason`, so your app can tell
"upgrade" from "your payment failed". A plan that cannot be read is 503, never allowed. `requireLimit` checks before the
work and reserves nothing, so two requests at the same moment can both take the last unit. `requireFeature` is unchanged.

Every state, reason and rule is in [the design note](../../docs/billing-past-due.md).

## Plan lookup for other bricks (story 14.6)

`planLookup.currentPlanId(db, workspaceId)` answers the id of the plan in force, or null when there is none: no
subscription yet, one that is canceled, or a priced plan whose paid period, and its grace period if it has one, has ended.
It changes nothing.
Another brick takes it with the route option `{ "$capability": "plan-entitlements.planLookup" }`; llm-gateway does, for
its `planDailySpendCaps` setting.

## Conformance

`test/conformance.workerd.test.ts` runs the shared brick conformance kit (migrations, tenant isolation, idempotent
writes, the error contract, secret scope) plus racing-write tests.

## Permissions

Each write checks one permission with the sdk's `requirePermission` (story 3.4). The ids are stable and listed in the
catalog; across an app a permission is named `<brick>/<resource>.<action>`. Without rbac-policy the default roles
decide. With it, a custom role also passes only through an exact grant of that name (resource `<brick>/<resource>`,
action `<action>`), and only for a delegable permission: never for an owner-only one, nor one marked not delegable.

| Permission | What it allows | Default roles | Delegable |
| --- | --- | --- | --- |
| `subscription-plans/subscriptions.change` | Switch the workspace to another plan | owner, admin | yes |
| `subscription-plans/subscriptions.cancel` | Cancel the workspace subscription | owner, admin | yes |

These writes check no permission, each for its reason (manifest `permissionExempt`):

| Route | Why | Guarded by |
| --- | --- | --- |
| `POST /plans` | platform-operator route: gated by the operator check (platformOperatorRefusal), no workspace role may call it | `platformOperatorRefusal` |
| `POST /plans/webhook` | payment provider webhook: no caller and no workspace; authenticated by the provider's signature over the raw body (verifyWebhook) | `verifyWebhook` |
