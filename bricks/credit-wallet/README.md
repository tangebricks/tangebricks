# @tangebricks/credit-wallet

A per-workspace credit wallet: an atomic double-entry ledger in D1, a balance that cannot go below zero, workspace-scoped
idempotency keys, and payment routes that credit the wallet once a payment provider says an order is paid.

Exports: `createWalletRoutes`, `createWallet` (the service the routes use), `walletCharger` (with `hasPaid` since
story 6.9), the action-cost helpers (`chargeAction`, `setActionCost`, `listActionCosts`, `parseDefaultActionCosts`),
the balance import library (`importWalletBalances`, `parseBalanceFile`), `createFakeGateway` (tests only), the
`PaymentGateway` interface, and the workflow node executors.

## Using outside the monorepo

See [Using bricks outside the monorepo](../../docs/using-bricks-outside-the-monorepo.md) for the whole flow, and
`fixtures/external-app/` for a working project.

- **Install from a tarball.** Nothing is published to the public npm registry yet (the package stays `"private": true`). Run `pnpm pack` here and in `packages/sdk`, then
  depend on both tarballs (`file:` paths) and override `@tangebricks/sdk` to the sdk tarball. Runtime dependencies:
  `@tangebricks/sdk`, `hono` and `zod`. The tarball ships `dist/`, `src/`, `migrations/` and `brick.manifest.json`; the React
  widget in `client/` is not included.
- **Built output.** In the tarball `exports` point at `dist/index.js` (types in `dist/index.d.ts`), built by `pnpm pack`'s
  `prepack`; in this repository they point at `src/index.ts`. Bundle with wrangler or esbuild.
- **Only the ledger.** `@tangebricks/credit-wallet/service` has `createWallet` and `walletCharger` without the routes. See
  [Using part of a brick](../../docs/using-bricks-outside-the-monorepo.md#using-part-of-a-brick) for what you then check yourself.
- **Mount.** The routes are `/wallet`, `/wallet/history`, `/wallet/deduct`, `/wallet/costs`, `/wallet/costs/:action`,
  `/wallet/charge`, `/wallet/transfer`, `/payments/create-order`, `/payments/verify` and `/payments/webhook`, relative to your prefix. Put multi-workspace's `workspaceMiddleware` in
  front of `/wallet`, `/wallet/*` and `/payments/create-order` (not `/payments/verify`, which finds the workspace from
  the order, and not `/payments/webhook`, which the payment provider calls):

  ```ts
  import { createWalletRoutes } from "@tangebricks/credit-wallet";
  import { requireNotSuspended, workspaceMiddleware } from "@tangebricks/multi-workspace";
  import { rateLimit } from "@tangebricks/sdk";

  for (const path of ["/v1/wallet", "/v1/wallet/*", "/v1/payments/create-order"]) {
    app.use(path, workspaceMiddleware);
    app.use(path, requireNotSuspended);
  }
  // the manifest's rateLimits
  app.on("POST", "/v1/wallet/deduct", rateLimit({ bucket: "wallet-deduct", limit: 60, windowSeconds: 60, key: "workspace" }));
  app.on("POST", "/v1/wallet/charge", rateLimit({ bucket: "wallet-charge", limit: 600, windowSeconds: 60, key: "workspace" }));
  app.on("POST", "/v1/wallet/transfer", rateLimit({ bucket: "wallet-transfer", limit: 30, windowSeconds: 60, key: "workspace" }));
  app.on("POST", "/v1/payments/create-order", rateLimit({ bucket: "wallet-create-order", limit: 60, windowSeconds: 60, key: "workspace" }));
  app.on("POST", "/v1/payments/verify", rateLimit({ bucket: "wallet-verify", limit: 60, windowSeconds: 60, key: "ip" }));
  app.on("POST", "/v1/payments/webhook", rateLimit({ bucket: "wallet-webhook", limit: 300, windowSeconds: 60, key: "ip" }));
  app.route("/v1", createWalletRoutes({ gateway: yourPaymentGateway, currency: "INR", creditsPerUnit: 1, minOrderAmount: 1 }));
  ```

  The manifest's `guardPaths` and `rateLimits` paths carry the assembler's `/api` prefix; swap in your own.
  `requireNotSuspended` after the guard is what stops a suspended workspace from spending, and the `wallet-verify`
  IP limit is the only thing in front of `/payments/verify`. `rateLimit` counts in a `px_rate_limits` table: add a
  migration with `PX_RATE_LIMITS_DDL` from `@tangebricks/sdk`.

  Without a `gateway`, or without a `currency`, the payment routes answer 503 `NOT_CONFIGURED`. A gateway is any
  `PaymentGateway` (`createOrder`, `fetchOrder`, `verifyWebhook`, from `@tangebricks/sdk`); `@tangebricks/gateway-adapters` has
  adapters for real providers (see its README).
- **Migrate.** Apply the files listed under `migrations` in `brick.manifest.json`, in that order, after
  multi-workspace's, to the D1 database bound as `DB`. With wrangler, rename the copies so they sort in that order
  across bricks (every brick's files start at `0001_`); `applyMigration` from
  `@tangebricks/sdk` works only from bundled worker code.
- **Workspace registry (optional).** Transfers and the balance import check that a named workspace exists and is not
  suspended by reading multi-workspace's `mw_workspaces` table (`findWorkspaceState` / `hasWorkspaceRegistry` in
  `@tangebricks/sdk`, which look the table up in `sqlite_master` once per database). A host with its own workspace guard and no
  `mw_workspaces` table still works: the check falls back to whether the workspace has a wallet, a transfer's batch
  leaves out the in-batch registry condition, and the import tool cannot create wallets (it has nothing to check an id
  against).
- **Identity.** The brick authenticates no one. Your identity middleware sets `user` (`{ uid }`), and the workspace
  guard sets `workspace` and `ctx`; a route reached without them answers 401 or 400.

## Who can do what (story 14.47)

| Permission | Route | By default |
| --- | --- | --- |
| none | `GET /wallet` (the balance), `GET /wallet/costs` (the prices) | every member |
| `ledger.read` | `GET /wallet/history`, all entries | owner, admin |
| `credits.spend` | `POST /wallet/deduct`, `POST /wallet/charge` | every member |
| `topups.create` | `POST /payments/create-order` | every member |
| `credits.transfer` | `POST /wallet/transfer` (never an API key) | owner, admin |
| `costs.manage` | `PUT` and `DELETE /wallet/costs/:action` | owner, admin |

Without `ledger.read` a person gets the entries whose `userId` is theirs, and the answer says `scope: "own"` instead of
`"workspace"`. An API key, or a connected AI client, gets the entries it made itself. With rbac-policy, give another role a
permission with the resource `credit-wallet/<name>` and its action, for example `credit-wallet/ledger` with `read`. A grant
adds; it cannot take spending away from members.

## Payments (story 2.3)

- **Currency.** `currency` (route option; the assembler fills it from the `paymentCurrency` setting) is the ISO 4217
  code every order is created and verified in, three upper-case letters such as `INR`. It has no default: the setting
  is empty until you choose one, and with a gateway but no currency every payment route answers 503 `NOT_CONFIGURED`.
  Migration `0003` stores each order's currency; an order created before it is held to the configured currency.
- **Units.** Orders are whole major units (rupees), as before, and credits are computed from that stored amount. The
  gateway interface carries minor units (paise), so the wallet converts exactly when it creates an order (500 rupees
  is `amount: 50000`) and converts its stored amount before comparing it with the provider's.
- **Verification.** Before anything is credited, on the client path (`POST /payments/verify`) and the webhook path
  alike, the order is fetched from the provider again and must be `PAID` with the same order id, exactly the stored
  amount, the stored currency and the user who created it. A difference credits nothing and answers 409
  `verification_mismatch`; the log line names the field, never a value. The amount credited is always the stored one,
  and the `order:<id>` ledger key still makes a second confirmation impossible to commit.
- **Provider reference.** Migration 0003 also stores `provider_ref`, the provider's own id for the order, which the
  order is fetched by. If an order cannot be recorded after the provider created it, both ids are logged at error level.
- **Webhook.** `POST /payments/webhook` is for the provider. It has no user and no workspace, so it must not be behind
  the workspace guard (the manifest's `guardPaths` leave it out). It reads the raw body (at most 64 KiB, else 413), asks the
  gateway to verify the signature (401 when it does not hold, nothing credited; 200 `ignored` for a correctly signed
  event that names no order), then confirms the order as above. It answers 200 for
  credited, already processed or an order this wallet does not know (so the provider stops retrying; an
  unknown order is logged at error level with its id and provider reference),
  409 for a mismatch, 409 `PAYMENT_NOT_CONFIRMED` for an order the provider does not show paid yet (story 3.7: its
  webhook can arrive first, so it retries) and 502 when the provider could not be asked (so it retries). A repeated delivery credits once.
  The manifest rate-limits it per IP (`wallet-webhook`). Point the provider's webhook at
  `<your prefix>/payments/webhook`.

## Taking real payments by configuration (story 3.6)

In an assembled app the wallet takes payments through Cashfree or Stripe with no host code. A few settings and Worker
secrets do it; nothing is on by default.

| Setting | Values | Default |
|---------|--------|---------|
| `paymentProvider` | `cashfree`, `stripe`, or empty (no provider) | empty |
| `paymentEnvironment` | `sandbox` (test mode) or `production` (live); must be set with a provider | empty |
| `paymentCurrency` | an ISO 4217 code, such as `INR` | empty |
| `publicOrigin` | the app's public address, `https://host[:port]` (no path) | empty: the request's host, over https |

| Worker secret (optional) | Cashfree | Stripe |
|--------------------------|----------|--------|
| `PX_PAYMENT_KEY_ID` | the App ID (`x-client-id`) | not used |
| `PX_PAYMENT_SECRET_KEY` | the secret key, which also signs Cashfree's webhooks | the secret key (`sk_test_...` or `sk_live_...`) |
| `PX_WALLET_WEBHOOK_SECRET` | not used | this brick's webhook endpoint's signing secret (`whsec_...`) |
| `PX_PAYMENT_WEBHOOK_SECRET` | not used | the shared fallback, used when `PX_WALLET_WEBHOOK_SECRET` is unset |

- **How it is wired.** With `paymentProvider` set, the assembler passes `resolvePaymentGateway` from
  `@tangebricks/gateway-adapters/configured` as the `gatewayResolver` route option (with the provider and environment), and adds
  that package to the app. With it empty the assembled entry has none of this, and the payment routes answer 503
  `NOT_CONFIGURED` as before. The brick itself never imports a provider package.
- **Keys are Worker secrets.** Set them in Studio (Connections, secrets, bound to `credit-wallet`) or with
  `wrangler secret put`. They are read from the request's `env` for each request. They are never settings, vars,
  log lines or responses. A missing secret, an unknown provider, or an environment that is neither `sandbox` nor
  `production` answers 503 `NOT_CONFIGURED` and names only what is missing.
- **Sandbox vs production.** Cashfree's `sandbox` calls `https://sandbox.cashfree.com/pg` and `production` calls
  `https://api.cashfree.com/pg`. Neither is assumed: with a provider and no environment the routes answer 503. For Stripe the key's own mode must match:
  a `sk_live_` key is refused under `sandbox`, and a `sk_test_` key under `production`.
- **Create an order.** `POST /payments/create-order { amount, customerPhone? }`. Cashfree requires the customer's
  phone number (8 to 15 digits, optional +); without it the answer is 400 `CUSTOMER_DETAILS_REQUIRED` and nothing is
  sent. The phone is passed to the provider and never stored. The answer carries the provider's `payment_session_id`,
  which the client opens Cashfree's checkout with (or a Stripe PaymentIntent `client_secret`).
- **Webhook setup.** Cashfree: nothing to set up. Each order carries `order_meta.notify_url`, this brick's own
  `https://<app>/api/payments/webhook`. `<app>` is `publicOrigin` when it is set, otherwise the request's host, always
  over https. A host no provider can reach (localhost, an IP address, a name without a dot) is refused with 503
  `NOTIFY_URL_UNAVAILABLE` before any order is created: set `publicOrigin`. Stripe: add an endpoint for
  `https://<app>/api/payments/webhook` with the `payment_intent.succeeded` event, and store its signing secret as
  `PX_WALLET_WEBHOOK_SECRET`.
- **Both bricks on Stripe.** Stripe gives every endpoint its own signing secret, so credit-wallet and checkout-gateway
  need one each: `PX_WALLET_WEBHOOK_SECRET` for `/api/payments/webhook` and `PX_CHECKOUT_WEBHOOK_SECRET` for
  `/api/checkout/webhook`. `PX_PAYMENT_WEBHOOK_SECRET` is only a fallback for a brick whose own secret is unset; with
  one secret for both, one endpoint's events are refused (401) and Stripe keeps retrying them. Each endpoint receives
  every payment intent event of the account; a brick acknowledges and ignores the other brick's orders. Cashfree needs
  none of this: its webhooks are signed with the account's secret key, and each order names its own brick's URL.
- **Credited only by the verified webhook.** With a configured provider, `POST /payments/verify` (the client's return
  path) never credits. It answers `{ status: "pending" | "PAID", credited: false }` from the stored order. The wallet
  is credited only when a webhook passes every check:
  - the provider's signature over the exact raw body (Cashfree: base64 HMAC-SHA256 of `x-webhook-timestamp` + body
    with the secret key; Stripe: `Stripe-Signature` `v1` HMAC-SHA256 of `t.body` with the endpoint secret);
  - a timestamp within five minutes of now;
  - an order id in the wallet's own format that the wallet recorded;
  - the order re-fetched from the provider: `PAID`, with the same order id, exactly the stored amount, the stored
    currency and the customer who created it.

  The credit goes to the workspace stored with the order, never one named by the request. Each order is applied
  once (ledger key `order:<id>`), however often or however concurrently the provider delivers. A forged, unsigned or
  stale webhook is 401 and writes a warning log line with no header, body or secret. A mismatch is 409 and logs the
  field's name only. A provider outage is 502, so the provider retries. If the order's ledger key is already held by
  another operation, nothing is credited, the answer is 500 `LEDGER_KEY_CONFLICT` (so the provider retries) and an
  error line is logged. Client idempotency keys starting with `order:` are refused (400 `IDEMPOTENCY_KEY_RESERVED`) on
  `/wallet/deduct`, `/wallet/charge` and `/wallet/transfer`, so a client cannot take an order's key. Story 3.7: so are
  keys starting with `plan-credits:`, which subscription-plans grants plan credits under. A Stripe intent
  counts as paid only when its `amount_received` equals its `amount`.
- **Webhook-only by default (2.0.0, story 3.11).**
  - *Configured* (an assembled app: `paymentProvider` set, no `gateway` passed): the wallet is credited only by the
    verified webhook; `POST /payments/verify` never credits.
  - *Host-passed gateway* (`createWalletRoutes({ gateway })` in your own code): the same. `POST /payments/verify`
    reports the stored order's state (`pending` or `PAID`, always `credited: false`) and the verified webhook credits.
    A host that wants the client path to credit too opts in explicitly with
    `createWalletRoutes({ gateway, clientVerifyCredits: true })`: verify then re-fetches the order from the provider and
    checks it exactly as the webhook does, and may credit it once (the pre-2.0.0 behaviour). The option is a host's
    choice in code, not a manifest setting, and it does nothing without a host-passed `gateway`.
- Refunds are not part of this (epic 5).

## Paid credits (story 6.9)

Other bricks can ask whether a workspace has ever paid: `walletCharger.hasPaid(db, workspaceId)` (llm-gateway uses it
to give workspaces that never paid a smaller, shared part of its daily AI cap).

- **The marker.** Every ledger row has `paid` (migration 0005, 0 or 1, default 0), and a verified payment that credits
  nothing is recorded in `credit_paid_marks` by `walletCharger.markPaid(db, workspaceId, key)` (once per key, no ledger
  row; subscription-plans uses it for a paid plan with no plan credits). `hasPaid` is true when the workspace has a mark,
  a row with `paid = 1`, or a top-up that only a verified payment writes (see the backfill below: a row written by a
  Worker older than 2.1.0 while a deploy rolls out still counts). Every read is index-backed. It stays true after the
  credits are spent.
- **Any verified payment counts,** including one made in a provider's sandbox (test mode): it is a verified payment as
  far as the wallet can tell. An app that takes sandbox payments should expect test workspaces to count as paid.
- **Paid:** the wallet's verified-order top-up (`order:<id>`, written by `confirmOrder` after the provider's order is
  re-fetched and matches), and a grant made with `{ paid: true }`:
  `walletCharger.grant(db, ws, milli, key, reason, userId?, metadata?, { paid: true })`. Pass it only from code that has
  verified the payment itself; subscription-plans passes it for the refill of a verified plan payment
  (`plan-credits:<plan>:order:<id>`). A paid retry of a grant already on the ledger is a duplicate and marks that
  row paid (nothing else changes); an unpaid retry never unmarks one. When the provider retries an order that is already
  processed, `confirmOrder` marks that order's own top-up paid (a top-up an older Worker wrote during a deploy). A
  marker that cannot be written is logged and never changes the answer.
- **Not paid:** free-plan period grants, operator grants (`platform-grant:`), refunds, imported balances (`import:`),
  transfers in, and every deduction. A host running the brick as a shadow of its own wallet (story 2.9) marks its own
  paid top-ups by passing `{ paid: true }` to `grant`. checkout-gateway's verified sessions do not reach the wallet
  (that brick has no wallet capability), so a session paid through it does not mark the workspace paid; a host that
  wants it to can call `markPaid` with the session's id after its own verified webhook.
- **Backfill.** Migration 0005 marks the rows written before it from the only keys a verified payment ever wrote: an
  `order:<id>` top-up whose metadata names the same order, and a `plan-credits:<plan>:order:<id>` top-up. This is the
  only place "paid" is read from a key prefix.
- **Without migration 0005** `hasPaid` throws (no such table or column), and llm-gateway then treats the workspace as
  unpaid.

## Credits, action costs and transfers (story 2.5)

- **Units.** Every credit amount is stored as a whole number of thousandths of a credit ("milli-credits"): 1 credit is
  1000, 0.2 credits is 200. Migration `0004` renames the columns (`credit_wallets.balance_milli`,
  `credit_ledger.amount_milli` and `balance_after_milli`) and multiplies every existing value by 1000 in the same
  migration, so a query still written for whole credits fails ("no such column") instead of misreading the units. The
  CHECKs (`balance_milli >= 0`, `balance_after_milli >= 0`) and the per-workspace idempotency key are unchanged. Order
  amounts (`credit_orders.amount`) are money, not credits, and stay whole major units.
- **Converting.** `toMilli`, `fromMilli` and `formatMilli` in `@tangebricks/sdk` are the one conversion. `toMilli` reads a
  number through its shortest decimal text, or a decimal string, exactly, and refuses more than three decimals, a
  negative, NaN, Infinity, exponent notation (`"1e-3"`) and anything past a safe integer. Nothing adds or subtracts
  credits as floats.
- **Routes.** A credit amount in a body may be a number or a decimal string with up to three decimals (`0.2`,
  `"12.345"`); `0.0001` or the string `"1e-3"` is 400. A JSON *number* written `1e-3` is a different matter: JSON
  parsing turns it into 0.001 before the route sees it, so it is accepted as 0.001 (exactly 1 thousandth). Only the
  string form of exponent notation is refused. Every amount comes back twice: in credits (`currentBalance`, `amount`,
  `balanceAfter`, `charged`, `credits`) and in thousandths (`currentBalanceMilli`, `amountMilli`, `balanceAfterMilli`,
  `chargedMilli`, `creditsMilli`).
- **Library API.** `createWallet` speaks thousandths only, and its names say so: `openWallet(ws, initialBalanceMilli)`,
  `getBalanceMilli`, `deduct({ amountMilli })`, `refund({ amountMilli })`, results with `balanceAfterMilli` and
  `creditsMilli`. `walletCharger` likewise: `balanceMilli`, `debit(db, ws, milli, ...)`, `refund(db, ws, milli, ...)`
  and `settled()` returning `{ milli, type }`. A caller written for whole credits fails to compile.
- **Credits that are due.** When a charge or transfer finds too little in the wallet, and for `GET /wallet`, the wallet first
  calls the function set with `walletCharger.useCreditSource(source)`, then reads the balance again. subscription-plans sets one
  that grants the month's plan credits. There is one per Worker. It has to add each credit once (`walletCharger.grant` with a key
  of its own) and do nothing when none are due. A charge the balance covers never calls it. `walletCharger.balanceMilli(db, ws)` only
  reads; pass what you need as the third argument, and credits that are due are added when the balance is below it.
- **Workflow node.** `credit-wallet.deduct` keeps a whole-credit `amount` in its config (the catalog declares it an
  integer) and converts it to thousandths; its output carries `charged`/`balanceAfter` and their `...Milli` pairs.
- **Top-ups.** The `creditsPerUnit` route option may be a decimal with up to three places (`"2.125"`); it is held as
  thousandths and multiplies the order's whole amount in integers. The `creditsPerUnit` setting of an assembled app is
  still a whole number, because manifest settings have no decimal type.
- **Action costs.** `credit_action_costs` holds a workspace's price per action name (`^[a-z][a-z0-9_.:-]{0,63}$`), in
  thousandths, 0 or more. `GET /wallet/costs` (any member) lists the workspace's own costs and the defaults that still
  apply; `PUT /wallet/costs/:action { cost }` and `DELETE /wallet/costs/:action` are owner/admin only.
  `POST /wallet/charge { action, quantity?, idempotencyKey, reason? }` takes cost x quantity (quantity 1 to 10000) from
  the caller's workspace once per key: 404 `UNKNOWN_ACTION` when nothing prices the action, 402 `INSUFFICIENT_CREDITS`
  when the balance cannot cover it, and a retry with the same key answers `duplicate: true`. The optional
  `defaultActionCosts` setting (`email.send:0.2,message.send:0.5`, empty by default) prices an action only for a
  workspace with no row of its own. A free action (cost 0) takes nothing but still records a zero-amount deduction
  under its key, so a retry after a price change is a duplicate. An action listed twice keeps its first cost, and a cost is at most 999999.999 (the
  pattern and the parser agree, so a value the assembler accepts never fails when the routes are built). Nothing has a
  built-in price. Other bricks charge through
  `walletCharger.chargeAction(db, ws, action, quantity, key, reason, { defaultCosts?, userId? })`.
- **Idempotency keys.** Deductions, top-ups, charges and transfers share one key space per workspace. Every deduction
  records an operation tag in its metadata: `op: "deduct"` (the route), `op: "node"` with the `node_id` (the workflow
  node), `op: "charger"` (`walletCharger.debit`), `op: "action"` with the action and quantity (charges), `op: "wallet"`
  (any other library call). A retry answers `duplicate: true` only when the row already under its key is the same
  operation: a deduction of the same amount with the same tags, a top-up of the same amount, or a transfer to the same
  destination of the same amount. On the routes it must also be the same caller's: another member who sends the key gets the 409.
  Your own code gets that rule with `onlyOwnRetry: true`. A row written before the tags existed matches nothing new. Any other reuse is 409 `IDEMPOTENCY_KEY_REUSED`
  (`idempotency_key_reused` / `IDEMPOTENCY_KEY_REUSED` from the library and `walletCharger`) and takes nothing.
- **Operator grants (story 2.6).** `walletCharger.grant(db, ws, milli, key, reason, userId?)` adds credits as a top-up
  tagged `op: "grant"`, once per key (a retry of the same grant is a duplicate; any other use of the key is
  `IDEMPOTENCY_KEY_REUSED`). A workspace with no wallet gets one only while it is live (registered and not suspended).
  platform-admin's `POST /api/platform/workspaces/:id/credits` uses it.
- **Transfers.** `POST /wallet/transfer { toWorkspaceId, amount, idempotencyKey, note? }` moves credits from the
  caller's workspace to another workspace's existing wallet. Owner/admin of the source only, and never an API key (403
  `API_KEY_FORBIDDEN`). One D1 batch debits the source (the CHECK refuses an overdraw and rolls everything back),
  credits the destination and writes two ledger rows, `transfer_out` and `transfer_in`, sharing a generated
  `transfer_code`; the destination's row carries the amount and the code and nothing else of the source. Idempotent per
  (source workspace, key); the same key for another destination or amount is 409. 400 for a transfer to itself or an
  amount below 0.001; 402 for more than the balance, checked before anything about the destination, so a caller who
  cannot cover the amount learns nothing about it; 404 `DESTINATION_NOT_FOUND` for a destination that is not a live
  workspace, is suspended (read from `mw_workspaces` with `findWorkspaceState` from `@tangebricks/sdk`, the row the workspace
  guard reads) or has no wallet, the same answer in every case. The destination's state is checked again inside the
  transfer's batch, so a suspension or deletion that lands between the check and the batch rolls the transfer back.
- **Importing balances.** `node scripts/import-wallet-balances.ts <file.json|file.csv> [--sqlite <db>] [--apply]
  [--round half-up|down] [--allow-existing] [--create-wallets] [--out report.json]` loads `{ workspaceId, balance }` rows, the balance as decimal text in
  credits (`"12.345"`, `"0.2"`, `"7"`). Conversion is exact string parsing; more than three decimals is refused unless
  `--round` is given, and then every rounded row is reported. In JSON the balance must be a string; a JSON number is
  refused (it has already been through a float). Every id must be an existing workspace (suspended ones included); one without a wallet is refused
  unless `--create-wallets` (which still needs the workspace to exist), and one whose wallet already holds credits or an
  import from any file is refused unless `--allow-existing` (recorded in the report). Every row and the totals are
  checked before anything is written. A dry run is the default; `--apply` writes one top-up per
  workspace under the key `import:<file-sha256>:<workspaceId>` through the wallet's own code, so a re-run credits
  nothing twice. The report gives the source total and the imported total, exact to the thousandth, compares each
  workspace's resulting balance (read back) with its source balance, and counts every row that differs. Mapping another system's export to `{ workspaceId, balance }` happens before the tool. The library
  (`importWalletBalances`) runs against any `D1Like`; the script opens a local SQLite file. For a hosted D1 database,
  call `importWalletBalances` with a `D1Like` over the D1 REST endpoint against the live database (as
  `packages/deploy/src/h5-hosted.ts` does with `restD1`), or quiesce the wallet before reloading a copy. A row that fails
  while writing is reported and the rest go on; `reconciled` is true only with no refused row.
- **Running as a shadow of a host's wallet (story 2.9).** A host that keeps its own balances can mirror each change
  into this brick before switching to it: `walletCharger.debit` / `grant` under a key derived from its own ledger row
  (so a replay is a no-op), with that row's id in the optional trailing `metadata` argument, and, for a transfer, a
  `debit` on the source and a `grant` on the destination, each keyed by its own ledger row. Seed the brick's wallets
  once with `importWalletBalances` (dry run first, `createWallets` for workspaces with no wallet). Then
  `reconcileWallets(db, rows)` takes the host's `{ workspaceId, balanceMilli }` rows (converted to thousandths with
  `toMilli` or `toMilliRounded` from `@tangebricks/sdk`), reads this brick's balances and reports each difference, the
  totals and `exact`. It writes nothing, and reads the brick's balances in one query per chunk of at most 90
  workspaces, so a host pages its own workspace list (a few hundred per call) rather than querying one by one. The brick refuses an overdraw that a host without such a check accepts; that
  shows up as a difference, which is what reconciliation is for. `walletShadowReport(group, result, checkedAt?)` turns
  that result into the sdk's `ShadowReport` (`{ group, exact, compared, differing, checkedAt }`) for a host reporting
  its migration per route group (story 2.11, docs/migrating-an-existing-app.md).
- **Erasure.** `credit_ledger` is retained when a user or a workspace is erased (`erase: "retain"`): it is the financial record every
  balance is the sum of, and a transfer is two rows in two workspaces, so deleting one user's rows would leave half a
  transfer. `user_id` cannot be anonymized because the ledger requires it. This follows the owner's
  decision that money records are kept.
