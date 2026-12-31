# Changelog

## 1.3.0 — the routes are declared (story 15.12)

### Added

- The manifest lists the brick's five routes with what they take and answer (`httpRoutes`), and the two that need no workspace
  permission (`permissionExempt`), so the app's [typed client](../../docs/typed-client.md) covers them. No route behaves
  differently, and none becomes an MCP tool.

## 1.2.2 — hono 4.13.26

### Security

- hono 4.13.26 (from 4.13.20), which fixes GHSA-fchq-xxfc-3c5m. The flaw is in Hono's AWS Lambda adapters, which this
  brick does not use; no code change. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 1.2.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 1.2.0 — webhook retried until the payment shows

### Story 3.7

- `POST /checkout/webhook` answers 409 `PAYMENT_NOT_CONFIRMED` (was 200) when the order re-fetched from the provider is
  not paid yet, so the provider retries a webhook that arrived before the payment shows. The session stays pending.

## 1.1.0 — payments by configuration

### Story 3.6: test-mode checkout

- New settings `paymentProvider` (`cashfree`, `stripe`, or empty, the default) and `paymentEnvironment` (`sandbox` or
  `production`, empty by default and set explicitly), and the optional Worker secrets `PX_PAYMENT_KEY_ID`,
  `PX_PAYMENT_SECRET_KEY` and `PX_PAYMENT_WEBHOOK_SECRET`. With a provider set, sessions create the provider's order
  through `resolvePaymentGateway` (`@poc/gateway-adapters/configured`), and the provider is told to notify
  `/checkout/webhook`. A missing secret answers 503 `NOT_CONFIGURED`. Without a provider nothing changes.
- `POST /checkout/sessions` takes an optional `customerPhone` for providers that require one (Cashfree).
- A refused webhook now writes a warning log line. The line holds no header, body or secret.
- New setting `publicOrigin` and optional secret `PX_CHECKOUT_WEBHOOK_SECRET` (this brick's own Stripe endpoint secret,
  falling back to `PX_PAYMENT_WEBHOOK_SECRET`). A host no provider can reach is 503 `NOTIFY_URL_UNAVAILABLE`.

## 1.0.0 — initial versioned release
