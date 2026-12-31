# Changelog

## 1.0.2 — hono 4.13.26

### Changed

- A privacy export lists `wh_endpoints` without `signing_secret` and `previous_secret`, and `wh_subscriptions` without
  `signing_secret`: the keys that sign and check webhooks.
- A privacy export lists `px_connections` without `ciphertext_b64` and `iv_b64`, the encrypted key, and says so under
  `$omitted_columns` with the reason. An erasure still deletes the whole row.

### Security

- hono 4.13.26 (from 4.13.20), which fixes GHSA-fchq-xxfc-3c5m. The flaw is in Hono's AWS Lambda adapters, which this
  brick does not use; no code change. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 1.0.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 1.0.0 — initial versioned release
