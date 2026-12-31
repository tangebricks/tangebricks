# Past-due plans, dunning emails and plan gates (beta)

**Beta, and test mode only.** This is the design note for [#173](https://github.com/tangebricks/tangebricks/issues/173).
Starting, canceling and resuming a recurring subscription at Stripe and a link to its customer portal are built, behind the setting
`recurringSubscriptions` (off by default). All of it was written from Stripe's documentation: **nothing has been run against Stripe yet.**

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
- **canceled**: the provider ended the subscription. It never becomes uncanceled; a new subscription has a new id. The one
  exception is an end that only the app's owner recorded (`endProviderSubscription`), when a payment made after it shows that it was a mistake.
- **ends at**: when the provider is set to end it, as it said the last time it was asked. Once that is by the end of what is paid,
  no renewal is expected: the plan is shown as set to cancel, and has no grace period.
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

1. Of the plans that are paid for now, the one that goes first (next section). A subscription whose renewal has neither been
   paid nor failed yet counts until its grace period ends.
2. If none is paid for, a past-due one inside its grace period.
3. Otherwise the default tier.

When the plan in force ends, the next one takes over. A plan that is paid for and not in force is never hidden:
`GET /subscriptions/current` lists it in `paid_not_in_force`, and so does `GET /plans/unapplied-payments` for a platform
operator.

**Which of several paid plans goes first.** A plan gives way only to a dearer plan with the same interval. Between a monthly
plan, a yearly one and one paid once, the prices do not say which is the higher plan: a year can be discounted below a
month of a lower plan, and a plan for life can cost anything. There the plan that has been paid for longest without a break
stays, and the other takes over when it ends. So:

- An enterprise plan bought for life is not displaced by a linked basic plan at 4900 a month, nor is a discounted yearly pro plan.
- A linked monthly pro plan is not displaced by a yearly basic plan.
- A subscription that lapsed, or was canceled here, and is charged again later does not come back over a plan that was
  bought in between.

With three paid plans at once (two linked, or one linked and one paid once, and a third), the end of a plan that is *not* in
force can change which of the other two goes first. The stored plan is worked out again at the next event, or when the plan in
force ends, not at that moment. Until then the workspace keeps the plan it has, which is paid for.

"Longest" is by the time of the first payment in a run without a gap in access, by the provider's clock, so the order in which
events arrive does not matter. For a plan paid once it is when its period began.

The app sells nothing that this rule would keep out of force: a checkout beside a linked plan is refused with 409
`PLAN_MANAGED_BY_PROVIDER`, and a subscription is not started while another paid plan runs. Two paid plans
can still meet when your own code links or assigns one, or when a checkout older than 30 minutes is paid after all. Then the
other plan is kept and shown, never lost. The same can happen when a plan is repriced or gets another interval between a checkout and
its payment: plans are ranked by what they are sold as now, so the paid period may run underneath the subscription. A plan
made free in between is not kept underneath: it can be chosen for nothing. All this applies only where a linked subscription is involved. Without one there is
nothing to compare: the plan bought last is in force, and the checkout answers `replaces_plan` when that ends another paid plan early. Beside a linked subscription the checkout answers its id in `other_subscriptions`. `POST /subscriptions/change` uses the same comparison: a switch between
paid plans is free only to one with the same interval that is not dearer, and any other needs a payment. (A checkout for it can still be
refused with 409 while a linked subscription that goes first is paid for.) A switch to a free plan never needs one.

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
| any plan | `active` | A paid event with a later period end than any before, for the linked amount, currency and customer, unless another paid plan goes first. |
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
Events that nobody links are dropped after seven days, with a count in the log (`provider_events_expired`). One whose customer
has a checkout here that the provider has not answered about yet is kept until it has; and at most 5,000 are kept: past that the webhook answers 503, so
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

**Switching and canceling.** While a provider subscription pays for a plan, a switch to another priced plan is refused with 409
`PLAN_MANAGED_BY_PROVIDER`: the provider would go on charging for the linked plan. For a subscription this app started, and for
every linked one while `recurringSubscriptions` is on, `POST /subscriptions/cancel` and a switch to a free plan end it at the
provider first ("Canceling, resuming and the customer portal", below). `PlanService` cannot call the provider: it throws `SubscriptionManagedError`, which names the subscriptions.

For a subscription your own code linked, with the setting off, both change the plan here only. That does not stop the provider's
subscription, and a new payment of it puts the plan back. A cancel applies to the plan that is in force when it is asked: if a
payment for another plan lands at that moment, that other plan is not canceled, and when it replaced the one that was meant the answer is
`success: false` with the plan as it is now. `success: true` is answered only once the cancel is stored. When another subscription, which
the cancel was not about, goes on at the provider, the answer also has `other_subscription_goes_on: true` and their ids in `other_subscriptions`.

A one-off paid period (`POST /subscriptions/checkout`) has no link and no grace period, and ends as it always did. When a
linked subscription was canceled and its paid period still runs, the same plan can be bought, and the new period starts after it.
While a subscription has not ended at the provider and no payment of it was seen yet, nothing is sold beside it (409
`SUBSCRIPTION_UNPAID`): its first payment may be on its way. The same holds once its access is over because a renewal was not
paid, for one this app started, and for every linked one while `recurringSubscriptions` is on. The provider may try that
charge again, and it would be for the time that was sold here. A customer who only wants to pay again changes the card or pays the
open invoice (`POST /subscriptions/portal`), and the plan comes back; or cancels the subscription, and then any plan can be bought.

Another plan can be bought then if it is a dearer one with the same interval; otherwise after that period, or once the
canceled plan was given up with an immediate cancel. A dearer one-off plan beside a subscription that goes on comes into force at once,
and the provider keeps charging for the cheaper one until it is canceled there.

A plan your own code assigns with `PlanService.subscribe` follows the same rule: a free one stops the linked plans here, a
priced one runs beside them.

## Starting a subscription (beta, test mode)

`POST /subscriptions/start` `{ planId, returnPath? }`, permission `subscriptions.change`, answers `{ url, plan_id, expires_at }`:
send the customer to `url`, Stripe's own payment page. `returnPath` is a path of your app; coming back proves nothing.

It needs `recurringSubscriptions` on, `paymentProvider` `stripe`, `paymentEnvironment` `sandbox` and a test-mode key. Anything
else, a live key included, is 503 `NOT_CONFIGURED`. With the setting off the route answers 404.

- **The server decides** the plan, price, currency and customer. The page has no promotion codes and no conversion into another
  currency, because a payment is applied only when it is exactly the plan's price.
- **One open start for each workspace.** It is stored before Stripe is called, with everything the call needs. A second click, or a
  repeat after a lost answer, leads to the same page. The page takes a payment for 60 minutes; another plan is refused
  (`START_PENDING`) until then, or until `POST /subscriptions/start/close` closed the page at Stripe. A page that was completed at
  that moment is linked, and the answer is 409 `ALREADY_SUBSCRIBED`; when Stripe did not confirm it, 502, and the start stays open. A plan that is repriced in that hour is still sold at the price on the page.
- **After those 60 minutes** Stripe is asked about the page before anything is started, sold, canceled or switched to a free plan,
  and a schedule (`subscription-starts`, only with the setting on) asks too, five starts a run. So a completed page whose notice never came is linked, does not lead
  to a second subscription, and does not make a cancel look like a success.
- **If Stripe cannot be asked** (an outage, a key it refuses), those requests answer 502. A one-off checkout goes on once the page
  ended a day ago: in test mode Stripe tries to deliver a notice three times over a few hours, so by then none will come by
  itself, and waiting longer would stop every sale for good. The risk that is left is a completed page nobody heard of beside
  that sale. It is logged (`checkout_beside_unconfirmed_start`) and stays on the operator's list.
- **If Stripe says that it has no such page**, the start is closed after its 60 minutes and everything goes on. What is known: the key
  works, and its account has no such page. What is assumed: the page belongs to an account you left. A key of the wrong
  account looks the same, and then a payment there is not seen here. So the start stays on the operator's list as `not_known`, with a
  log line (`subscription_start_unconfirmed`) and an audit entry. A notice that comes after all still links it. The same happens,
  as `not_asked`, when no test-mode gateway is configured any more. A customer Stripe does not have is replaced by a new one.
- **Refused with 409**: `ALREADY_SUBSCRIBED` while a subscription has not ended at the provider, also an unpaid one or one
  canceled here only; `PLAN_STILL_PAID` while another paid plan runs, which includes a plan bought for life;
  `CHECKOUT_PENDING` while a one-off checkout is younger than 30 minutes. A one-off checkout, a cancel and a switch to a free plan are refused while the page can be paid.
- **Stripe saves a 500 it answered** and repeats it for the same call. Such a start is over when its 60 minutes are,
  because its page was never handed out.

Starting changes no plan. In Stripe, send these events to `POST /plans/webhook`: `checkout.session.completed`,
`checkout.session.expired`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated` and `customer.subscription.deleted`. The first links the subscription,
and only if it names a start of this app with the start's own page and customer; the terms are the stored ones, never the
event's. A payment that arrives before it is kept and applied then. A subscription event of the other mode (live or test) is ignored and logged.
A notice that is not about a start of this app is answered 200 and logged as `subscription_start_ignored`, with no id.

**Deleting a workspace** is refused with 409 while one of its subscriptions has not ended at the provider
(`SUBSCRIPTION_ACTIVE`), and while it is not known whether a started one was paid (`SUBSCRIPTION_STARTING`), however long that
takes, because the provider would go on charging. A start closed as `not_known` or `not_asked` counts as not known: the app's owner
settles it with `closeSubscriptionStart`. The refusal names the way: cancel it at once, or close the page. The deletion does
not cancel by itself: that would give up a paid plan unasked, and a deletion that fails afterwards could not give it back. With `recurringSubscriptions` on, a refusal has the schedule ask Stripe
within minutes. With it off no schedule runs: a cancel in the app asks about a start, and about a subscription this app started. One your own code linked is
then canceled in the app only, so cancel it at the provider too; if its end was missed, use `endProviderSubscription`. multi-workspace asks through the capability `workspace-deletion-guard`. The last owner of a workspace cannot delete
their account before the workspace, so an account's deletion leaves no charge behind either.

**When the event that ended a subscription was missed**, nobody is locked in. Before a checkout or a new start is
refused because of a subscription, Stripe is asked about it (five at most), and `canceled` or `incomplete_expired` is recorded as the event
would have been. An `unpaid` or `paused` one has not ended. If Stripe cannot be asked, or does not have it, the refusal stands
and the app's owner has `endProviderSubscription` (below).

**What the app's owner sees.** `GET /plans/unapplied-payments` lists `unconfirmed_starts` (`waiting`, `not_known` or `not_asked`) and `never_paid`:
subscriptions linked over an hour ago without a payment seen, also for 30 days after they ended. For one of those the customer may have been charged and has no plan: look it up
at Stripe and send its `invoice.paid` event again (from the dashboard for 15 days, with the CLI for 30).

## Canceling, resuming and the customer portal (beta, test mode)

**The rule for all of it:** Stripe is told, and then asked. Only what it answers to the question is stored and said, so "canceled"
is answered only when Stripe has just said so. The answer to the first call is not used: it can be lost, or be the saved answer to an earlier one.

`POST /subscriptions/cancel` `{ immediately?, subscriptionId? }`, permission `subscriptions.cancel`:

- **At the period's end** (the default): the renewals stop. What was paid for stays until its end, with no grace period after it.
- **At once** (`immediately: true`): the subscription ends at Stripe and the plan here, as for a plan that was paid once. Nothing is
  refunded. A switch to a free plan does the same for all of the workspace's subscriptions, five at most in one request.
- **Where no paid period runs** (never paid, or the renewal failed), it ends at once either way: there is nothing left to wait for, and
  Stripe would go on trying to collect the open invoice. That cannot be resumed.
- **502 `CANCEL_NOT_CONFIRMED`**: Stripe was not reached, or did not confirm it. It may be canceled or not. A repeat is safe;
  send one of the `unconfirmed_subscriptions` as `subscriptionId`, so that it means the same one whatever happened since.
- **409 `CANCEL_AT_PROVIDER`** is left for two cases: no test-mode gateway is configured, or Stripe does not have the subscription.
- `subscriptionId` names one of the workspace's own subscriptions, for one that is paid for beside the plan in force. Any other is 404.
  `paidOncePlanId` names a plan that was paid once and still runs, in force or underneath a subscription, which then goes on; 409
  `PLAN_NOT_IN_FORCE` when there is no such plan.
- **409 `CANCEL_TARGET_NEEDED`**: the cancel would take effect now, and the workspace has another plan that is paid for or goes on. One of the
  two has to be named (`subscriptions` lists the ids), because the same request sent twice would end the first and then the other. Only in a workspace whose
  subscription was started here, or with the setting on.
- After `endProviderSubscription` a cancel is a success without asking Stripe: the app's owner has said that it is over.

`POST /subscriptions/resume` `{ subscriptionId? }`, permission `subscriptions.change`, takes a cancel at the period's end back while the period
runs. An end that you set at Stripe for a later period stays, unless a member canceled meanwhile: a cancel replaces it. Without an id it means the subscription in force, else the only one, but not one beside another
plan in force. 409 `SUBSCRIPTION_ENDED` when it is too late, 502 `RESUME_NOT_CONFIRMED` when it is not certain.

**Idempotency keys.** Stripe repeats its saved answer for a key for at least a day, a saved error too. With one key for each subscription, a
second cancel after a resume on the same day would do nothing and look like a success. So each of these calls has a new random id of the app's in
its key. Repeating them is harmless without the same key, because each one sets a state. Starting a subscription is different, and keeps one key for each start.

**A change made at Stripe**, by you or in the portal, comes as `customer.subscription.updated`. Its content is not read, because Stripe
promises no order: Stripe is asked what is so now. An older answer never replaces a newer one. If Stripe cannot be asked, the event is refused, so it comes again. If
it never arrives, the next cancel, resume or payment puts it right. It is ignored for a subscription your own code linked while the
setting is off, and for one that is not linked yet.

`POST /subscriptions/portal` `{ returnPath? }`, permission `subscriptions.change`, answers `{ url }`: a short-lived link to Stripe's page for the
workspace's own customer, to change the card and see the invoices. It is the way back after a failed renewal: the plan returns when Stripe
says that the invoice was paid. `returnPath` is a path of your app.

**What you configure at Stripe** (test mode, Settings, Billing, Customer portal):

- Save the portal's settings once. Without a saved configuration Stripe is expected to refuse, and the app answers 503 `PORTAL_NOT_READY`.
- **Leave "Switch plan" off** (it is off by default). The app does not follow a plan changed there: the changed amount would be refused. So each link is
  checked, and with it on the app answers 503 `PORTAL_NOT_READY` and logs `portal_not_ready`, instead of handing the link out. A link
  that was handed out before you switched it on is not taken back.
- Leave "Payment methods" and "Invoice history" on. Canceling in the portal may be on or off: the app follows it.
- Send `customer.subscription.updated` to the webhook as well.

These three routes answer 404 while the setting is off, and are not offered as MCP tools. A cancel of a subscription this app started works with it off too.

**Not verified against Stripe:** everything here. Two points are not stated in its documentation either: that an empty `cancel_at` clears
an end set as a date (used for a resume of such a one), and that an open invoice can be paid from the portal's invoice list. If
the first is wrong, a resume answers 502 and nothing is claimed.

## Known limits

- **A one-off checkout older than 30 minutes** can still be paid after a subscription was started. It is kept, shown in
  `paid_not_in_force`, and used when the subscription ends, unless it is dearer with the same interval: then it is in force at once.
- **A start and the deletion of its workspace in the same moment** can leave a page for a workspace that is gone. Its notice is
  logged as `subscription_start_ignored`; cancel it at Stripe.
- **A subscription that Stripe does not have** (test data wiped, another test account) is not taken for ended, because a wrong key
  looks the same. Its workspace waits for `endProviderSubscription`.
- **The page and the subscription are asked about, not the payment.** A subscription found by asking has no plan until its `invoice.paid`
  event arrives; it is on the `never_paid` list until then.
- **A payment page that is open in a tab stays payable** for its 60 minutes, also when another plan was paid for meanwhile. The app does not hand it out again.
- **A payment less than a minute before a cancel in the app** can count as made after it, because the clocks differ, and then
  the plan goes on for the period that was paid. For one that was ended at Stripe no renewal follows.
- **A subscription set to end still blocks another one.** Until its period is over, resume it, or cancel it at once and give up the rest.
- **Set to end at Stripe before it was linked here**: the event finds no link and is ignored. The plan is shown without the planned end until something is asked again.
- **Canceled in the hour in which Stripe prepares a renewal**: what the app has seen as paid is over, so it ends at once.
- **Canceled at once, then again at the period's end**: the immediate cancel stays. There is nothing left to give back.
- **An invoice that replaces another one and starts with the new period** needs a plan change or proration at the provider. A
  subscription started here has neither. Switch plan changes off in Stripe's customer portal settings: the changed amount would be
  refused, in sight, and not applied.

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

- `endProviderSubscription(db, workspaceId, subscriptionId, { graceDays, credits })`: marks a subscription as ended when Stripe cannot be
  asked. Look at the provider first: if it goes on there, the customer is charged for it beside what is bought next. What was paid for stays until its
  period ends. Audited as `subscription.provider_marked_ended`. If a payment made after that arrives, it was a mistake: the subscription counts as
  going on again, so a cancel and a deletion do not pass it over. Logged as `provider_end_contradicted`, and audited. An old invoice paid by hand looks the same; then mark it again.
- `closeSubscriptionStart(db, workspaceId, startId, { credits })`: settles a start on the operator's list that nobody can confirm, once its page has
  ended. Audited as `subscription.start_settled`.

`credits` carries the audit recorder; without one the log line is the trail. All but the first answer false, and write nothing,
when the workspace has no such link or refusal. `linkProviderSubscription` answers false, and writes nothing, when
the subscription or the customer belongs to another workspace.
