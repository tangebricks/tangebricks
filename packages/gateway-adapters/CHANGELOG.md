# Changelog

`@tangebricks/gateway-adapters` has the version of the tangebricks release it came with. Changes are listed here by story, the newest first; the
[changelog of the releases](https://github.com/tangebricks/tangebricks/blob/main/CHANGELOG.md) says what each release brought.

## Story 14.12 — starting a subscription at Stripe, beta

- With a test-mode key the configured Stripe gateway has `subscriptions`: a customer for a workspace, a hosted page that starts a
  subscription, its state, and the state of a subscription. An error says when Stripe definitely does not have what was named. Written from the documentation of API version 2026-12-16.endive, not yet run against Stripe.
- `subscriptions` also ends a subscription at the period's end or at once, resumes it, closes an open page and makes a customer portal link.
  The state of a subscription says when it is set to end. `customer.subscription.updated` is read as "something changed".
- `verifySubscriptionWebhook` reads `checkout.session.completed` and `checkout.session.expired` for subscriptions, and ignores every
  subscription event whose `livemode` is not the key's. `verifyWebhook` is unchanged.

## Story 14.11 — Stripe subscription events, beta

- The Stripe adapters answer `verifySubscriptionWebhook`: with the same signature and five-minute check as `verifyWebhook`,
  `invoice.paid`, `invoice.payment_failed` and `customer.subscription.deleted` become the sdk's `SubscriptionEvent`. Any
  other event is "ignored", and so is a paid invoice of 0. A paid invoice whose period cannot be read with certainty, such as a prorated one, comes
  without a period, so the brick can show it as not applied. Cashfree has no subscription events yet.
- `verifyWebhook` accepts and refuses what it did before.

## Story 4.2 — built tarball

- The packed tarball carries `dist/` (JavaScript and `.d.ts`, built by `pnpm pack`'s `prepack`) and its `exports`
  point there (`publishConfig`); `src/` still ships alongside. In this repository the package keeps resolving its
  TypeScript sources.
- The tarball carries the README, this changelog, `LICENSE` and `NOTICE`; the package is Apache-2.0.
