# Outbound Developer Webhooks (`@tangebricks/outbound-webhooks`)

Customer webhook subscriptions, HMAC signing, and replay.

- Tier: beta (`evidence/brick-tiers.json`).
- Routes: `/api/subscriptions` (the prefixes in `brick.manifest.json`).
- Migrations: 1 file in `migrations/`, listed in `brick.manifest.json`.

## Delivery headers

Each delivery is a `POST` of the event's JSON with these headers:

- `X-Tangebricks-Event`: the event type, for example `invoice.paid`.
- `X-Tangebricks-Signature`: `t=<unix seconds>,v1=<hex>`, where `<hex>` is the HMAC-SHA256 of `<t>.<raw body>` keyed
  with the endpoint's secret.
- `User-Agent`: `tangebricks-webhook-dispatcher/1.0`.

`X-ProjectX-Event` and `X-ProjectX-Signature` are still sent with the same values. They are deprecated and will be
removed in a future major version: verify `X-Tangebricks-Signature` instead.

## Install

```sh
npm install @tangebricks/outbound-webhooks
```

The published package exports built JavaScript and type declarations from `dist/`; `src/` ships beside it for
reading. See [Using bricks outside the monorepo](../../docs/using-bricks-outside-the-monorepo.md) for mounting a brick
in your own Worker and applying its migrations.

Apache-2.0: see `LICENSE` and `NOTICE`.
