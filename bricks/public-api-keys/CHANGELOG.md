# Changelog

## 3.2.2 — hono 4.13.26

### Security

- hono 4.13.26 (from 4.13.20), which fixes GHSA-fchq-xxfc-3c5m. The flaw is in Hono's AWS Lambda adapters, which this
  brick does not use; no code change. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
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
