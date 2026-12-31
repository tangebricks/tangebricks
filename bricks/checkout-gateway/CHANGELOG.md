# Changelog

## 2.0.0 — who can read invoices is a permission (story 14.46)

### Breaking

- Who can read invoices is now a permission, `checkout-gateway/invoices.read`; owners and admins have it, and members no
  longer read them by default. They get 403 `FORBIDDEN_PERMISSION` from `GET /checkout/invoices` and
  `GET /checkout/invoices/:id`.
- `GET /checkout/sessions/:id` needs `checkout-gateway/sessions.read`, which owners and admins have by default. A person always
  reads the sessions they started.
  - To keep it for members: with rbac-policy, give their custom role the resource `checkout-gateway/invoices` with the
    action `read` (and `checkout-gateway/sessions` with `read`). Without rbac-policy, make the people who need it admins, or
    read the invoices in a route of your own with `CheckoutService`.
  - An API key follows its own role: a `member` key no longer reads invoices, an `admin` key does. A custom role does not
    count for a key. A key is not the person who made it, and neither is a connected AI client: a `member` key reads the
    sessions that same key started, not those people started in the app. A backend that follows people's payments needs an
    `admin` key.
  - A session from before this version that was started without a payment provider does not say who started it, so only
    people with the permission read it. The same holds without a provider for a user id of more than 200 characters.
- Every route except the webhook now looks at the caller's role, also `POST /checkout/sessions`. The roles that pass by default
  are `owner`, `admin` and `member`. An app that mounts the brick itself and sets another role in `ctx` gets 403: set one of
  these three, or a permission resolver that allows it.
- The answers hold the documented fields only. Gone are the raw JSON texts, whose parsed form was already there: `metadata_json`
  (use `metadata`), and on an invoice `billing_details_json` (use `billing_details`) and `line_items_json` (use
  `line_items`). A session's `provider_ref` and `line_items_json` are still there for people with `sessions.read`, and not
  for a person who reads their own session without it. `CheckoutService` returns the same fields.

### Added

- The permission `checkout-gateway/sessions.create` for `POST /checkout/sessions`. Every member has it, as before.
- A session keeps who started it (`customer_id`) also when no payment provider is set. No migration.
- The manifest says what each of the five routes takes and what it answers (`httpRoutes`, with the new `answers`), so the app's
  [typed client](../../docs/typed-client.md) covers them. None of them becomes an MCP tool that was not one (story 15.12).

### Not changed

- `POST /checkout/webhook`.

## 1.2.2 — hono 4.13.28

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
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
