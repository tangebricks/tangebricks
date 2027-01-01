# Changelog

## 5.0.0 — a free plan switch stays within one interval (story 14.25); a checkout buys the plan as it was offered (story 14.38)

### Breaking

- **`POST /subscriptions/change` between two paid plans with different intervals now needs a payment** (402
  `PAYMENT_REQUIRED`). It used to compare the bare prices, so a customer who had paid 9000 for a year could switch for free
  to a plan of 4900 a month for the rest of that year. `PlanService.changePlan` answers the same.

  | From a paid plan to | Before | Now |
  |---|---|---|
  | a cheaper or equally priced plan with the same interval | free | free |
  | a dearer plan with the same interval | payment | payment |
  | a plan with another interval (monthly, yearly, paid once), at a lower or equal price in figures | free | **payment** |
  | a plan with another interval, at a higher price in figures | payment | payment |
  | a free plan | free | free |

  This holds in both directions, also from yearly to a monthly plan that is cheaper over the year: prices of different intervals
  do not say which plan is the higher one.
- What to change: if your app offers a switch between intervals, send the customer to `POST /subscriptions/checkout` on a 402,
  as for an upgrade. The new plan then starts at once, and the time left on the current one is not carried over. To use that time
  first, the customer buys the new plan once the current one has ended. A plan paid once does not renew, so nothing has to be
  canceled for that. An app without a payment provider can assign the plan in its own code with
  `PlanService.subscribe(workspaceId, planId, durationDays)`. Pass the days: the default is 30 from now, also for a workspace with more left.

### Fixed

- **A checkout buys what it was offered.** A payment used to apply the plan's interval of that moment. After a plan of 900 a
  month became a yearly one, a checkout left open from before still took 900 and gave a full year; the other way round, a paid
  year gave a month. The order now keeps the interval and the `planCredits` of the moment the checkout started, and the
  verified payment gives exactly those. Renewals too. A renamed or repriced plan still applies, as before.
- Credits stored with an order that cannot be granted, because the setting or credit-wallet was turned off meanwhile, stay due on the
  order and are granted once plan credits are on again. Before, they were dropped.
- An order from before the upgrade has neither stored, and still completes. When the plan's interval is changed through `planCatalog`,
  `POST /plans` or `PlanService.createPlan`, such an open order keeps the one the plan had until then. Its credits are those
  of the settings when it is paid, as before. Plans you change with your own SQL are not covered.

- **A plan paid once, canceled at once and bought again starts when it is paid.** It started at the end of the canceled period, so
  the time that had been given up came back. After a cancel at the period's end the new period still follows the running one.
- **One order whose credits cannot be granted no longer holds up the others.** When the wallet failed with an error for one paid
  order, the credits still due on the other orders waited behind it. It is now tried again after an hour, and the others go on.
- **A payment that waits for its checkout is kept (beta).** A signed payment for a subscription that no workspace is linked to is dropped after
  seven days. It now stays while the customer has a checkout that the provider has not answered about yet, or once the subscription is
  linked, so the plan still turns on when the answer comes late.
- `POST /subscriptions/change` and `POST /subscriptions/cancel` have a rate limit of their own, 20 a minute for each workspace
  (buckets `plans-change` and `plans-cancel`, which `PX_RATE_LIMITS` can change). Over it the answer is 429 `RATE_LIMITED`.
- `paidOncePlanId` on `POST /subscriptions/cancel` also names a plan paid once that runs underneath a linked subscription (beta).
  The subscription goes on.

### Added

- The manifest says what each route takes and what it answers (`httpRoutes`, with the new `answers`), so the app's [typed
  client](../../docs/typed-client.md) covers them. No route behaves differently (story 15.12).
- `POST /subscriptions/checkout` answers `replaces_plan` `{ plan_id, paid_through }` when the payment would take the place of another
  plan that is paid for (or that you assigned), because the time left on that one is given up. Show it before you open the payment page. Nothing more
  is refused than before.
- It also answers `open_checkouts`, the other plans with a checkout from the last 30 minutes that is not paid yet, and
  `other_subscriptions`, the recurring subscriptions (beta) that have not ended and that this payment does not end.
- Migration 0007 adds two columns and an index to `sub_plan_orders`, and changes no row.

- **A new workspace has its plan's credits on its first use.** They were added only when its plan was read, so an AI call or any
  other charge before that answered 402 `INSUFFICIENT_CREDITS`, and `GET /wallet` said 0. The wallet now asks for the month's
  credits before it refuses. Needs credit-wallet 3.1.0, and llm-gateway 1.3.0 for AI calls. A month's credits are still granted once.
- A suspended workspace gets no plan credits while it is suspended. The sweep used to add them when it had a wallet.

Nobody is charged by the upgrade, and no plan or period that is stored changes. A switch made before it stays as it is.

## 4.4.0 — past-due plans, dunning emails and plan gates, beta (story 14.11)

For test mode only. An app that links or starts no subscription behaves as before.

### Added

- Signed subscription events on `POST /plans/webhook` (Stripe): a linked plan renews, turns `past_due` when a charge
  fails, keeps working for `pastDueGraceDays` (default 3), and then ends. Late, repeated and early events are handled.
- A payment that does not match what was linked is refused in sight: `unapplied_payment` on `GET /subscriptions/current`,
  and `GET /plans/unapplied-payments` for platform operators.
- Dunning emails, once per step and person, with the setting `dunningEmails` (off by default).
- `requireEntitlement`, `requireLimit` and `checkEntitlement`: 402 with the reason.
- Several linked subscriptions and a plan paid once, side by side: one is in force, whatever the order of the events, and the
  other takes over when it ends. A plan gives way only to a dearer one with the same interval; otherwise the one that has been paid
  for longest stays (story 14.12). `GET /subscriptions/current` lists the other as `paid_not_in_force`, and a checkout for a plan
  that would not come into force is refused. Without a linked subscription nothing is compared, and nothing changes.
- `POST /subscriptions/start` (story 14.12) with the setting `recurringSubscriptions`, off by default: starts a recurring subscription
  through Stripe's payment page, in test mode only. While the provider charges for it, its workspace cannot be deleted (needs multi-workspace 2.2.0).
  An app that offers its routes as MCP tools lists one more, `start_recurring_subscription`; it answers 404 while the setting is off.
- `POST /subscriptions/cancel` and a switch to a free plan end such a subscription at the provider first, and are a success only once the provider
  has confirmed it (502 `CANCEL_NOT_CONFIRMED` otherwise). `subscriptionId` names one that is not in force, `paidOncePlanId` a plan paid once; both were ignored in the body before. With several paid plans, a cancel at once has to name one (409 `CANCEL_TARGET_NEEDED`). New routes, 404 while the setting is off:
  `POST /subscriptions/resume`, `POST /subscriptions/start/close` and `POST /subscriptions/portal`. `customer.subscription.updated` is read.
- With that setting on, a schedule asks Stripe about a started subscription whose notice never came. Before anything is refused
  because a subscription has not ended, Stripe is asked too, so a missed event locks nobody in. A plan is not sold beside a
  subscription whose payment is missing (409 `SUBSCRIPTION_UNPAID`). `GET /plans/unapplied-payments` also lists `unconfirmed_starts` and `never_paid`.
- A cancel is stored in one guarded write, for the plan that was in force when it was asked, and answers success only once it
  is stored.
- `linkProviderSubscription`, `changeLinkedTerms`, `settleUnappliedPayment`, `endProviderSubscription` and
  `closeSubscriptionStart`, for host code. Migrations 0004, 0005 and 0006 only
  add columns and tables.

### Fixed

- `getQuota` answers null for a subscription that was canceled at once, as `hasFeature` already answered false.
  If your code reads null as "no limit", check `planInForce` or use `requireLimit` instead.

## 4.3.0 — other bricks can read a workspace's plan (story 14.6)

### Added

- `planLookup.currentPlanId(db, workspaceId)`, offered to other bricks as `plan-entitlements.planLookup`: the plan in
  force, or null (no subscription yet, not active or trialing, or a paid period that has ended). Read only. llm-gateway
  1.3.0 uses it for its daily spend caps per plan.

## 4.2.2 — hono 4.13.28

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 4.2.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 4.2.0 — routes declared one by one (story 6.11)

### Added

- Declares its routes one by one in the manifest (`httpRoutes`), with the permission or exemption of each and the body
  schemas (generated from the route schemas, now exported from the package). On an app with an MCP server,
  `get_current_subscription`, `change_subscription`, `start_subscription_checkout` and `cancel_subscription` are tools
  (the same permission checks and the same checkout rate-limit bucket as over HTTP); the operator's `POST /plans`, the
  payment webhook and the public `GET /plans` are not. No behaviour change over HTTP.

## 4.1.0 — paid refills are marked paid (story 6.9)

- The credit refill of a verified plan payment (`plan-credits:<plan>:order:<orderId>`) is granted with `{ paid: true }`,
  so credit-wallet 2.1.0 and later records that the workspace has paid (`walletCharger.hasPaid`). llm-gateway uses that
  to keep such a workspace out of its shared unpaid share of the daily AI cap. A free plan's period grant is not paid.
- A verified payment for a plan with no `planCredits` grants nothing and is recorded with the wallet's `markPaid`
  (`plan-order:<orderId>`, `paidPlanMarkKey`) instead. A mark that fails leaves the order unrefilled, so the sweep or a
  replayed webhook tries again. A wallet without `markPaid` (older than 2.1.0) records nothing.
- The structural `PlanCreditCharger.grant` takes the optional trailing `metadata` and `options` arguments. A wallet older
  than 2.1.0 ignores them, and the grant is unchanged.

## 4.0.0 — paid plan changes only after a verified payment (story 3.7)

### Breaking

- A priced plan's credits (`planCredits`) are no longer granted on read, on a plan change or by the sweep. They are
  granted only when a verified payment applies the plan, once per paid order (ledger key
  `plan-credits:<plan>:order:<orderId>`). A plan priced 0 is granted per credit period as before
  (`plan-credits:<plan>:<period>`). Before, a workspace that reached a priced plan by any path got its credits each
  period, paid or not. This includes a switch to a cheaper priced plan through `POST /subscriptions/change`: it still
  works for a paid workspace and keeps the period end, but grants no credits.
- The 402 `PAYMENT_REQUIRED` message of `POST /subscriptions/change` now points at `POST /subscriptions/checkout`. The
  status and code are unchanged.
- A priced plan whose paid period has ended falls back to the default tier on the next read. That covers a renewal that
  was not paid and a plan set to cancel at period end. The row is rewritten (active, ten years) and the lapse is audited
  as `subscription.plan_lapsed`. Before, a priced plan kept its features after its period ended.
- A default tier priced above 0 is refused: the routes do not build when `planCatalog` prices it, and provisioning
  refuses such a plan and inserts nothing.

### Added

- `POST /subscriptions/checkout { planId, customerPhone? }` (owner or admin: `subscription-plans/subscriptions.change`)
  records a pending plan order for the plan's price and creates the provider order. Nothing about the subscription
  changes. 201 `{ order, order_id, payment_session_id }`; 404 `PLAN_NOT_FOUND`; 400 `PLAN_NOT_PRICED` (a free plan:
  use `/subscriptions/change`); 409 `CHECKOUT_PENDING` (a checkout for that plan has waited less than 30 minutes); 400
  `CUSTOMER_DETAILS_REQUIRED` (Cashfree without a phone); 503 `NOT_CONFIGURED` or `NOTIFY_URL_UNAVAILABLE`; 502 for a
  provider error.
- `POST /plans/webhook`, the provider's notification (outside the workspace guard; manifest `permissionExempt` kind
  `webhook`, rate limit `plans-webhook`). It switches the plan only when the signature holds and the order re-fetched
  from the provider is `PAID` with the stored order id, amount, currency and customer. The order is applied at its
  stored price, even if the plan was repriced since. One D1 batch claims the order and switches the subscription, so a
  replayed or concurrent delivery switches it once and grants its credits once. A renewal of the plan held extends
  from the end of its running period; a month is a calendar month, clamped to the month's last day. Answers:
  - 401: forged, unsigned or stale;
  - 409 `PAYMENT_NOT_CONFIRMED`: the provider does not show the order paid yet, so it retries;
  - 200 `verification_mismatch`: a paid order that differs from its row, or whose plan is gone. It is marked
    `mismatch` once (terminal), audited as `subscription.plan_payment_mismatch`, and never applied;
  - 502: provider unreachable (it retries);
  - 200: otherwise.
- Settings, all empty by default: `planCatalog` (`"free:0:month,pro:100:month"`: plan id, price in the currency's minor
  unit, interval; declared plans exist with that price and `POST /plans` answers 409 `PLAN_CONFIGURED` for them),
  `paymentProvider`, `paymentEnvironment`, `paymentCurrency` and `publicOrigin` (as credit-wallet's). Optional Worker
  secrets `PX_PAYMENT_KEY_ID`, `PX_PAYMENT_SECRET_KEY`, `PX_PAYMENT_WEBHOOK_SECRET` and `PX_PLANS_WEBHOOK_SECRET` (this
  brick's Stripe endpoint secret).
- Optional `auditRecorder` (`audit-logging.auditRecorder`): each paid upgrade (`subscription.plan_upgraded`) and each
  real credit grant (`subscription.plan_credits_granted`) is audited once; every one is also logged.
- The sweep retries the credits of an applied paid order whose grant failed (`refills` in its result), each failed
  order waiting an hour (`refill_retry_after`) so stuck ones cannot block newer ones. A grant whose key another operation
  holds is a failure (logged `plan_refill_key_reused`), never counted as granted.
- Migration 0003: `sub_plan_orders`. Its `user_id` is anonymized on a user's erasure (manifest privacy `anonymize`), and
  the rows are kept.
- README: free-plan credits plus llm-gateway's caps mean free users can use up the global daily AI cap (per-plan caps:
  story 3.11).

### Fixed

- The first read of a workspace provisions the default tier by insert only. Before, a read racing another write could
  overwrite that write with the default tier.

## Unreleased — story 3.8

- Manifest only: each `permissionExempt` entry names its `kind` (`"operator"`), so the app's MCP tools exclude routes by type
  rather than by reading the guard's text. No route or behaviour change; the version is unchanged.

## 3.0.0 — permissions (story 3.4: rbac-policy on every mutating route)

### Breaking

- A caller refused on `POST /subscriptions/change` or `/subscriptions/cancel` now gets 403
  `{ error: { code: "FORBIDDEN_PERMISSION", message }, permission: "subscription-plans/subscriptions.change" }` (or
  `.cancel`). Before: `FORBIDDEN`. Clients: match `FORBIDDEN_PERMISSION` (the status is still 403). A signed-in caller
  without a verified workspace context still gets 403, with the new code.

### Added

- The two routes check `subscription-plans/subscriptions.change` and `subscription-plans/subscriptions.cancel` (owner or
  admin by default, as before) with the sdk's `requirePermission`.
  With rbac-policy installed, a custom role passes only through an exact grant of the qualified permission (resource `<brick>/<resource>`, action `<action>`); wildcard and unqualified grants never count, and an owner-only permission is never delegated.
- Manifest `permissions`, and `permissionExempt` for `POST /plans` (a platform-operator route, guard `platformOperatorRefusal`).

## 2.0.0 — conformance kit (story 3.2), plan credits (story 1.20)

### Breaking

- Every error answer has the shared shape `{ error: { code, message } }` (codes `UNAUTHORIZED`, `FORBIDDEN`,
  `MISSING_WORKSPACE_CONTEXT`, `INVALID_JSON`, `VALIDATION_ERROR`, `PLAN_NOT_FOUND`, `PAYMENT_REQUIRED`,
  `FEATURE_NOT_AVAILABLE`). Before, `error` was a plain string. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`. `POST /subscriptions/change` keeps its
  top-level `code` alongside for now, and `requireFeature` its `requiredFeature`.
- The routes read the workspace from the verified context (`ctx`) only, never the older `workspace` variable: a host
  that sets only `workspace` gets 400 `MISSING_WORKSPACE_CONTEXT` (multi-workspace's `workspaceMiddleware` sets both).
  The entitlement middleware and `requireFeature` still fall back to `workspace` when no `ctx` is set.
- `POST /subscriptions/change` refuses a plan id with no plan row (404 `PLAN_NOT_FOUND`) unless it is the default tier;
  only a platform operator creates plans. Before, the switch created the plan at price 0. (Story 1.20.)

### Added

- `POST /subscriptions/cancel` also answers with the subscription as it now stands (`{ success, subscription }`).
- Story 1.20, plan credits: two settings, `planCredits` (`"free:100,pro:1000"`: a plan id and whole credits, up to 20
  entries, default `""`) and `creditPeriod` (`month` | `year`, default `month`). With `planCredits` set, a plan grants
  its credits once per credit period (whole months or years since the subscription's `created_at`, UTC) through
  credit-wallet's `walletCharger.grant`, which the assembler hands the brick as the `charger` route and schedule option.
  The ledger key `plan-credits:<plan_id>:<period>` makes each grant happen once; a duplicate or a key used with another
  amount counts as already granted. `one_time` plans stay in period 0. Grants happen when a subscription is read or
  created (`getSubscription`, `subscribe`, `changePlan`), and from the per-minute schedule `runPlanCreditSweep` (at
  most 50 workspaces a run, never-granted first; only real grants are marked). Only `active` and `trialing`
  subscriptions are granted; nothing is ever taken back on a downgrade or cancel.
- Migration 0002 adds two nullable columns to `sub_subscriptions`, `credits_granted_period` (the period last granted;
  a read for that period makes no grant call) and `credits_retry_after` (the sweep retries a failed grant after an
  hour), and an index. With `planCredits` empty, the only change to an assembled app is that additive migration: no
  charger, no schedule, no credit-wallet needed, and nothing reads or writes the new columns. With it set, credit-wallet
  must be enabled; the assembler refuses the blueprint otherwise.
- Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`), with racing-write tests.

### Fixed

- `POST /subscriptions/change` to the plan the workspace already holds (active, not set to cancel, inside its period)
  is a no-op, so a retried request changes nothing. Before, each retry renewed the period: a retry on the default free
  plan cut its ten-year period to thirty days, and the plan credit marker was reset.

## 1.0.0 — initial versioned release
