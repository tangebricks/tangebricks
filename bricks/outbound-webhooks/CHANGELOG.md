# Changelog

## 2.0.2 — hono 4.13.28

### Changed

- A privacy export lists `owh_endpoints` without `secret`, the signing key,
  and says so under `$omitted_columns` with the reason. An erasure still deletes the whole row.

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 2.0.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 2.0.0 — permissions (story 4.10: release review)

### Breaking

- Every route checks `outbound-webhooks/webhooks.manage` (owner or admin by default) with the sdk's
  `requirePermission`: listing, adding and removing endpoints, sending events, and listing and replaying deliveries. A
  member now gets 403 `FORBIDDEN_PERMISSION` (with `permission: "outbound-webhooks/webhooks.manage"`); before, any
  member of the workspace could. Clients calling these routes as a member: use an owner or admin, or, with
  rbac-policy installed, a custom role granted the qualified permission.

### Added

- Manifest `permissions`.

### Fixed

- `outboundWebhookMiddleware` keeps a webhook service the app already set on the request (for example one with its own
  fetcher or host resolver) instead of always replacing it with a default one.

## 1.0.0 — initial versioned release
