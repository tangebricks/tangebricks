# D1 limits and temporary errors

Every Tangebricks app keeps its data in one D1 database. This page lists D1's limits, says which D1 errors are
temporary and what the bricks do about them, and gives the patterns that keep an app working as its data grows.

Cloudflare's numbers below were checked on 2026-12-21 against the pages named under [Sources](#sources). They change:
check them there before you rely on them. For the Workers limits around them (CPU time, requests), see
[Workers Free vs Paid](workers-free-vs-paid.md).

## The limits

| Limit | Workers Free | Workers Paid |
|---|---|---|
| Database size | 500 MB | 10 GB, and it cannot be raised |
| Storage per account | 5 GB | 1 TB |
| Databases per account | 10 | 1,000,000 (100,000 included) |
| Row, string or blob size | 2 MB | 2 MB |
| SQL statement length | 100 KB | 100 KB |
| Bound parameters per query | 100 | 100 |
| Columns per table | 100 | 100 |
| Queries per Worker invocation | 50 | 1,000 |
| Query duration | 30 seconds | 30 seconds |
| Query result size | 50 MB | 50 MB |

A `db.batch()` counts as one query toward the per-invocation limit; each statement in it still has to fit the
per-statement limits. The daily row read and write limits on Free are on [Workers Free vs Paid](workers-free-vs-paid.md).

## Temporary errors

D1 sometimes fails a query for a reason that passes in a moment: the database was reset or restarted, or the network
connection to it was lost. Cloudflare marks these errors as safe to retry:

- `Network connection lost.`
- `Internal error in D1 DB storage caused object to be reset.`
- `Internal error while starting up D1 DB storage caused object to be reset.`
- `D1 DB reset because its code was updated.`
- `Cannot resolve D1 DB due to transient issue on remote node.`
- `Replica disconnected from primary.`

D1 already retries a read-only query (`SELECT`, `EXPLAIN`, `WITH`) up to two more times on its own. Writes it does not
retry.

These are not temporary, or not safe to retry blindly:

- `D1 DB is overloaded. ...`: the database's queue is full. Retrying adds load to it. Make queries cheaper, spread the
  load, or split the data.
- `D1 DB storage operation exceeded timeout which caused object to be reset.`: a write may have committed before the
  reset. Retry a write only if a replay is harmless (see below).
- `Can't read from request stream because client disconnected.`, CPU and memory limit resets, `Exceeded maximum DB
  size.`, the Free daily limits, and SQL errors: a retry fails the same way.

### What the bricks do

`@tangebricks/sdk` exports `withD1Retry(call)`. It runs one D1 call and, when it fails with one of the temporary errors
above (on the error or its `cause`), runs it again: at most 3 attempts in all, with a short random backoff, waiting
about 300 ms at most. Every other error is thrown at once, unchanged. A caller may lower the attempts or the wait, never
raise them. It logs nothing.

```ts
import { scoped, withD1Retry } from "@tangebricks/sdk";

const row = await withD1Retry(() => scoped(db, workspaceId).first<{ balance_milli: number }>("credit_wallets"));
```

The bricks use it on three reads: the credit-wallet balance, the audit-trail event listing (and its CSV export), and
core-auth's session lookup. A temporary error during the session lookup used to answer a signed-in user 401; now it is
retried first. If it still fails after the retries, the answer is 401 as before.

No brick write is wrapped on its own. The session lookup may refresh the session's expiry while it reads; that write
sets absolute values, so running it again changes nothing. Use `withD1Retry` on a read, or on a write that does nothing
when it is replayed: a plain `INSERT` of a unique idempotency key in the same `db.batch` as the change (not
`ON CONFLICT DO NOTHING`), so a replay of a batch that did commit fails as a whole. That replay fails with a
`UNIQUE constraint failed` error, which is not retried: your code must read it as "already done" (look the row up by
its key), or a write that succeeded is reported as failed. Do not wrap any other write. A `db.batch` is atomic, but it
is not idempotent: a relative update such as `balance = balance - ?`, replayed after its response was lost, applies
twice.

## Patterns that scale

- **Atomic writes: `db.batch`.** The statements in a batch run in order, with no other batch between them, and a failing
  statement rolls the whole batch back. Use one batch for a change that touches several rows, such as a balance and its
  ledger row.
- **Idempotency keys.** Give a write that a client may retry a key: a unique column and the same key on every retry, so
  the second try changes nothing. A lone insert can use `INSERT ... ON CONFLICT DO NOTHING`. When the insert sits in a
  batch with another change, use a plain `INSERT` so a repeated key fails the whole batch, then treat that failure as
  "already done". The credit-wallet brick writes its deductions and refunds this way: a ledger row with a unique key in
  the same batch as the balance update.
- **The sdk retry, and when not to use it.** See [What the bricks do](#what-the-bricks-do): reads, and replay-safe
  writes only.
- **Durable Objects for strict ordering.** When writes must happen one at a time in a fixed order (a counter, a queue, a
  single writer per document), put them behind a Durable Object instead of racing in D1.
- **R2 for files.** A row holds 2 MB at most and counts toward the database size. Keep files and other large blobs in R2
  (the `binary-assets` brick) and store only their keys in D1.
- **Large updates and deletes in chunks.** Change or delete about 1,000 rows at a time, in a loop, so no statement runs
  near the 30-second limit or holds the database for long.
- **Paginate reads.** Read lists with `LIMIT` and a cursor or offset (the audit listing does), never a whole table: a
  result over 50 MB fails.

## Near 10 GB

10 GB is the most one D1 database can hold, on any plan. Before you get there:

- **Watch the size.** `npx wrangler d1 info <database>` shows it; so does the D1 page of the Cloudflare dashboard.
- **Archive or delete old rows.** Audit events and ledgers grow without end. Export the old ones (the audit CSV export,
  or `npx wrangler d1 export`) and delete them in chunks.
- **Move blobs to R2.** See above.
- **Split the data.** Move a large, separate part of the data into a second database. Today every brick uses the app's
  one database (the `DB` binding), so this is for your own tables.

## Sources

Checked 2026-12-21:

- D1 limits: <https://developers.cloudflare.com/d1/platform/limits/>.
- D1 errors and which are retryable: <https://developers.cloudflare.com/d1/observability/debug-d1/>.
- Retrying D1 queries: <https://developers.cloudflare.com/d1/best-practices/retry-queries/>.
- In this repository: `packages/sdk/src/d1-retry.ts` (the helper), `bricks/credit-wallet/src/wallet.ts` (batches and
  idempotency keys).
