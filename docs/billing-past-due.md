# Past-due plans, dunning emails and plan gates (beta)

**Beta, and test mode only.** This is the design note for the first half of
[#173](https://github.com/tangebricks/tangebricks/issues/173). Starting a recurring subscription at a provider, and a
customer portal link, are the second half and are not built yet: until then only host code can link one.

## Who owns what

| Part | Owner |
| --- | --- |
| Plans, a workspace's subscription, its state, the grace period, dunning steps and the entitlement helpers | `subscription-plans` |
| Checking a provider's signature and turning its event into the neutral shape (`verifySubscriptionWebhook`) | the provider adapter (`gateway-adapters`; Stripe only) |
| The neutral shape itself | `@tangebricks/sdk` |
| Sending an email | the `transactional-email` capability (omnichannel-outbound) |
| Who is a member | multi-workspace |
| Who else holds the billing permission through a custom role | rbac-policy |
| One-off checkouts and invoices for anything that is not a plan | `checkout-gateway`, which this does not change |

## The facts, and the state worked out from them

A provider subscription is linked to exactly one workspace (`sub_provider_links`); a workspace may have several. These facts
are kept for each:

- **paid through**: the latest end of a period the provider says was paid, and the plan it was paid for. It moves back only
  with the first payment on changed terms (see `changeLinkedTerms` below).
- **canceled**: the provider ended the subscription. It never becomes uncanceled; a new subscription has a new id.
- **failed period**: the latest unpaid period a charge failed for, and the first failure for what is unpaid. Only a payment
  that reaches that period clears it, so a late payment for an older one does not. A failure that was cleared stays cleared
  when the terms change and *paid through* moves back, and the first payment on changed terms clears a failure on the old
  ones, also when the provider tries that old invoice again. This compares the provider's own times and periods, not the order of arrival.
- **stopped**: a member canceled it in the app, or switched to a free plan. A payment that buys something new, a later period
  or another plan, puts the plan back, in full. The same payment delivered again does not. Nor does a payment that was made
  more than a minute before the cancel and arrives after it: the cancel covers that one too, also when nothing had been
  paid yet. (The margin is there because the
  provider's clock is another one.)

After each event the workspace's plan is worked out from the facts of all its subscriptions and the plan it paid for once,
if any (`plan-state.ts`). The order in which events arrive cannot matter, and a cancel in the app counts from the moment it
was made:

1. Of the plans that are paid for now, the one that costs more over the same time is in force (then the one that ends later). A
   subscription whose renewal has neither been paid nor failed yet counts until its grace period ends.
2. If none is paid for, a past-due one inside its grace period.
3. Otherwise the default tier.

When the plan in force ends, the next one takes over. A plan that is paid for and not in force is never hidden:
`GET /subscriptions/current` lists it in `paid_not_in_force`, and so does `GET /plans/unapplied-payments` for a platform
operator.

**Prices are compared over the same time.** A yearly price counts as twelve months, and a plan that is paid once counts as
the ten years it buys. So a linked plan of 4900 a month goes before a plan of 9000 a year (750 a month), and the customer who
is charged monthly has the plan they pay for. A checkout for a plan that would not come into force is refused with 409
`PLAN_MANAGED_BY_PROVIDER` before anything is charged. This applies only where a linked subscription is involved. Without one there is nothing to compare: the plan
bought last is in force, and `POST /subscriptions/change` still compares the prices as the plans have them.

Access always ends at *paid through* plus `pastDueGraceDays` (default 3), or at *paid through* itself when the plan is
canceled or set to cancel. A failure event changes the label and starts the emails. It cannot move the end of access, so a
late, repeated or replayed one gains nothing.

| State | What the app does |
| --- | --- |
| `active` | Everything the plan includes. |
| `past_due`, inside the grace period | Everything the plan includes, still. Show a banner with `grace_ends_at`. |
| `past_due`, after the grace period | Never visible for long: the next read or the schedule moves it to the default tier. |
| default tier | The free plan. Gates answer 402 with a reason. |
| `canceled` | Nothing the plan includes. |

| From | To | Trigger |
| --- | --- | --- |
| any plan | `active` | A paid event with a later period end than any before, for the linked amount, currency and customer, unless a dearer plan is paid for. |
| `active` | `past_due` | A failed charge for a period that ends after *paid through*, when the plan is not set to cancel. |
| `past_due` | `past_due` | A provider retry that failed. It is recorded; the grace period does not move. |
| `past_due` | `active` | The paid event for that period. |
| `active`, `past_due` | another plan that is paid for | The end of access has passed; for `past_due`, the end of the paid period. |
| `active`, `past_due` | default tier | The end of access has passed and nothing else is paid for. |
| `past_due` | default tier | The provider ended the subscription, or a member canceled: there is nothing left to wait for. |
| default tier | `active` | A paid event whose period is still running, such as one that arrived late. |
| `canceled` | `active` | Only a paid event that buys something new: a later period, or another plan. A failure never reopens it. |

What never changes a plan: a wrong, missing or stale signature (401), an event id already applied, recorded or settled, and an event whose
customer, amount, currency or period is not what was linked. The signature and its five-minute limit are the proof: the
invoice is not fetched again.

**Grace period.** `pastDueGraceDays` is 3 unless you set it (0 to 60), and only counts for a plan a provider subscription
is linked to. Every other plan ends exactly when it did before. With 0, a customer who pays can lose the plan from the end
of the period until the renewal's event arrives.

**An event that arrives before its subscription is linked** is kept and applied when `linkProviderSubscription` links it.
Events that nobody links are dropped after seven days, with a count in the log (`provider_events_expired`), and at most 5,000 are kept: past that the webhook answers 503, so
the provider sends the event again.

**A payment that is not applied.** The amount must be exactly the linked one, so a coupon, tax or a prorated invoice is
refused for now. The payment is never ignored in silence: it is recorded, logged as `provider_payment_not_applied` and
audited; `GET /subscriptions/current` answers `unapplied_payment` with the reason; the plan gates answer
`payment_not_applied`; no dunning email about that subscription is sent; and a platform operator sees them all at `GET /plans/unapplied-payments`.

The customer's notice, the gates and the emails look only at the subscription the payment was for, and only while the
period it was for is unpaid. The operator's list keeps it until one of these:

- **It is applied.** Put the linked terms right with `changeLinkedTerms`, then send the same event again from the
  provider's dashboard. It replaces its own refusal.
- **It is settled**, for example by a refund: `settleUnappliedPayment` marks it, and that event is never applied after.

**An invoice of 0** (a free trial, a coupon for the full price, or one paid from a customer balance at the provider) is not a
payment that was received. It is ignored: no refusal is shown, and it does not start or extend the plan. Free trials are
therefore not supported yet, and a renewal paid in full from a balance or a coupon ends the plan after the grace period.

**Refunds and disputes** change nothing in the app yet. End the plan yourself if you refund it.

**Plan credits** (`planCredits`) are granted once for each plan and period that was paid, through the same path as a one-off
payment, and tried again by the plan credit schedule if the wallet could not take them. When the terms change and the same
period is paid again for another plan, both payments were taken, so each plan's credits are granted, and retried, on their own.

**Switching plans.** While a provider subscription pays for a plan, a switch to another priced plan is refused with 409
`PLAN_MANAGED_BY_PROVIDER`: the provider would go on charging for the linked plan. A switch to a free plan, or
`POST /subscriptions/cancel`, changes the plan here only. It does not stop the provider's subscription, and a new
payment of it puts the plan back. A cancel applies to the plan that is in force when it is asked: if a payment for another
plan lands at that moment, that other plan is not canceled, and when it replaced the one that was meant the answer is
`success: false` with the plan as it is now. `success: true` is answered only once the cancel is stored.

A one-off paid period (`POST /subscriptions/checkout`) has no link and no grace period, and ends as it always did. Beside a
linked subscription the same rule holds: the dearer one is in force, and the other runs underneath it. A checkout for a plan
that a linked subscription already pays for, or for a cheaper one, is refused with 409 `PLAN_MANAGED_BY_PROVIDER`. When the
linked one was canceled and its paid period still runs, the same plan can be bought, and the new period starts after it.
Another plan at the same price per month can be bought only if its period would end later than the one that runs: otherwise it would
never come into force, and the checkout is refused in the same way.

A plan your own code assigns with `PlanService.subscribe` follows the same rule: a free one stops the linked plans here, a
priced one runs beside them.

## Dunning emails

The setting `dunningEmails` (off by default) adds the schedule that sends them. One email per step, person and unpaid period: `payment_failed` at once, `reminder` halfway through the grace period, `final_notice`
one day before it ends (only when the grace period is at least three days), and `plan_ended` when the plan lapsed unpaid.
If the schedule was down, only the latest step that is due is sent.
Nothing is sent while any subscription of the workspace is paid for, and of several that ended only the last is written about.

Each send is claimed in the database first, then sent, then recorded. **A crash between the claim and the record means
that email is not sent again.** Two copies of "your payment failed" alarm a customer and cannot be taken back, while a
missed one is followed by the next step, and the state in the app shows it all along. A send is retried, five times at most,
only after a refusal on a fixed list (`send-outcome.ts`), such as a rate limit or a sender that is not set up. Any other
failure, such as a lost answer, may follow a mail that was accepted, so it is not sent again.

Recipients are the workspace's members who hold `subscription-plans/subscriptions.change`, by role or through a custom role of rbac-policy, with a verified address, at most 20. A suspended workspace gets none. With no email sender, the
state works the same and the brick logs `dunning_email_not_configured`.

## Plan gates

Mount them after the workspace guard. `requireFeature` still answers 403 as before.

```ts
app.post("/api/reports", requireEntitlement("deep_ai"), handler);
app.post("/api/projects", requireLimit("max_projects", (c) => countProjects(c)), handler);
```

A refusal is 402 `ENTITLEMENT_REQUIRED` with a `reason`: `feature_not_in_plan`, `limit_not_in_plan`, `limit_reached`,
`payment_overdue`, `payment_not_applied`, `subscription_canceled` or `plan_unknown`. A plan that cannot be read is 503
`ENTITLEMENT_UNAVAILABLE`, never allowed. If your default tier is not `free`, pass `{ defaultTier }`. `requireLimit`
checks before the work and reserves nothing: two requests at the same moment can both take the last unit.

## Linking a subscription from your own code

These are library calls for host code, not routes: check who is asking before you make one. Each acts only on the workspace
it is given.

- `linkProviderSubscription(db, workspaceId, terms, { graceDays, credits })`: call it as soon as the provider gives you the
  subscription's id. The settings are required and must be the ones your routes have: a payment that arrived first is
  applied here, and gets its plan credits with them.
- `changeLinkedTerms(db, workspaceId, subscriptionId, { planId, amountMinor, currency }, { credits })`: what the next
  payments must match, after a change at the provider. The plan in force does not change until one is paid. The first payment
  on the new terms then replaces what was paid on the old ones, even when its period ends sooner: a subscription has one
  plan at the provider. It does so when it arrives, so do not bill a changed plan ahead of its period. Audited as
  `subscription.provider_terms_changed`.
- `settleUnappliedPayment(db, workspaceId, eventId, { credits })`: marks a refused payment as dealt with. The operator's list
  has the `event_id`. Audited as `subscription.provider_payment_settled`.

`credits` carries the audit recorder; without one the log line is the trail. The last two answer false, and write nothing,
when the workspace has no such link or refusal. `linkProviderSubscription` answers false, and writes nothing, when
the subscription or the customer belongs to another workspace.
