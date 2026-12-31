# Changelog

## 4.0.0 — a key gives no more than its creator has now (story 14.32)

### Breaking

- A key ends with its creator's membership of the workspace: when they leave, are removed or delete their account, their
  keys end for good; if they join again later they make new ones. Their role still counts as before: below the key's role the
  key stops, and it works again when they have that role again.
  - Existing keys: one made during its creator's current membership goes on; one made before it answers 401
    `INVALID_API_KEY` after the upgrade. `GET /api-keys` shows those with `stopped_reason: "membership_ended"`; create new
    keys for the integrations that use them.
  - An app that keeps its members behind SQL views: check that `joined_at` is as
    [the guide](../../docs/adopting-existing-tables.md) asks before you upgrade. Local time without an offset, or a value that
    changes while someone stays, ends keys that should go on.
- Where multi-workspace's two-factor rule covers the creator of a key and they have not turned it on, the key answers 403
  `API_KEY_CREATOR_TWO_FACTOR_REQUIRED`, on `/mcp` too. It works again when they turn it on. Workspaces without the rule
  notice nothing. Creating a key follows the rule as well (`TWO_FACTOR_SETUP_REQUIRED`).
- `ApiKeyService.createKey` refuses a creator who is not a member of the workspace (403 `FORBIDDEN`). Such a key never worked.

### Added

- The manifest says what each route takes and what it answers (`httpRoutes`, with the new `answers`), so the app's [typed
  client](../../docs/typed-client.md) covers them. No route behaves differently (story 15.12).
- `stopped_reason` on a listed key: `membership_ended`, `creator_role`, `creator_two_factor` or `null`.
- `ApiKeyService.checkKey`, which says why a key is refused. `authenticate` and `validateKey` answer `null` for every
  refused key, as before.
- `apiKeyRuleImpact` (capability `two-factor-rule-impact`): the keys another two-factor rule would stop. multi-workspace
  2.2.0 names them before it changes the rule.
- Migration `0004_key_membership.sql`: the column `key_api_keys.member_since`. It must run before the new code, as a deploy does.

### Changed

- A request with a key asks the database one query instead of two to check it, and two in a workspace whose rule covers the
  creator. An app whose own views lack the rule or `joined_at` sends up to three more.
- A privacy export lists a workspace's API keys without `key_hash`, and says so under `$omitted_columns` with the reason. An
  erasure still deletes the whole row.

## 3.2.2 — hono 4.13.28

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 3.2.1 — rate-limited key requests answer in the promised error shape (PR #244)

### Fixed

- A key request refused by the rate limiter now answers 429 with `{ "error": { "code": "RATE_LIMITED", "message":
  "Too many requests" } }`, the shape this brick promises since 2.0.0, instead of the shared limiter's flat shape. The
  `Retry-After` and `RateLimit-*` headers are kept.

### Changed

- NOTICE names the current copyright holders.

## 3.2.0 — routes declared one by one (story 6.11)

### Added

- Declares its routes one by one in the manifest (`httpRoutes`), with their permissions and the `CreateKeySchema` body
  (now exported from the package). Key management is never an MCP tool: this brick authenticates MCP callers, and an
  API key can never manage keys. `worker.mcpAuthenticator.keyRoles: ["member", "admin"]` names the roles a key can
  carry, so a route whose permission neither role holds by default is never offered as a tool. No behaviour change.

## 3.1.0 — the app's MCP endpoint (story 3.8)

### Added

- `apiKeyMcpAuthenticator` (sdk `AppMcpAuthenticator`): authenticates the bearer key of a request to the assembled app's
  MCP endpoint (`/mcp`) with the same checks as `apiKeyIdentity` (the per-IP key limiter, hash, revocation, expiry, the
  creator re-check). It answers the key id, its workspace and its scope rule; it sets nothing on the request. Each tool
  call is sent back into the app with the same `Authorization` header, so `apiKeyIdentity` and the route's own checks
  decide it.
- `apiKeyIdentity` does not count a tool call the MCP handler sends back into the app (sdk `isAppMcpSubrequest`, an
  in-process mark no header can set) against the per-IP key limiter: the MCP request was counted once already, so one
  tool call costs one.
- Manifest `worker.mcpAuthenticator` (`export: "apiKeyMcpAuthenticator"`, `auditWith: "audit-logging.auditRecorder"`).
  With it and an enabled provider of that export (audit-trail), the assembler mounts `/mcp`; without one it mounts
  nothing and says why. The brick's own key-management routes are never MCP tools (a key can never manage keys).

No route, response or stored row changes.

## 3.0.0 — permissions (story 3.4: rbac-policy on every mutating route)

### Breaking

- A caller who may not manage keys now gets 403 `FORBIDDEN_PERMISSION` (with `permission`, for example
  `"public-api-keys/api_keys.create"`) instead of `FORBIDDEN`. Clients: match `FORBIDDEN_PERMISSION`; the status is still 403.

### Added

- Key management checks `public-api-keys/api_keys.read`, `api_keys.create` and `api_keys.revoke` (owner or admin by
  default, as before) with the sdk's `requirePermission`. Creating a key still needs the creator to be an owner or admin,
  whatever a resolver allows: a key never acts above its creator.
  With rbac-policy installed, a custom role passes only through an exact grant of the qualified permission (resource `<brick>/<resource>`, action `<action>`); wildcard and unqualified grants never count, and an owner-only permission is never delegated.
- Manifest `permissions` and `permissionHelpers` (`keyManager`).

## 2.0.0 — conformance kit (story 3.2)

### Breaking

- Every error answer of the routes, `apiKeyIdentity`, `apiKeyMiddleware` and `requireScope` (their 401, 403, 429 and
  503 included) has the shared shape `{ error: { code, message } }` (`requireScope` keeps `requiredScope` alongside).
  Before, `error` was a string and the code, when there was one, sat at the top level. The codes are unchanged
  (`INVALID_API_KEY`, `API_KEY_SCOPE`, `API_KEY_FORBIDDEN`, `API_KEY_AUTH_UNAVAILABLE`, `FORBIDDEN`), plus
  `MISSING_WORKSPACE_CONTEXT`, `INVALID_JSON`, `VALIDATION_ERROR`, `ROLE_ABOVE_CREATOR`, `NOT_FOUND`, `UNAUTHORIZED`
  and `RATE_LIMITED` where there was none. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`.
- `ApiKeyService.createKey` returns the `CreateKeyResult` union: on success `replayed` tells a new key (`rawKey: string`)
  from a replay (`rawKey: null`); failures carry `errorCode`. Callers must narrow on `ok` and `replayed` before using
  `rawKey`.

### Added

- `POST /api-keys` honours an `Idempotency-Key` header (1 to 200 characters): one key per header value in the
  workspace. A retry with the same name, scopes, role, expiry and creator answers 200 with the stored key,
  `rawKey: null` and `replayed: true`; anything else with that header value answers 409 `IDEMPOTENCY_KEY_REUSED`, and a
  retry after the key it made was revoked answers 409 `IDEMPOTENCY_KEY_USED_BY_REVOKED_KEY` (send a new
  Idempotency-Key). Racing retries create one key. Without the header nothing changes. `createKey` takes
  `idempotencyKey`.
- Migration 0003: `idempotency_key`, `idempotency_request` and a unique index on `(workspace_id, idempotency_key)`.
  Additive.
- Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`).

## 1.0.0 — initial versioned release
