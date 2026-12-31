# Changelog

## 2.2.2 — hono 4.13.28

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

### Changed

- The README says what became of `admin-console`, which this brick replaces: it is retired. No code change.

## 2.2.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 2.2.0 — routes declared one by one (story 6.11)

### Added

- Declares its routes one by one in the manifest (`httpRoutes`): every platform route is operator-only (exempt
  `operator`, or `tool: false` for the reads) and under the internal `/api/platform` prefix, so none is ever an MCP tool.
  The credit grant's body schema is generated from `GrantSchema`, now exported from the package. No behaviour change.

### Also in this version (story 3.8)

- Manifest only: each `permissionExempt` entry names its `kind` (`"operator"`), so the app's MCP tools exclude routes by type
  rather than by reading the guard's text. No route or behaviour change.

## 2.1.0 — permissions (story 3.4: rbac-policy on every mutating route)

- Manifest `permissionExempt`: every `/platform/*` write is a platform-operator route behind this brick's operator
  middleware (guard `resolveOperator`), never a workspace role, so it checks no workspace permission. No behaviour change.

## 2.0.0 — conformance kit (story 3.2)

### Breaking

- Every error answer has the shared shape `{ error: { code, message } }`; a grant's refusals keep `auditId` beside
  `error`, and the approval gate's 403 keeps `status`. Before, `error` was a plain string with `code` beside it. The
  codes are unchanged; a request with no session is now `UNAUTHORIZED`, a gate failure `INTERNAL_ERROR`, and an API key
  caller still `API_KEY_FORBIDDEN` (now in the same shape). Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`.

### Added

- A user decision that changes something answers `changed: true`.
- Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`), with tests that a non-operator acting as
  owner of another workspace is refused on every route and changes nothing, and that racing grants, suspensions and
  approvals have one effect and one audit row. Tenant isolation is skipped with its reason recorded: every route is the
  cross-workspace operator console, covered by the non-operator test.

### Fixed

- Approving an already approved user (or rejecting a rejected one) rewrote the decision and appended a second audit
  row. It now answers 200 `{ user, changed: false, auditId: null }` and writes nothing, as a repeated suspension or flag
  override already did.

## 1.1.0 — a host's own operator list, and writes through views (story 2.8)

- `isOperator` option: a host's own operator check, in place of `PX_PLATFORM_OPERATORS`. Only `true` admits; a resolver
  that throws or rejects admits nobody (500 `OPERATOR_CHECK_FAILED`). Without it, nothing changes.
- `createApprovalGate({ isOperator })`: the approval gate with the same check. `requireApprovedUser` is
  `createApprovalGate()`, unchanged.
- Suspension and user decisions work when `mw_workspaces` or `pa_user_approvals` is a view over the host's own table:
  the audit row is written under the change's own rule (sdk `auditStatementWhen`) instead of after it under
  `changes() > 0`, and the outcome is read back instead of taken from a change count. A decision and the gate's pending
  row are inserted with `INSERT ... SELECT ... WHERE NOT EXISTS` (no upsert clause, which SQLite refuses on a view).
  Same answers and the same rows on plain tables.
- README: the change-count caveat under "Through views" is gone; the `pa_user_approvals` view contract is documented.

## 1.0.1 — usable outside the monorepo (story 2.8)

- README: a "Using outside the monorepo" section; the external-app test packs and installs the package. No behaviour
  change.

## 1.0.0 — initial versioned release (story 2.6)

- Platform operator routes under `/api/platform/*`, for the user ids in `PX_PLATFORM_OPERATORS` only (fail closed);
  API keys are refused.
- Credit grants (through credit-wallet's `walletCharger.grant`), workspace suspension (through the sdk's
  `setWorkspaceSuspended`), per-workspace flag overrides (through feature-flags' `flagOverrides`), and an opt-in user
  approval gate (`requireUserApproval`).
- Every change writes an audit row through audit-trail's `auditRecorder`; a change whose audit row cannot be written is
  not applied.
- No impersonation of any kind.
