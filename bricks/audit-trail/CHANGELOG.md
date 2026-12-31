# Changelog

## 1.4.0 — the audit service without the routes (story 15.8)

### Added

- `@tangebricks/audit-trail/service` exports `AuditTrailService` and its types, without the HTTP routes and without Hono. It is the
  same class as in the main import. Nothing else changes: no migration, and the main import is as it was.

## 1.3.2 — the event listing retries a temporary D1 error (story 4.29)

### Changed

- `AuditTrailService.list` (the audit route and the CSV export read through it) retries a temporary D1 error
  (`Network connection lost.`, a storage reset and the like) with the sdk's `withD1Retry`: at most 3 attempts, about
  300 ms of waiting. Any other error is thrown at once, as before. Recording an event is not retried. See
  docs/d1-limits.md.

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 1.3.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 1.3.0 — a caller reads its own events (story 3.9: the API-key audit CLI)

### Added

- `GET /audit/events?actor=self` lists only the caller's own events: for an API key, the rows whose actor is
  `apikey:<keyId>` (its MCP `mcp.tool_call` rows among them). It needs nothing beyond the verified workspace context, so
  a read-only key can audit itself (`pnpm app:audit`). `actorId` naming the caller's own actor is the same read. Any
  other `actor` value is 400 `VALIDATION_ERROR`, and so is `actor=self` with an `actorId` naming someone else.
- Permission `audit_events.read` ("Read every actor's audit events in the workspace"): checked by `GET /audit/events`
  without `actor=self` (all actors, or `actorId` naming another actor) and by `GET /audit/export`, with the sdk's
  `requirePermission`. Its default roles are every member, which is what both routes allowed before, so no caller's
  access changes. Minor: one query value and one permission are added; the request and answer shapes do not change.

### Changed

- `GET /audit/events` (and the CSV export) order rows by `created_at DESC, id DESC`: rows with the same timestamp come in
  a fixed order, so `limit`/`offset` paging neither repeats nor skips one. The order of rows with different timestamps
  does not change.

## 1.2.0 — the app's MCP server audits through this brick (story 3.8)

### Changed (public route behaviour)

- `POST /audit/events` also refuses `mcp.*` actions with 400 `RESERVED_ACTION` (as it already did `platform.*` and
  `audit.*`). Only the app writes them, through `auditRecorder` (`via_capability = 1`): its MCP server records every
  tool call as `mcp.tool_call`, so a workspace member cannot plant or fake one. A client that posted its own `mcp.*`
  actions must use another namespace. Minor, not major: the route's request and answer shapes do not change; one more
  namespace joins the reserved list.

### Added

- `GET /audit/events` rows carry `via_capability` (boolean): true for a row the app wrote through `auditRecorder`.
  Additive.

## 1.1.0 — permissions (story 3.4: rbac-policy on every mutating route)

- `POST /audit/events` checks `audit-trail/audit_events.record` (every member by default, as before) with the sdk's
  `requirePermission`. Manifest `permissions`. No behaviour change.

## Unreleased (story 2.6: declared audit capability)

- `auditRecorder`, declared in `worker.capabilityExports` for `audit-logging`, so other bricks write audit rows through
  the assembler's `$capability` option instead of this brick's table: `statement()` (an sdk audit statement to run in
  the caller's own D1 batch, optionally only after a change), `record()` (optionally deduplicated by key), `outcome()`
  (an appended `audit.outcome` row; the log stays append-only), `latestOutcome()`, `pendingWithoutOutcome()` and
  `pendingAcrossWorkspaces()`. Actor types `user` and `system` only.
- Migration 0002: `via_capability` (the capability marker; the recorder reads only marked rows) and `dedupe_key`
  (unique per workspace when set). Additive: existing rows get 0 and NULL.
- `POST /audit/events` refuses the reserved `platform.*` and `audit.*` actions with 400 `RESERVED_ACTION`.

## 1.0.0 — initial versioned release
