# Changelog

## 3.2.0 — the middleware without the routes (story 15.8)

### Added

- `@tangebricks/edge-traffic-armor/middleware` exports `trafficArmorMiddleware` and its types, without the routes for IP rules and
  incidents. It is the same function as in the main import. Nothing else changes: no migration, and the main import is as it was.

## 3.1.2 — hono 4.13.28

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 3.1.1 — current copyright holders in NOTICE

### Changed

- NOTICE names the current copyright holders; no code change.

## 3.1.0 — routes declared one by one (story 6.11)

### Added

- Declares its routes one by one in the manifest (`httpRoutes`). On an app with an MCP server, `list_ip_rules`,
  `add_ip_rule`, `remove_ip_rule` and `list_armor_incidents` are tools, each the HTTP request with the same
  `ip_rules.write` check. The body schemas are generated from `AddRuleSchema` and `RemoveRuleSchema`, now exported from
  the package. No behaviour change over HTTP.

## 3.0.0 — permissions (story 3.4: rbac-policy on every mutating route)

### Breaking

- A member refused on `POST` or `DELETE /armor/rules` now gets 403 `FORBIDDEN_PERMISSION` (with
  `permission: "edge-traffic-armor/ip_rules.write"`) instead of `FORBIDDEN`. Clients: match the new code; the status is still 403.

### Added

- `POST` and `DELETE /armor/rules` check `edge-traffic-armor/ip_rules.write` (owner or admin by default, as before)
  with the sdk's `requirePermission`.
  With rbac-policy installed, a custom role passes only through an exact grant of the qualified permission (resource `<brick>/<resource>`, action `<action>`); wildcard and unqualified grants never count, and an owner-only permission is never delegated.
- Manifest `permissions`.

## 2.0.0 — conformance kit (story 3.2)

### Breaking

- Every error answer of the routes and the IP-rule check has the shared shape `{ error: { code, message } }` (codes
  `MISSING_WORKSPACE_CONTEXT`, `INVALID_JSON`, `VALIDATION_ERROR`, `FORBIDDEN`, `NOT_FOUND`, and `IP_BLOCKED` for the
  middleware's 403). Before, `error` was a plain string. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`. The rate limiter's 429 is the SDK's and is unchanged.
- `POST /armor/rules` and `DELETE /armor/rules` are owner/admin only (403 `FORBIDDEN` for a plain member). Before, any
  member could block the owner's own IP. Reading rules and incidents is unchanged.

### Added

- Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`).

### Fixed

- Two racing `POST /armor/rules` for one IP in one workspace could fail with a 500 (the second insert hit the unique
  `(workspace_id, ip_or_cidr)` key). The loser now updates the winner's rule: one rule, both answer 201.

## 1.1.0 — named buckets, per-user key, packable

- `trafficArmorMiddleware({ rateLimit })` takes `bucket` (default `armor`), so an app can mount the middleware several
  times with separate counts, and `key: "user"` (the signed-in user's `uid` or `id`, falling back to the IP). The
  defaults are unchanged: bucket `armor`, keyed by IP.
- The package can be packed and installed outside the monorepo: a `files` list, `license` Apache-2.0 with `LICENSE` and
  `NOTICE`, and a README with a "Using outside the monorepo" section.

## 1.0.0 — initial versioned release
