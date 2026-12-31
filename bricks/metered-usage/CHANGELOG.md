# Changelog

## 2.2.2 — hono 4.13.28

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 2.2.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 2.2.0 — routes declared one by one (story 6.11)

### Added

- Declares its routes one by one in the manifest (`httpRoutes`). On an app with an MCP server, `list_meters`,
  `record_usage_event` (with an `idempotencyKey` argument, sent as the Idempotency-Key header) and `get_usage_summary`
  are tools; the operator's `POST /meters` is not. The body schemas are generated from `DefineMeterSchema` and
  `IngestEventSchema`, now exported from the package. No behaviour change over HTTP.

### Also in this version (story 3.8)

- Manifest only: each `permissionExempt` entry names its `kind` (`"operator"`), so the app's MCP tools exclude routes by type
  rather than by reading the guard's text. No route or behaviour change.

## 2.1.0 — permissions (story 3.4: rbac-policy on every mutating route)

- `POST /events` checks `metered-usage/usage.record` (every member by default, as before) with the sdk's `requirePermission`.
- Manifest `permissions`, and `permissionExempt` for `POST /meters` (a platform-operator route, guard `platformOperatorRefusal`).
  No behaviour change.

## 2.0.0 — conformance kit (story 3.2)

### Breaking

- Every error answer has the shared shape `{ error: { code, message } }` (codes `UNAUTHORIZED`, `FORBIDDEN`,
  `MISSING_WORKSPACE_CONTEXT`, `INVALID_JSON`, `VALIDATION_ERROR`, `METER_NOT_DEFINED`, `INVALID_VALUE`,
  `IDEMPOTENCY_KEY_REUSED`, `INGEST_FAILED`). Before, `error` was a plain string. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`.
- The same idempotency key with a different meter or value is refused with 409 `IDEMPOTENCY_KEY_REUSED` and counts
  nothing; before it was answered as a duplicate of the first event.
- A database failure while recording an event answers 500 `INGEST_FAILED` without the database message; before it was a
  400 carrying the raw message.

### Added

- `POST /events` honours the `Idempotency-Key` header (1 to 128 characters) as the same key as the body's
  `idempotencyKey`; sending both with different values is a 400. Before, the header was ignored and a retried request
  counted twice.
- `ingestEvent` results carry a `code` when `ok` is false.
- Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`), with racing-write tests.

### Changed

- `meterRoute` reads the verified workspace (`ctx`) first, then the older `workspace` variable.

## 1.0.0 — initial versioned release
