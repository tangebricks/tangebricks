# Changelog

`@tangebricks/gateway-adapters` stays at 0.0.0. Notable changes are listed here.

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
