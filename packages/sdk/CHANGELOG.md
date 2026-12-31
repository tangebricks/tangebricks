# Changelog

`@tangebricks/sdk` has the version of the tangebricks release it came with. Changes are listed here by story, the newest first; the
[changelog of the releases](https://github.com/tangebricks/tangebricks/blob/main/CHANGELOG.md) says what each release brought.

## Story 14.54 — an app's timed jobs

- `runAppSchedules`: what an assembled app's `scheduled` handler calls. It claims the due rows of `px_schedules`, runs every job even when one
  fails (then the run counts as failed), and gives each job `firesFrom`: after more than a day without a run, no slot from before it is run.
- `deleteOldRuns`: once an hour instead of every minute, by an index, in pieces of 250 step events, or twice what the app wrote in the last
  hour when that is more (at most 5,000). It deletes runs that ended, and runs that never ended once nothing was heard of them for 90 days.

## Story 16.9 — a secret for the request limit's keys

- `rateLimit(rule, { secret })`: an optional function that gives a secret of the app; the stored keys are then made with it. Without
  it nothing changes, and apps that are made with tangebricks do not set it. Studio does.

## Story 15.11 — a table's routes, described as they answer

- `entityOpenApi`: answers are `{ item }`, `{ items, total, limit, offset }` and `{ deleted }`; no `workspace_id`; optional fields
  can be null; the list's `limit` and `offset`; error answers on every operation (`errorAnswer`); `X-Workspace-Id` is
  not required, because an API key has its own workspace (`workspaceHeaderParameter`).
- `entityMcpTools`: a list tool takes `limit` and `offset`.

## Story 14.10 — OAuth sign-in at an app's `/mcp`

- `createAppMcpHandler` takes an optional `oauth` (type `AppMcpOAuth`): a second authenticator for its own tokens, beside the
  API keys, and the `WWW-Authenticate` answer. Without it the endpoint behaves exactly as before. The mcp-oauth brick offers it.
- `applyCorsHeaders` and `createHttpGuard` leave a response alone that says `Cross-Origin-Resource-Policy: same-origin`: no other
  origin may read it, whether or not `PX_ALLOWED_ORIGINS` lists that origin.
- `AppMcpCaller` may carry `userId` (named in the audit rows) and `limitKey` (what the request limit counts).
- Type `ConnectedAppsEnder`: how an identity brick ends the apps connected in the sessions it revokes,
  with an optional condition for a batch whose first write may be refused.

## Story 14.22 — which membership a row was made in

- `madeDuringMembershipSql(madeAt, joinedAt)`: SQL that is 1 when a row was made during the membership with that `joined_at`,
  reading SQLite or ISO-8601 text and Unix seconds or milliseconds. multi-workspace 2.2.0 and public-api-keys 4.0.0 use it.

## Story 14.11 — recurring subscription events, beta

- Types `SubscriptionEvent` and `SubscriptionWebhookVerification`, and the optional `PaymentGateway` method
  `verifySubscriptionWebhook(rawBody, headers)`: a provider's signed subscription event in neutral terms (`paid`,
  `payment_failed`, `canceled`). A gateway without the method works as before.
- `listWorkspaceContacts(db, workspaceId, limit?)` and type `WorkspaceContact`: a workspace's members with their account's
  verified email address, owners first. Empty for a suspended or unknown workspace. It does not decide who may be written to; the
  caller does. subscription-plans 4.4.0 uses both.
## Story 14.14 — an optional error-reporter hook

- `requestIds({ reportError })`: `reportError(report, { env, signal })` is called for each error a route or middleware threw
  that ended in a 5xx. `report` holds `requestId`, `method`, `route` (the pattern), `status`, `errorName` and, when known,
  `workspaceId`; never the error's message or stack, the URL, a body or another header. It starts after the response, under
  `waitUntil`, with a 5-second limit; a throw, a rejection or a timeout writes one `error_report_failed` line and changes
  nothing else. `requestIds()` behaves as before. Not called for queue, cron or workflow failures.
- Types `ReportError`, `ReportErrorContext`, `RequestErrorReport` and `RequestIdsOptions`.

## Story 14.19 — one reader for the session cookie

- `readSessionCookie(headers)`: whether a request carries Better Auth's session cookie, reading names as Better Auth does
  (trimmed), and the headers to give Better Auth. core-auth 3.0.0 and Studio use it. It shares its cookie parsing with
  `createHttpGuard`, which accepts and refuses what it did before.

## Story 14.8 — the second factor of a request

- `SECOND_FACTOR_VAR`, `secondFactorOf(c, userId)` and type `SecondFactorState`: whether the signed-in user has two-factor sign-in
  on, and whether this session passed it recently. core-auth 3.0.0 sets it; multi-workspace 2.2.0 reads it.

## Story 14.7 — account deletion guard

- Type `AccountDeletionGuard`: what a brick that ties rows to users answers when one deletes their account (a refusal, and
  the statements for the deletion's batch). multi-workspace 2.1.0 provides it; core-auth 2.8.0 takes it.

## Story 4.29 — retry temporary D1 errors

- `withD1Retry(call, options?)`: runs one D1 call and retries it only when the error (or an error in its `cause` chain)
  is one Cloudflare marks as temporary: `Network connection lost`, `storage caused object to be reset`, `reset because
  its code was updated`, `Cannot resolve D1 DB due to transient issue on remote node`, `Replica disconnected from
  primary`. At most 3 attempts, exponential backoff with jitter, about 300 ms of waiting in all; `options.attempts` and
  `options.maxTotalWaitMs` may lower these, never raise them. Every other error, `D1 DB is overloaded` and the
  storage-timeout reset included, is thrown at once, the same object; after the last attempt the last error is thrown
  unchanged. It logs nothing. For reads, and for writes a replay leaves unchanged; not for other writes.
- `isRetryableD1Error(error)`, the test it uses, and type `D1RetryOptions`.
- Used by credit-wallet 2.1.2 (balance read), audit-trail 1.3.2 (event listing) and core-auth 2.7.2 (session lookup).

## Story 4.28 — request IDs and structured error logs

- `requestIds()`: middleware that puts an `x-request-id` on every response (a well-formed inbound one, 8-128 of
  `[A-Za-z0-9._:-]`, is reused; anything else becomes `crypto.randomUUID()`), stores it as `c.get("requestId")`, and
  writes one JSON line (`event: "request_failed"`) for each response of 400 or more or thrown error: level, requestId,
  method, route pattern, status, a code-shaped errorCode, workspaceId and cfRay, never a message, header, query or body.
  Response bodies are unchanged.
- `handleRequestError`: an `app.onError` handler that answers what Hono's default does (the same 500
  `Internal Server Error`) without printing the thrown error, whose message could hold a secret.
- `applyCorsHeaders` (and so `createHttpGuard`) exposes `x-request-id` to allowed cross-origin callers.
- `createAppMcpHandler`: a tool call's inner request carries the outer request's ID (from `c.get("requestId")`), and
  allowed cross-origin callers of `/mcp` can read `x-request-id`.
- Exports `REQUEST_ID_HEADER`, `REQUEST_ID_VAR` and the `RequestFailedLine` type.

## Story 4.23 — role refusals name the required role

- `workspaceRoleRefusal`'s 403 body changed. Before: `{ error: "Forbidden" }`. Now:
  `{ error: { code: "FORBIDDEN_ROLE", message: "Role <role> required" }, requiredRole }`, the shape `requirePermission`'s
  `FORBIDDEN_PERMISSION` already uses. `requiredRole` is the least-privileged built-in role the route allows (`admin` on
  owner-and-admin routes, `owner` on owner-only routes). A member of the workspace also gets `role`, their own role; a
  signed-in caller with no membership in that workspace never does. Clients: `error` is now an object, so match on
  `error.code` (`FORBIDDEN_ROLE`); the status is still 403.
- Unchanged: the 401 for a caller who is not signed in (status and body), which callers are refused, and
  `platformOperatorRefusal`'s body. New exported type `RoleRefusal`; `workspaceRoleRefusal` now returns
  `AuthRefusal | RoleRefusal | undefined` (was `AuthRefusal | undefined`), so code that typed its result as
  `AuthRefusal` or read `body.error` as a string must widen it.
- Bricks whose role-checked routes answer the new body (they take it through the sdk, no brick version change):
  binary-assets, credit-wallet, cron-alarms, data-privacy-gdpr, feature-flags, identity-federation,
  integration-connections, llm-gateway, oauth-server, omnichannel-outbound, webhook-gateway.

## Story 4.18 — add a table with one command

- `entityOpenApi(entity, context)` and `entityPrivacyTable(entity)`: a declared table's OpenAPI paths and schemas and its
  privacy rule, moved here from the assembler (which reuses them; its output is unchanged) so an app's
  `npm run add-entity` writes the same. `EntityApiContext` says where the entity routes are and how they are guarded.
  An app's `npm run add-entity` needs an `@tangebricks/sdk` with these exports.

## Story 4.17 — agents see every table

- `withEntityTools(mcpTools, entities)`: an assembled app's MCP tools are `mcp-tools.json`'s brick tools plus the entity
  tools derived from `src/entities.json` when the app starts, so a table added after create or eject is a tool too.
  `AppMcpToolSet` gains `entityTools` (where the entity routes are mounted and which an API key reaches).
- `entityMcpTools`, `entityFieldJsonSchema`, `finishMcpTools`, `mcpToolName`, `isDeniedMcpPath` and
  `MCP_TOOL_DENYLIST` move here from the assembler, which reuses them.

## Fix — the legacy session-token sweep no longer shares a promise across requests

- `hashLegacySessionTokensOnce` (and the hashed-session adapter that calls it) keeps only the fact that a database was
  swept in this isolate, never the pending sweep. On Workers a promise belongs to the request that created it: when the
  first request of a fresh isolate was cancelled mid-sweep (a browser reload), every later request awaited a promise that
  could never settle and studio-api answered HTTP 500 ("This promise was created by a request that has since ended").
  Calls made before the first sweep finishes now run their own; the sweep is idempotent.

## Story 4.1 — built tarball

- `pnpm pack` builds the package first (`prepack`: `tsc -p tsconfig.build.json`, JavaScript and `.d.ts` in `dist/`), and the
  tarball's `exports` and `types` point at `dist/` (`publishConfig`). In this repository `exports` still point at
  `src/index.ts`, and the package stays `"private": true`. The tarball also carries `dist/` and this changelog.
- `pnpm registry:check` publishes it, with `@tangebricks/telemetry` and `@tangebricks/credit-wallet`, to a local registry and
  installs, type-checks and builds a Worker with them outside the repository.

## Story 6.11 — the idempotencyKey tool argument

- `AppMcpTool.idempotencyKey` (`"optional"` or `"required"`): the route reads an `Idempotency-Key` header. Its tool then
  takes an `idempotencyKey` argument (1 to 200 visible ASCII characters), which `buildToolRequest` returns and the handler
  sends as the sub-request's `Idempotency-Key` header, and as nothing else. A tool without it refuses the argument as
  unknown. No other header of the caller's is forwarded, the caller's own `Idempotency-Key` included.

## Story 6.18 — IPv6 /64 and global rate-limit keys

- A rule keyed by `"ip"` counts an IPv6 caller by its /64 (`rateLimitIpKey`, exported): one subscriber usually holds a
  whole /64 and could otherwise take a fresh address per request. IPv4 (and IPv4-mapped IPv6) addresses count as before.
  Every brick's per-IP limits are affected, so they are stricter for IPv6 callers, never looser.
- New key `"global"`: one count for every caller, a route-wide cap behind the per-caller limits (the manifest schema
  accepts it).

## Story 3.8 — the MCP server of an assembled app

New module `app-mcp`, exported from the package root (still 0.0.0):

- `createAppMcpHandler({ tools, authenticate, audit, dispatch })`: the `/mcp` handler an assembled app mounts. Tools are
  the app's OpenAPI operations (`AppMcpToolSet`, written by the assembler to `mcp-tools.json`). A tool call is re-entered
  into the app through `dispatch` with the caller's own `Authorization` header and nothing else of the request (no
  cookie, no workspace header), and its result carries the route's own status and JSON body (`structuredContent:
  { status, body }`, `isError` from 400 up). Only a bearer key is accepted (cookies never); the key is checked by
  `authenticate` (`AppMcpAuthenticator`); `tools/list` shows only tools whose method the key's scopes allow. Each call is
  audited through `audit.record` (action `mcp.tool_call`, the tool name, the HTTP status, the key id; never the arguments
  or the key). A per-key limit in the shared limiter's `mcp-key` bucket (120 a minute; `PX_RATE_LIMITS` overrides it;
  fails closed), a 64 KiB body cap, no batches, JSON answers only, `Origin` validation (the app's own origin and
  `PX_ALLOWED_ORIGINS`), and JSON-RPC errors without stack traces.
- Protocol: the initialize-based revisions 2025-11-25, 2025-06-18 and 2025-03-26 (`initialize` answers with the
  client's version when supported, else 2025-11-25; an unsupported `MCP-Protocol-Version` header is 400 with
  `UnsupportedProtocolVersionError` -32022), and the stateless 2026-07-28 revision (per-request `_meta` version,
  `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` checked against the body with 400 `HeaderMismatch` -32020,
  `server/discover`, 404 -32601 for an unknown method). No session id is ever issued; GET and DELETE answer 405.
- Constants `APP_MCP_PATH`, `APP_MCP_MAX_BODY_BYTES`, `APP_MCP_MAX_RESULT_BYTES`, `APP_MCP_RATE_LIMIT`,
  `APP_MCP_AUDIT_ACTION`, `APP_MCP_MODERN_VERSIONS`, `APP_MCP_LEGACY_VERSIONS`, `APP_MCP_SUPPORTED_VERSIONS`; helpers
  `buildToolRequest`, `decodeMcpHeaderValue`; types `AppMcpTool`, `AppMcpToolSet`, `AppMcpCaller`, `AppMcpAuthResult`,
  `AppMcpAuthenticator`, `AppMcpAuditRecorder`, `AppMcpContext`, `AppMcpOptions`.

- Review fixes: every tool call is audited before it is sent (an `attempt` row; if it cannot be written the call is
  refused with a JSON-RPC error and nothing is sent), then an `outcome` row with the status; calls never sent (unknown
  tool, invalid arguments) get a `refused` row with the reason, and an over-scope write is marked `over-scope`. Path
  parameters `.`, `..` and empty are refused and the built URL must be the tool's own route. Request and answer bodies are
  capped as they stream (chunked bodies included). JSON-RPC errors always carry `id` (`null` when unknown). An allowed
  browser origin gets its `OPTIONS` preflight and `Access-Control-Allow-Origin` (exact origin, no credentials).
  `isAppMcpSubrequest(request)`: true only for a request the handler itself built for a tool call (an in-process mark,
  never a header), so the API-key identity counts an MCP call once against its per-IP limiter.

No existing export changes.

## Story 3.4 — one permission check for every mutating route

New module `permission`, exported from the package root (still 0.0.0):

- `requirePermission(c, table, permission, { ctx? })`: checks a declared permission from the verified context only
  (`ctx`, or one a route built from a membership row it read). `table` is the brick's `PermissionTable`,
  `{ brick, permissions: { "<resource>.<action>": { description, defaultRoles, delegable? } } }`; across an app the
  permission is named `<brick>/<resource>.<action>` (`qualifiedPermissionId`). Returns the refusal or undefined:
  401 `UNAUTHORIZED` with no session, 403 `FORBIDDEN_PERMISSION` without the permission (or without a verified
  context), 503 `PERMISSION_CHECK_FAILED` when the resolver throws (never allows), each as
  `{ error: { code, message }, permission: "<brick>/<resource>.<action>" }`. `requirePermissionMiddleware(table,
  permission)` is the same as Hono middleware.
- The declared `defaultRoles` always allow. Beyond them, only a resolver on the request (`PERMISSION_RESOLVER_VAR`,
  set by the brick providing the `permission-resolver` capability, rbac-policy) may allow, and only for a delegable
  permission (`isDelegable`: not owner-only and not `delegable: false`); otherwise the resolver is not asked. Types
  `PermissionDefinition`, `PermissionTable`, `PermissionQuery` (with `brick`, `qualified` and `delegable`),
  `PermissionResolver`, `RequirePermissionOptions`; helpers `parsePermissionId`, `qualifiedPermissionId`,
  `isDefaultRoleSet`, `isDelegable`, `allowedByDefault`, `permissionResolverOf`; constants `PERMISSION_ID`,
  `BUILT_IN_ROLES`, `DEFAULT_ROLE_SETS`.
- `workspaceRoleRefusal` and the role constants stay for the bricks not yet moved to permissions.

## Story 3.3 — the transactional-email contract

New types in `outbound-delivery`, exported from the package root, for the `transactional-email` capability (a brick
that mails one person takes a sender of this shape as an option, without importing the brick that provides it):

- `TransactionalEmail`: `{ to, subject, text, kind, userId? }` (one recipient, plain text; `userId` names the user an
  outbox copy is about).
- `TransactionalEmailResult`: `stored` (kept in an outbox, `delivered: false`), `sent` (a real provider accepted it,
  `delivered: true`), `failed` or `not-configured` (with a short `error` code, no secret).
- `TransactionalEmailSender`: `{ send(env, email): Promise<TransactionalEmailResult> }`; it never throws.

## Story 2.12 — project status endpoint

New module `project-status`, exported from the package root: an opt-in, read-only status endpoint any brick-using app
can mount so Studio can show it as a connected project (docs/migrating-an-existing-app.md). New exports:

- `projectStatus<E>(options)`: Hono middleware, mounted with `app.use(DEFAULT_STATUS_PATH, ...)`, answering `GET` on
  its own path with `Authorization: Bearer <key>` with `{ version: 1, project?, generatedAt, bricks, switch, shadow }`.
  With no key configured, a missing, wrong or over-long key, any other method or any other path, it calls `next()`, so
  the app answers as if nothing were mounted. Options: `path`, `keyVariable`, `switchVariable`, `project`, `bricks` (a
  list or a function of the env), `shadow` (reporters `report(env, { signal })`, run in parallel, single-flight, cached
  for `shadowCacheMs` and aborted after `shadowTimeoutMs`), `shadowTimeoutMs` (default 2000, at most 30000) and
  `shadowCacheMs` (default 60000, 0 disables). `checkedAt` and `exactSince` must be ISO-8601 UTC timestamps.
- `constantTimeEqual(a, b)`: SHA-256 hashes both strings and compares the digests without an early exit.
- `DEFAULT_STATUS_PATH`: `"/_tangebricks/status"`.
- `DEFAULT_STATUS_KEY_VARIABLE`: `"TANGEBRICKS_STATUS_KEY"`.
- `DEFAULT_SHADOW_TIMEOUT_MS` (2000), `MAX_SHADOW_TIMEOUT_MS` (30000), `DEFAULT_SHADOW_CACHE_MS` (60000) and
  `MAX_STATUS_KEY_BYTES` (512).
- Types `ProjectStatusOptions`, `BrickInfo`, `ProjectShadowReporter`, `ProjectShadowReport`, `ProjectStatusBody` and
  `ProjectStatusShadowEntry`.

No existing export changes.

## Story 2.11 — migration switch

New module `migration-switch`, exported from the package root, for any app moving onto bricks one route group at a time
(docs/migrating-an-existing-app.md). New exports:

- `parseRouteSwitch(raw)`: reads the switch value, `group:target` pairs separated by commas, targets `app`, `brick` and
  `shadow`; malformed pairs, bad group names and unknown targets are ignored.
- `resolveRouteTarget(raw, group, { hasBrick, allowShadow? })`, or `(raw, group, hasBrick)`, which never returns
  `shadow`: which code answers a group.
- `routeSwitch(group, brick?, { variable? })`: middleware for a whole-router group; sets `X-Route-Handler` to
  `brick:<group>` or `app:<group>` and notes the handler.
- `noteRouteHandler(c, group, handler)`: notes the handler of a group decided inline, for telemetry.
- `notedRouteHandlers(c)`: the handlers noted so far in the request; reads without writing.
- `migrationTelemetry({ dataset })`: root middleware writing one Workers Analytics Engine data point per noted group per
  request (index `group`, blobs `[group, handler, statusClass]`, doubles `[1]`); each point is written on its own, and a
  missing or throwing binding never affects the response.
- `isRouteGroupName(group)`: true for `^[a-z][a-z0-9-]*$` of at most 64 characters.
- `MAX_ROUTE_GROUP_LENGTH`: 64, the longest group name.
- `ROUTE_HANDLER_HEADER`: `"X-Route-Handler"`.
- `DEFAULT_ROUTE_SWITCH_VARIABLE`: `"ROUTE_SWITCH"`, the env var read unless `variable` names another.
- `ROUTE_HANDLERS_VAR`: `"px.routeHandlers"`, the Hono context variable holding the noted handlers.
- Types `RouteTarget`, `BrickRouter`, `ResolveRouteOptions`, `RouteSwitchOptions`, `AnalyticsEngineLike`,
  `MigrationTelemetryOptions`, `RouteStatusClass` (`1xx` to `5xx`, or `error`) and `ShadowReport`.

No existing export changes.

## Story 2.8 — writes through views

- `setWorkspaceSuspended` reads its outcome back instead of trusting the update's change count. Its audit statements run
  just before the update, in the same batch, under the update's own rule, so they are written exactly when the update
  applies. A registry that is a view over an app's own table (docs/adopting-existing-tables.md) now reports
  `changed: true` for a change it made, and writes its audit row, under plain SQLite and in D1 alike. Same results and
  rows on a plain table.
- `auditStatementWhen(db, made, condition)`: the row of an `afterChange` audit statement, written only if `condition`
  holds when it runs, for a writer whose change count cannot be trusted (a view). The writer passes its own guard and
  runs the insert before its write, in the same batch.
- `hasWorkspaceRegistry` accepts a view named `mw_workspaces`.
