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

A provider subscription is linked to exactly one workspace (`sub_provider_links`). Three facts are kept for it:

- **paid through**: the latest end of a period the provider says was paid. It only moves forward.
- **canceled**: the provider ended the subscription. It never becomes uncanceled; a new subscription has a new id.
- **last failure**: which unpaid period a charge failed for, and when (the provider's event time).

The state follows from those facts, never from the order in which events arrive. Access always ends at *paid through*
plus `pastDueGraceDays` (default 3), or at *paid through* itself when the plan is canceled or set to cancel. A failure event changes
the label and starts the emails. It cannot move the end of access, so a late, repeated or replayed one gains nothing.

| State | What the app does |
| --- | --- |
| `active` | Everything the plan includes. |
| `past_due`, inside the grace period | Everything the plan includes, still. Show a banner with `grace_ends_at`. |
| `past_due`, after the grace period | Never visible for long: the next read or the schedule moves it to the default tier. |
| default tier | The free plan. Gates answer 402 with a reason. |
| `canceled` | Nothing the plan includes. |

| From | To | Trigger |
| --- | --- | --- |
| any plan | `active` | A paid event with a later period end than any before, for the linked amount, currency and customer. |
| `active` | `past_due` | A failed charge for a period that starts at or after *paid through*, when the plan is not set to cancel. |
| `past_due` | `past_due` | A provider retry that failed. It is counted; the grace period does not move. |
| `past_due` | `active` | The paid event for that period. |
| `active`, `past_due` | default tier | The end of access has passed. |
| `past_due` | default tier | The provider ended the subscription, or a member canceled: there is nothing left to wait for. |
| default tier | `active` | A paid event whose period is still running, such as one that arrived late. |
| `canceled` | `active` | Only a paid event for a later period. A failure never reopens it. |

What never changes a plan: a wrong, missing or stale signature (401), an event id seen before, and an event whose
customer, amount, currency or period is not what was linked. The signature and its five-minute limit are the proof: the
invoice is not fetched again.

**Grace period.** `pastDueGraceDays` is 3 unless you set it (0 to 60), and only counts for a plan a provider subscription
is linked to. Every other plan ends exactly when it did before. With 0, a customer who pays can lose the plan from the end
of the period until the renewal's event arrives.

**An event that arrives before its subscription is linked** is kept and applied when `linkProviderSubscription` links it.
Events that nobody links are dropped after seven days, and at most 5,000 are kept: past that the webhook answers 503, so
the provider sends the event again.

**A payment that is not applied.** The amount must be exactly the linked one, so a coupon, tax or a prorated invoice is
refused for now. The payment is never ignored in silence: it is recorded, logged as `provider_payment_not_applied` and
audited; `GET /subscriptions/current` answers `unapplied_payment` with the reason; the plan gates answer
`payment_not_applied`; no dunning email is sent; and a platform operator sees them all at `GET /plans/unapplied-payments`.
It counts as settled once a later payment of that subscription is applied.

**An invoice of 0** (a free trial, a coupon for the full price, or one paid from a customer balance at the provider) is not a
payment that was received. It is ignored: no refusal is shown, and it does not start or extend the plan. Free trials are
therefore not supported yet, and a renewal paid in full from a balance or a coupon ends the plan after the grace period.

**Refunds and disputes** change nothing in the app yet. End the plan yourself if you refund it.

**Plan credits** (`planCredits`) are granted once for each period that was paid, through the same path as a one-off
payment, and tried again by the plan credit schedule if the wallet could not take them.

**Switching plans.** While a provider subscription pays for a plan, a switch to another priced plan is refused with 409
`PLAN_MANAGED_BY_PROVIDER`: the provider would go on charging for the linked plan. A switch to a free plan, or
`POST /subscriptions/cancel`, changes the plan here only. It does not stop the provider's subscription, and a later
payment of it puts the plan back.

A one-off paid period (`POST /subscriptions/checkout`) has no link and no grace period, and ends as it always did. While
one is running, a provider payment is recorded but does not replace it; when it ends, a linked subscription that is paid
for that day takes over.

## Dunning emails

The setting `dunningEmails` (off by default) adds the schedule that sends them. One email per step and per person: `payment_failed` at once, `reminder` halfway through the grace period, `final_notice`
one day before it ends (only when the grace period is at least three days), and `plan_ended` when the plan lapsed unpaid.
If the schedule was down, only the latest step that is due is sent.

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

Call `linkProviderSubscription(db, workspaceId, terms, { graceDays, credits })` as soon as the provider gives you the
subscription's id, with the grace period and credit settings your routes have. It answers false, and writes nothing, when
the subscription or the customer belongs to another workspace.
