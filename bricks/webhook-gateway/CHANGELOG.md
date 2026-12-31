# Changelog

## 1.0.2 — hono 4.13.28

### Changed

- The summary of the Inbound Webhook step says what the step is. It no longer says that a webhook starts a workflow, which
  it does not do in a deployed app yet.
- A privacy export lists `wh_endpoints` without `signing_secret` and `previous_secret`, and `wh_subscriptions` without
  `signing_secret`: the keys that sign and check webhooks.
- A privacy export lists `px_connections` without `ciphertext_b64` and `iv_b64`, the encrypted key, and says so under
  `$omitted_columns` with the reason. An erasure still deletes the whole row.

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 1.0.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 1.0.0 — initial versioned release
