# Changelog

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
- The column `split_transactions.status` is now `escrow_state`. The API still calls it `status`.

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

## 1.0.0 — initial versioned release
