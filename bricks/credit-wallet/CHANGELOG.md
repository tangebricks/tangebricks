# Changelog

## 3.1.0 — the ledger without the routes (story 15.8)

### Added

- `@tangebricks/credit-wallet/service` exports `createWallet`, `walletCharger` and their types, without the HTTP routes and without Hono.
  They are the same functions as in the main import. No migration, and the main import is as it was.
- `walletCharger.useCreditSource(source)`: a function the wallet calls before it refuses a charge and for `GET /wallet`, to add
  credits that are due. subscription-plans gives it one, so a new workspace has its plan's credits on its first use. Without a
  source nothing changes.
- `walletCharger.balanceMilli` takes an optional third argument, the amount that is needed.

## 3.0.0 — who can read the whole credit history is a permission (story 14.47)

### Breaking

- Who can read the whole credit history is now a permission, `credit-wallet/ledger.read`; owners and admins have it. A
  member gets their own entries from `GET /wallet/history`: the ones whose `userId` is theirs. A page that
  shows everybody's spending to members now shows them their own.
  - To keep it for members: with rbac-policy, give their custom role the resource `credit-wallet/ledger` with the action
    `read`. Without rbac-policy, make the people who need it admins, or read the ledger in a route of your own.
  - An API key follows its own role: a `member` key reads its own entries, an `admin` key reads all. A custom role does not
    count for a key. A connected AI client is not the person who connected it.
  - Entries no person made (`userId` is `system`, `transfer` or `import`) are read with the permission only.
- Spending and starting a top-up now look at the caller's role. The roles that pass by default are `owner`, `admin` and
  `member`, so every member does both as before. An app that mounts the brick itself and sets another role gets 403: set one
  of these three, or a permission resolver that allows it.
- A caller who may not transfer credits or set a price still gets 403: the code is now
  `FORBIDDEN_PERMISSION` with the `permission`, before it was `FORBIDDEN_ROLE` with `role` and `requiredRole`.

- An idempotency key answers only the caller who used it. `POST /wallet/deduct`, `/wallet/charge` and `/wallet/transfer` answer a
  retry by the same person as before. The same key from another member is 409 `IDEMPOTENCY_KEY_REUSED`, also for the same amount,
  and takes nothing. If several people of a workspace send one key on purpose, treat this 409 as "somebody did it already".
  Each API key is a caller of its own: a retry with another key, or by the person who made the key, gets the 409 too. Do not
  answer it with a new idempotency key before you have looked at the history, or the work may be charged twice.

### Added

- `onlyOwnRetry` on `createWallet(...).deduct`, `.transfer` and `chargeAction`: the same rule for your own code. Without it a retry is
  matched as before, whoever makes it (`walletCharger` and the workflow node do not set it).
- The permissions `credits.spend` (`POST /wallet/deduct` and `/wallet/charge`) and `topups.create`
  (`POST /payments/create-order`) for every member, and `credits.transfer` and `costs.manage`, which owners and
  admins have. An API key still never transfers credits.
- `GET /wallet/history` says which list it is: `scope` is `workspace` or `own`.
- Migration 0006: an index. No data changes.

### Not changed

- Every member sees the balance (`GET /wallet`) and the prices (`GET /wallet/costs`).
- Amounts, limits and payment checks.

## 2.1.2 — the balance read retries a temporary D1 error (story 4.29)

### Changed

- `getBalanceMilli` (the balance route, the charger and the costs read through it) retries a temporary D1 error
  (`Network connection lost.`, a storage reset and the like) with the sdk's `withD1Retry`: at most 3 attempts, about
  300 ms of waiting. Any other error is thrown at once, as before. No write is retried. See docs/d1-limits.md.

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 2.1.1 — source comments tidied (story 4.12)

### Changed

- Two option comments in `src/routes.ts` no longer refer to another product's settings; no behaviour change.
- NOTICE names the current copyright holders.

## 2.1.0 — paid credits (story 6.9)

- **`walletCharger.hasPaid(db, workspaceId)`**: true once a verified payment has been applied to the workspace (a paid
  ledger row, a paid mark, or a top-up only a verified payment writes), false otherwise, including for a workspace with
  no wallet. It never turns false again. llm-gateway asks it to decide whether a workspace shares the unpaid pool of its
  daily AI cap. Any verified payment counts, sandbox (test mode) payments included.
- **`walletCharger.markPaid(db, workspaceId, key)`**: records a verified payment that credits nothing (a paid plan with
  no plan credits), once per key, in the new `credit_paid_marks` table. No ledger row is written.
- **Migration 0005** adds `credit_ledger.paid` (0 or 1, default 0), a partial index on the paid rows and the
  `credit_paid_marks` table. Existing writers and readers keep working: a row written without the column is unpaid.
- **Rolling deploys.** A provider's retry of an order that is already processed marks that order's own top-up paid, and
  `hasPaid` also recognises a verified-payment top-up by its key, so a top-up an older Worker wrote while the deploy
  rolled out still counts.
- **What is paid.** The wallet's own verified-order top-up (`order:<id>`, written by `confirmOrder`) and a grant made with
  `walletCharger.grant(..., metadata, { paid: true })` (subscription-plans 4.1.0 passes it for a verified plan payment's
  refill). Free-plan grants, operator grants, refunds, imported balances and transfers are not.
- **Backfill.** Rows written before 0005 are marked from the only keys a verified payment ever wrote: an `order:<id>`
  top-up whose metadata names the same order, and a `plan-credits:<plan>:order:<id>` top-up. This is the one place
  "paid" is read from a key; from 0005 on the marker is written by the code that verified the payment.
- **Grant retries.** A retry is the same operation as before (`op: "grant"`, same amount). A paid retry of a grant
  already on the ledger is a duplicate and marks that row paid, so a paid refill written by an older wallet and retried
  after the upgrade is recognised instead of refused.
- A minor version: the capability only gains a method and an optional argument. Code that reads `hasPaid` must allow
  for a wallet without it (an older credit-wallet).

## 2.0.0 — webhook-only by default

### Story 3.11: a host-passed gateway no longer credits on the client's verify (breaking)

- `createWalletRoutes({ gateway })` (a host passing its own `PaymentGateway` in code) is now credited only by the
  verified webhook, like an assembled app with `paymentProvider` set. `POST /payments/verify` reports the stored order's
  state (`pending` or `PAID`, always `credited: false`) and never credits.
- **Required change for hosts:** a host that mounts `createWalletRoutes` with its own `gateway` and relies on
  `POST /payments/verify` to credit must either deliver the provider's signed webhook to `POST /payments/webhook` (the
  recommended path) or opt in explicitly with `createWalletRoutes({ gateway, clientVerifyCredits: true })`, which
  restores the 1.x verify behaviour (re-fetch the order, check it as the webhook does, credit it once). The option is a
  host option in code, not a manifest setting, and has no effect without a host-passed `gateway`.
- **Existing projects:** a major version. An assembly checked against a project's previous lock refuses the move from
  1.x (`UPGRADE_MAJOR_REQUIRES_ACK`) until it is acknowledged with `acknowledgeUpgrades: ["credit-wallet@2"]`, and a
  provisioner deploy over a deployed 1.x lock is blocked (`BRICK_MAJOR_UNACKNOWLEDGED`) until it is planned with
  `allowMajor`. Assembled apps never pass a gateway, so their behaviour does not change.
- Hosts that use only the wallet library (`createWallet`, `walletCharger`, `importWalletBalances`, `reconcileWallets`)
  and do not mount `createWalletRoutes` are not affected. Assembled apps are not affected (they never pass a gateway).

### Story 3.7: plan payments

- `POST /payments/webhook` answers 409 `PAYMENT_NOT_CONFIRMED` (was 200) when the order re-fetched from the provider is
  not paid yet, so the provider retries a webhook that arrived before the payment shows. Nothing is credited. The
  client's `POST /payments/verify` is unchanged.
- Client idempotency keys starting with `plan-credits:` are refused too (400 `IDEMPOTENCY_KEY_RESERVED`) on
  `/wallet/deduct`, `/wallet/charge` and `/wallet/transfer`: subscription-plans grants credits under those keys.

## 1.3.0 — payments by configuration, credited only by the verified webhook

### Story 3.6: test-mode checkout

- New settings `paymentProvider` (`cashfree`, `stripe`, or empty, the default) and `paymentEnvironment` (`sandbox` or
  `production`, empty by default: either one must be set explicitly, neither is assumed). With a provider set, the assembler passes
  `resolvePaymentGateway` from `@poc/gateway-adapters/configured`, and the routes build that provider's gateway per
  request from the optional Worker secrets `PX_PAYMENT_KEY_ID`, `PX_PAYMENT_SECRET_KEY` and `PX_PAYMENT_WEBHOOK_SECRET`.
  A missing secret, an unknown provider or a Stripe key for the other environment answers 503 `NOT_CONFIGURED`. Without
  a provider nothing changes, and the assembled entry is the same apart from the version.
- With a configured gateway the wallet is credited only by the verified webhook. `POST /payments/verify` (the client's
  return path) then reports the stored order's state (`pending` or `PAID`, always `credited: false`) and never credits. A
  host that passes its own `gateway` keeps the earlier verify behaviour.
- `POST /payments/create-order` takes an optional `customerPhone` (8 to 15 digits, optional leading +). It is passed to
  the provider and never stored. Cashfree refuses an order without one (400 `CUSTOMER_DETAILS_REQUIRED`). The provider is
  told to notify this brick's own `/payments/webhook` (Cashfree's `order_meta.notify_url`).
- A refused webhook (missing, forged or stale signature) now writes a warning log line. The line holds no header, body
  or secret.
- New setting `publicOrigin` (the app's public `https://` address) and optional secret `PX_WALLET_WEBHOOK_SECRET` (this
  brick's own Stripe endpoint secret, falling back to `PX_PAYMENT_WEBHOOK_SECRET`). The notify URL is `publicOrigin`,
  else the request's host over https; a host no provider can reach is 503 `NOTIFY_URL_UNAVAILABLE`.
- Client idempotency keys starting with `order:` are refused (400 `IDEMPOTENCY_KEY_RESERVED`) on `/wallet/deduct`,
  `/wallet/charge` and `/wallet/transfer`. When an order's ledger key is held by anything but that order's top-up,
  `confirmOrder` returns `ledger_key_conflict` (500 on the routes, logged) instead of `already_processed`.

## 1.2.0 — shadow report

### Story 2.11: migration switch

- `walletShadowReport(group, result, checkedAt?)`: turns a `reconcileWallets` result into the sdk's generic
  `ShadowReport` `{ group, exact, compared, differing, checkedAt }`. `compared` is every row given, `differing` counts
  mismatched and refused rows, `exact` is the result's own, and `checkedAt` (a `Date` or ISO string) defaults to now.
  Nothing else changes.

## 1.1.0 — milli credits, transfers, real payment adapters, operator grants, shadow reconciliation

Everything below ships together in the 1.1.0 tarball. Stories 2.3, 2.5 and 2.6 were released under this version; they
are no longer "Unreleased".

### Story 2.9: shadow reconciliation and ledger metadata

- `walletCharger.debit`, `grant` and `refund` take an optional trailing `metadata` (a plain JSON object, at most 2000
  characters as JSON), merged into the ledger row's metadata. The operation tag (`op`, and `refunds` on a refund) wins
  over a key of the same name, and metadata plays no part in deciding whether a retry is the same operation. Without
  it, behaviour is unchanged. A host mirroring its own ledger records its row id here.
- `reconcileWallets(db, [{ workspaceId, balanceMilli }])`: compares a host's balances (in thousandths) with this
  brick's, read-only. Per row `{ workspaceId, hostMilli, brickMilli, diffMilli, refused }` (a workspace with no wallet
  has `brickMilli: null` and is compared as 0), the totals, `mismatchedRows`, `missingWallets`, `refusedRows`, and
  `exact`, true only when every row was read and every difference is 0. It reads the brick's balances in one query per
  chunk of at most 90 workspaces (never one query per workspace), so a host can page through thousands of workspaces
  within D1's limits.

### Story 2.6: operator grants

- `walletCharger.grant(db, ws, milli, key, reason, userId?)`: an idempotent top-up tagged `op: "grant"`, for
  platform-admin's credit grants. A retry is a duplicate only when the row under the key is a grant of the same amount;
  any other use of the key is `IDEMPOTENCY_KEY_REUSED`. A missing wallet is opened only for a live workspace (registered
  and not suspended), otherwise `WALLET_NOT_FOUND`.
- `createWallet().refund` takes an optional `match` (tags recorded on the top-up and required of a duplicate), as
  `deduct` already did. Without it, behaviour is unchanged.

### Story 2.5: fractional credits, action costs, transfers

- **Breaking: credits are thousandths.** Migration 0004 stores every credit amount as a whole number of thousandths
  (`credit_wallets.balance_milli`, `credit_ledger.amount_milli`, `credit_ledger.balance_after_milli`), renaming the
  columns and multiplying every existing value by 1000 in the same migration. CHECKs and indexes are kept;
  `credit_ledger` is rebuilt (through `credit_ledger_v3`) to add the transfer types and `transfer_code`. Order amounts
  are money and are unchanged.
- **Breaking for library callers.** `createWallet` and `walletCharger` take and return thousandths, under new names:
  `getBalanceMilli`, `deduct/refund({ amountMilli })`, `balanceAfterMilli`, `creditsMilli`,
  `walletCharger.balanceMilli`, `debit/refund(db, ws, milli, ...)`, `settled() -> { milli, type }`. Whole-credit code
  fails to compile.
- **Routes accept decimals.** Credit amounts may have up to three decimals (a number or a decimal string); responses
  carry both credits and thousandths (`currentBalanceMilli`, `amountMilli`, `balanceAfterMilli`, `chargedMilli`,
  `creditsMilli`). The `creditsPerUnit` route option may be a decimal with up to three places.
- **Action costs.** New `credit_action_costs` table; `GET /wallet/costs`, owner/admin `PUT` and `DELETE
  /wallet/costs/:action`, `POST /wallet/charge` (rate limit `wallet-charge`), the optional `defaultActionCosts` setting
  and `walletCharger.chargeAction`.
- **Transfers.** `POST /wallet/transfer` (owner/admin, never an API key; rate limit `wallet-transfer`): one atomic
  batch, two ledger rows (`transfer_out`, `transfer_in`) sharing a `transfer_code`, idempotent per source workspace and
  key.
- **Import tool.** `scripts/import-wallet-balances.ts` and `importWalletBalances` load decimal balances exactly, dry run
  by default, with a reconciliation report.
- **Idempotency keys are checked for the same operation.** A key already on the workspace's ledger answers
  `duplicate: true` only for the same operation (same type and amount; for a charge, the same action and quantity);
  anything else is 409 `IDEMPOTENCY_KEY_REUSED` and takes nothing.
- **Transfer destinations** must be live, unsuspended workspaces (`findWorkspaceState` in `@poc/sdk`) with a wallet;
  sufficiency is checked first.
- **`defaultActionCosts`** costs are capped at 999999.999 in both the pattern and the parser; a duplicate action keeps
  its first cost.
- **Erasure:** `credit_ledger` is now retained on user erasure (financial records), not deleted.
- The import tool refuses unknown workspaces, wallet-less workspaces (unless `--create-wallets`), wallets that already
  hold credits or an import (unless `--allow-existing`) and JSON number balances, and reconciles resulting balances.
- The client reads the new fields; the widget shows credits to the thousandth (unchanged code: `toLocaleString`).

### Story 2.3: real payment adapters

- **Breaking for host-written gateways: the unit rule.** Every amount on `PaymentGateway` is now a whole number in the
  currency's minor unit (paise, cents), and the field is renamed so an adapter written for the old contract fails to
  compile instead of charging the wrong amount: `createOrder({ orderId, amountMinor, currency, customerId })` and
  `GatewayOrder.amountMinor`. The wallet's own orders stay in whole major units (rupees); it converts with
  `toMinorUnits` from `@poc/sdk` when it creates an order and before it compares the provider's amount.
- **`providerRef`.** `createOrder` returns the provider's own reference for the order, the wallet stores it
  (`credit_orders.provider_ref`, migration 0003), and `fetchOrder(orderId, providerRef)` receives it back.
- **`verifyWebhook`** returns `{ kind: "invalid" }` (401), `{ kind: "ignored" }` (200) or
  `{ kind: "order", orderId, providerRef? }` instead of `{ orderId } | null`.
- **Verification.** A "PAID" answer is credited only if the order id, the exact amount, the currency and the customer
  match the stored order; a mismatch answers 409 `verification_mismatch` and credits nothing.
- **Currency.** New `currency` route option (`paymentCurrency` setting, an ISO 4217 code, empty by default); with a
  gateway and no currency the payment routes answer 503 `NOT_CONFIGURED`. Migration 0003 stores each order's currency.
- **Webhook.** New unguarded `POST /payments/webhook` (64 KiB body limit, IP rate limit `wallet-webhook`).

## 1.0.0 — initial versioned release
