# MCP on your app

An app assembled with **public-api-keys** and **audit-trail** serves its own MCP server at `/mcp`, so another AI agent
can use the app the way a person's HTTP client would: with a scoped API key, through the app's own routes and checks.
This is the app's server, not Studio's (Studio's MCP server builds apps; this one operates a built app).

## When it is mounted

The assembler mounts `/mcp` when an enabled brick declares `worker.mcpAuthenticator` (public-api-keys does) and an
enabled first-party brick offers the audit export it names (`auditWith: "audit-logging.auditRecorder"`, which audit-trail
offers). With public-api-keys but no audit-trail, nothing is mounted and assembly says why:

```
mcp: /mcp is not mounted: public-api-keys can authenticate MCP callers, but every tool call must be audited and no enabled first-party brick provides "audit-logging" (auditRecorder) (enable one of: audit-trail)
```

Without public-api-keys there is no `/mcp` at all. The reference template (`presets/reference-ai-saas`) has both.

## Connecting by signing in (OAuth, beta)

An API key is the default. With the **mcp-oauth** brick, people can also connect an MCP client by signing in to the app: the
client is given only the address `https://<app>/mcp`, finds the rest itself, and sends the person to a consent page of the
app. There they choose one workspace, and read, or read and write.

To turn it on, add `mcp-oauth` to the blueprint (it needs core-auth, multi-workspace, public-api-keys and audit-trail) and
set the secret `MCP_OAUTH_SECRET`. An app without the brick is unchanged.

- The 401 of `/mcp` then names `/.well-known/oauth-protected-resource/mcp`, which leads to the app's own authorization server.
- A connection works at `/mcp` only, for that person in that workspace, at their current role or lower, never as an owner.
  Every call checks this again.
- A connection limited to reading does not see the write tools. If it calls one anyway, it gets HTTP 403 with
  `insufficient_scope`, and nothing is sent.
- People list and end their own connections at `/api/mcp-oauth/connected`.

Clients register themselves with the app (dynamic client registration). The current MCP version, 2026-07-28, calls that the
older way and prefers Client ID Metadata Documents; the app does not read those yet, and they are planned next.

When a connection ends, the request limits, and what is not supported, is in the [brick's README](../bricks/mcp-oauth/README.md).

## The tools

The brick tools are derived at assembly from the app's `openapi.json` and written beside it as `mcp-tools.json`, in a
fixed order (the same blueprint always gives the same bytes). The entity tools are derived when the app starts, from
`src/entities.json` (`withEntityTools` in `@tangebricks/sdk`; `mcp-tools.json`'s `entityTools` says where the entity
routes are mounted). So a table you add to `src/entities.json` after create or eject is a tool as soon as the app
restarts, and its routes get the same workspace guard and API-key identity as the others (its table still needs its
migration). One tool per real route a key can call, sorted by name:

- **Included:** only routes the assembler knows are mounted, behind the workspace guard and the API-key identity:
  - the declared entities' CRUD routes (`list_`, `create_`, `get_`, `update_`, `delete_<entity>`), served by the entity
    brick and kept only when its workspace guard covers them;
  - the routes a brick declares one by one in its manifest (`httpRoutes`, story 6.11) that are eligible. A declared
    route is a tool only when every rule holds (fail closed): its path is under the brick's own workspace-guard paths
    (a `guardWith` other than the session identity); it is not under the denylist below; it is not exempt (no
    `permissionExempt` entry of any kind: `operator`, `owner`, `auth`, `webhook`, `public` or `self`); a write names a
    `permission` the brick declares (a `GET` needs none); a route that checks a permission is left out when no API key
    can hold it (none of the authenticator's `keyRoles`, `["member", "admin"]` for public-api-keys, is among the
    permission's `defaultRoles`: a key is never granted more than its role's defaults); it is not declared `tool: false`;
    and its brick is not the one that authenticates MCP callers. `self` and `owner` routes are left out because a key
    acts for a workspace, not a person. The segment bricks declare theirs: on the reference template, subscription-plans
    (`get_current_subscription`, `change_subscription`, `start_subscription_checkout`,
    `start_recurring_subscription`, `cancel_subscription`),
    metered-usage (`list_meters`, `record_usage_event`, `get_usage_summary`) and edge-traffic-armor (`list_ip_rules`,
    `add_ip_rule`, `remove_ip_rule`, `list_armor_incidents`); with them, rbac-policy (`check_permission` only: its role
    routes are owner-only) and in-app-notifications (`list_notifications`, `get_unread_notification_count`,
    `send_notification`).

  A brick that declares no routes keeps the OpenAPI document's brick-level placeholders (`GET`/`POST /api/<prefix>`),
  which are never tools. A declaring brick's placeholders are replaced by its declared operations, each with its
  `operationId`, security, path, query and Idempotency-Key parameters and body schema.
- **Never included:** sign-in and other routes outside the workspace guard; webhook ingress; any path under `/api/auth`,
  `/api/platform`, `/api/message-outbox`, `/api/mcp`, `/platform`, `/__px`, `/poc` or `/mcp`; every route a brick
  declares exempt from permission checks (`permissionExempt`, any kind); and the key brick's own key-management routes.
- **Name:** the operation's `operationId` (`create_sample_usage_entries`), or the method and path when it has none. A name used
  twice gets the first free numeric suffix; names are unique.
- **Arguments:** the path parameters, the query parameters, and `body` (the request body schema) when the operation takes
  one; and `idempotencyKey` (1 to 200 visible characters) when the route reads an `Idempotency-Key` header, sent as that
  header and as nothing else, so a retry replays exactly as over HTTP. Nothing else is accepted: an unknown argument
  (`idempotencyKey` on a tool whose route reads no such header included) is a tool error and nothing is sent. The workspace is never an
  argument; the key decides it. A path parameter is one encoded segment: `.`, `..` or empty are refused, and the built URL
  must be the tool's own route exactly, so no argument can reach another route.

## What a tool call is

A tool call is re-entered into the app as the HTTP request it stands for, with the caller's own `Authorization: Bearer`
header and nothing else of the MCP request (no cookie, no workspace header, no other credential, not even the MCP
request's own `Idempotency-Key`: only the `idempotencyKey` argument sets one). So every guard the
route has applies unchanged: the key identity, the workspace guard and suspension check, the key's scope, the route's
permission (`requirePermission`), the route's rate limits. The result is the route's own answer:

```json
{ "content": [{ "type": "text", "text": "{\"status\":201,\"body\":{...}}" }], "structuredContent": { "status": 201, "body": { ... } } }
```

with `isError: true` when the status is 400 or above. A read-only key's write is the same 403 `API_KEY_SCOPE` it gets
over HTTP; a key from workspace A asking for a row of workspace B gets the same 404; a member key on a write its role may
not do gets the same 403 `FORBIDDEN_PERMISSION`.

## Using it

```sh
# 1. As a workspace owner or admin, create a key (read-only: "scopes": ["read"]).
curl -X POST "$APP/api/api-keys" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS" -H "Content-Type: application/json" -d '{"name":"agent","scopes":["*"]}'

# 2. Point the agent's MCP client at $APP/mcp with the header Authorization: Bearer sk_live_…
curl "$APP/mcp" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_sample_usage_entries","arguments":{"body":{"title":"From the agent"}}}}'
```

In public app mode (a real identity such as core-auth), `/mcp` needs no access key, like `/api`; with the stub identity it
stays behind the access key, like every other path.

## Rules

- **Authentication:** `Authorization: Bearer <key>` only. A cookie is never read; no bearer is 401 (`WWW-Authenticate:
  Bearer`). The key is checked as on every API route (hash, revocation, expiry, its creator still a member at or above
  the key's role in the membership the key was made in, and the workspace's two-factor rule: 403
  `API_KEY_CREATOR_TWO_FACTOR_REQUIRED`), behind the same per-IP key limiter. That limiter counts the MCP request once: the tool call the
  handler sends back into the app is marked in-process (not by a header, so it cannot be forged) and is not counted again.
- **Listing:** `tools/list` shows only the tools whose HTTP method the key's scopes allow: a `["read"]` key sees no write
  tool.
- **Audit:** every tool call writes audit-trail rows in the key's workspace, through the app's own recorder
  (`via_capability`), action `mcp.tool_call`, target the tool's name, actor `apikey:<keyId>`: an `attempt` row before the
  call is sent (if it cannot be written, the call is refused with a JSON-RPC error and nothing is sent), then an `outcome`
  row with the HTTP `status`. A call that is never sent (an unknown tool, invalid arguments) writes a `refused` row with its
  `reason`; a write the key's scopes do not allow is still sent (so the app refuses it exactly as over HTTP) and its rows
  say `reason: "over-scope"`. Metadata holds the tool, the key id, the phase, the method and path, the status or reason;
  never the arguments, the body or the key. `mcp.*` is reserved: `POST /api/audit/events` refuses it, so nobody can plant
  one. A key reads its own rows with `GET /api/audit/events?actor=self` (no other permission needed, a read-only key
  is enough), and `pnpm app:audit` lists them as calls from the command line ([the API-key audit CLI](app-audit-cli.md)).
- **Rate limit:** 120 MCP requests a minute per key, in the shared limiter's `mcp-key` bucket (change it with
  `PX_RATE_LIMITS='{"mcp-key":{"limit":60,"windowSeconds":60}}'`). Over it: 429 with a JSON-RPC error and `Retry-After`.
  If the limiter cannot count, the request is refused (503), never let through.
- **Hardening:** POST only (GET and DELETE answer 405); a 64 KiB body cap (413), counted as the body streams, so a chunked
  body with no `Content-Length` is cut off too; one JSON-RPC message per request (a batch is 400); JSON answers only, never
  an SSE stream; a route answer over 1 MiB (also counted as it streams) is a tool error; errors are JSON-RPC errors with no
  stack trace and always an `id` (`null` when it could not be read). A request with an `Origin` other than the app's own or
  one in `PX_ALLOWED_ORIGINS` is 403 (the Streamable HTTP DNS-rebinding guidance); a program that sends no `Origin` is not
  affected. An allowed origin gets its preflight answered (`OPTIONS`: `Access-Control-Allow-Origin` with its exact origin,
  methods `POST`, headers `authorization, content-type, accept, mcp-protocol-version, mcp-method, mcp-name`) and that
  `Access-Control-Allow-Origin` on every answer, never with credentials.
- **Protocol versions:** the initialize-based revisions `2025-11-25`, `2025-06-18` and `2025-03-26` (`initialize`
  answers with the client's version when it is one of them, else `2025-11-25`; an `MCP-Protocol-Version` header naming
  another version is 400 `UnsupportedProtocolVersionError`), and the stateless `2026-07-28` revision (the version in each
  request's `_meta`; `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` must match the body, else 400 `HeaderMismatch`;
  `server/discover` lists the versions; an unknown method is 404). No session id is ever issued.

## Where it lives

- `packages/sdk/src/app-mcp.ts`: the handler (`createAppMcpHandler`).
- `packages/sdk/src/entity-mcp-tools.ts`: the entity tools, from `src/entities.json` at start (`withEntityTools`).
- `packages/assembler/src/mcp-tools.ts`: the tool derivation and the eligibility of declared routes
  (`declaredToolExclusion`); `declared-routes.ts` resolves a brick's `httpRoutes`; `openapi.ts` writes their operations;
  `assemble.ts` mounts it all.
- Declarations: each brick's `brick.manifest.json` `httpRoutes`. `pnpm lint:route-permissions` (in `ci:gates`) fails
  when they differ from the code: a route registered but not declared (GET included) or declared but not registered,
  another permission, exemption, query name or Idempotency-Key header, or a body schema that is not exactly
  `z.toJSONSchema(<the route's zod schema>, { io: "input" })` (the schema is exported from the brick's `src/routes.ts`
  under the declared `body.from`). `pnpm routes:schemas` writes the body schemas from the code.
- `bricks/public-api-keys/src/middleware.ts`: `apiKeyMcpAuthenticator`.
- Tests: `packages/sdk/test/app-mcp.test.ts`, `packages/assembler/test/app-mcp.node.test.ts`,
  `packages/assembler/test/http-routes.node.test.ts` (declarations, OpenAPI operations, eligibility per excluded kind),
  `scripts/test/lint-route-permissions.node.test.ts` (the drift gate), and the attack suites
  `packages/assembler/test/app-mcp.attack.test.ts` (cross-tenant, over-scope, permission, cookie-only, origin, oversized,
  rate limit, audit) and `packages/assembler/test/brick-tools.attack.test.ts` (every brick tool against the same HTTP
  request: scope, permission, tenant, invalid body, the checkout's rate-limit bucket, idempotency replay). The live proof is step 4a of `--blueprint reference-ai-saas` in `docs/live-deploy.md`.
