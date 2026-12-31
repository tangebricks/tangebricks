# Changelog

## 3.0.0 — who can read vendors' numbers is a permission (story 14.47)

### Breaking

- Who can read vendors' terms, balances and payouts is now a permission: `marketplace-splits/contracts.read`,
  `balances.read` and `payouts.read`. Owners and admins have them, and members no longer read them by default. They get 403
  `FORBIDDEN_PERMISSION` from `GET /marketplace/contracts/:vendorId`, `/marketplace/balances/:vendorId` and
  `/marketplace/payouts`, the same for a vendor that exists and one that does not.
  - To keep it for members: with rbac-policy, give their custom role the resource `marketplace-splits/balances` with the
    action `read` (and `contracts` and `payouts` in the same way). Without rbac-policy, make the people who need it admins.
  - For a seller who should see their own numbers, add a route to your app: a vendor id is a text your app chooses, so only
    your app knows which person it is. The README shows how.
  - An API key follows its own role: a `member` key no longer reads them, an `admin` key does. A custom role does not count
    for a key.

- `MarketplaceSplitsService.listPayouts(workspaceId, vendorId)` with a blank `vendorId` gives no payouts. Before, it gave
  everybody's. Leave the vendor id out to list all.
- An idempotency key answers only the caller who used it. `POST /marketplace/splits` and `/marketplace/payouts` answer a retry by
  the same person as before. The same key from another person is 409 `IDEMPOTENCY_KEY_REUSED`, also for the same request, and
  records nothing. Each API key is a caller of its own, so retry with the key that made the request.

### Added

- Migration `0003_key_owner.sql`: the column `key_owner` on `split_transactions` and `split_ledger`, a hash of the workspace, the key and
  the caller. What was recorded before has none and answers a retry by anybody, as before.
- `userId` on `MarketplaceSplitsService.processSplit` and `.requestPayout`, optional: whose key it is.

### Not changed

- Setting terms, and who may record a split and pay out.

## 2.0.0 — atomic payouts, permissions and 404s (issue #154)

### Breaking

- `POST /marketplace/splits` and `POST /marketplace/payouts` need an idempotency key (the `Idempotency-Key` header or
  `idempotencyKey` in the body, 1 to 128 characters). A retry answers 200 with the first result; the same key with other
  values is 409 `IDEMPOTENCY_KEY_REUSED`. Without a key the answer is 400 `IDEMPOTENCY_KEY_REQUIRED`.
- Setting a contract, recording a split and requesting a payout need `marketplace-splits/contracts.manage`,
  `splits.record` and `payouts.request` (owner and admin by default). A plain member gets 403.
- A vendor with no contract and no split in the workspace is 404 `VENDOR_NOT_FOUND` on the contract, balance and payout
  routes. Before, contract and balance lookups answered 200 with defaults.
- Every error has the shape `{ error: { code, message } }`. Before, `error` was a plain string.
- `processSplit` and `requestPayout` take one input object with an `idempotencyKey`, and `processSplit` returns a result.
- The columns `split_transactions.status` and `split_payouts.payout_method` are now `escrow_state` and `method`. The API
  keeps the old names.

### Fixed

- Parallel payouts can no longer pay more than the balance. Each payout is one database batch, and the database refuses
  a balance below zero.
- A payout smaller than a split leaves the rest available.
- Setting an existing contract again returns that contract's own id, and two at once no longer fail.

### Upgrading

Migration 0002 opens each vendor's balance, per currency, at everything released to them less everything paid out. This
gives back what smaller payouts used up and takes off what parallel payouts paid twice. Check before upgrading:

- If you already made up a lost remainder outside the app, it will show as available again.
- A vendor who was paid more than was ever released opens at 0. The excess is not collected from later splits. To find
  these vendors, compare the sum of `split_payouts` with the sum of their `available` and `paid_out` transactions.
- Which transaction an old payout came from was never stored, so the ledger starts with one `opening` row per vendor and
  currency instead of the full history.

Upgrade at a quiet time. Between the migration and the new Worker going live, 1.0.0 answers 500 when it records a split,
reads a balance or starts a payout; send those requests again afterwards. 1.0.0 cannot run on the new tables, so going
back means restoring the database, not only the code.

## 1.0.0 — initial versioned release
