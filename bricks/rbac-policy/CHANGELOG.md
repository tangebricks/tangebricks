# Changelog

## 4.0.0 — a custom role follows the membership it was given in (stories 14.11 and 14.36)

### Breaking

- `requirePermission`, `c.get("rbac").can`, `GET /policies/check?resource=&action=` and `RbacService`'s `can`,
  `getUserPermissions` and `missingGrants` now count a custom role as brick permissions have since 3.0.0: while the person
  is a member of the workspace, in the membership the role was assigned in.
  - What you may notice: someone who left a workspace and joined again needs their custom roles assigned again
    (`POST /roles/assign`). A role your own code assigned to a user before they joined, or to an id that is not a member,
    does not count; assign it after they join. That includes an API key's id (`apikey:...`): a key has its role and scopes,
    and no custom roles. Assign with `POST /roles/assign` or `RbacService.assignRole`, which record the membership, not
    with an `INSERT` of your own. Members who stayed keep every role, also when their workspace role
    changes. No migration, and no assignment is deleted.
  - An app that keeps its members behind SQL views: check that `joined_at` is as
    [the guide](../../docs/adopting-existing-tables.md) asks before you upgrade; a value that changes while someone stays
    ends their roles. Without a readable `joined_at`, your own checks count a role while the person is a member. An app
    without `mw_members` goes on as before.
- One of these checks now takes one database query; it took two.
- `RbacService.assignRole` also works in an app without `mw_members`, or whose own view has no `joined_at`: it records no
  membership, and your own checks count the role (story 14.39). It threw a database error there.
- Brick permissions decide as before, with one exception for views that give `joined_at` as a number from a column without
  a type: a role assigned in the current membership now counts there. It never did.

### Added

- The manifest says what each route takes and what it answers (`httpRoutes`, with the new `answers`), so the app's [typed
  client](../../docs/typed-client.md) covers them. No route behaves differently (story 15.12).
- `permissionResolverFor`, offered to other bricks as `permission-resolver.permissionResolverFor`: the decision the routes
  use, for a schedule. subscription-plans 4.4.0 uses it to find who may manage billing. It reads the custom roles of a whole
  workspace in one database query, so billing emails also go out in a workspace with more than 30 members on Workers Free.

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

- Declares its routes one by one in the manifest (`httpRoutes`), with the permission each checks, its query parameters
  and its body schema (generated from `CreateRoleSchema` and `AssignRoleSchema`, now exported from the package). On an
  app with an MCP server, `check_permission` is a tool (the HTTP request, with the same checks); the role routes are
  not, since their permissions are owner-only and no API key can hold them. No behaviour change over HTTP.

## 3.0.0 — permissions (story 3.4: rbac-policy on every mutating route)

### Breaking

- `POST /roles`, `/roles/assign` and `/roles/revoke` are the workspace owner's alone: `rbac-policy/roles.write` and
  `roles.assign` are owner-only and not delegable. A member holding `roles:write` or `roles:assign` (a delegate) is
  now refused with 403 `FORBIDDEN_PERMISSION` (before, a delegate could create and assign roles within their own
  grants). `GET /roles` likewise checks `roles.read` (owner only). Clients: match `FORBIDDEN_PERMISSION`, whose
  detail field is `permission` (the qualified id), not `required`.
- Role permissions with a namespaced resource (`<brick>/<resource>`) must have a literal action: `*` there, or a
  malformed namespaced resource, is 400 `INVALID_PERMISSION`.
- Migration 0003 must be applied before this version runs (an assembled app applies it with the rest).

### Added

- Provides the `permission-resolver` capability: `permissionResolverMiddleware` (manifest `worker.permissionResolver`,
  mounted by the assembler on every API route) sets the resolver every brick's `requirePermission` asks. It decides
  with `decideBrickPermission`: the caller's workspace role is one of the declared default roles, or the permission
  is delegable (not owner-only, not `delegable: false`), the request was not made with an API key, and a custom role
  assigned to the caller grants exactly `<brick>/<resource>:<action>`. Wildcard and unqualified grants never cover a
  brick permission (they still work for a builder's own `requirePermission(resource, action)`). Grants are read once
  per request; a database error refuses (503 `PERMISSION_CHECK_FAILED`), never allows.
- An assignment counts for brick permissions only while the user is a member, and only if it was made during the
  current membership: migration 0003 adds `rbac_role_assignments.member_since` (the member's `joined_at` when the role
  was assigned; assigning again refreshes it). Removing a member and inviting them again drops their grants.
- `GET /policies/check?permission=<brick>/<resource>.<action>` answers with the same decision, for every permission
  the app's bricks declare (route option `permissions`, from the assembler's `$permissions`); an unknown one is 404
  `UNKNOWN_PERMISSION`. `?resource=&action=` answers for a builder's own check, as before.
- New exports `createPermissionResolver`, `permissionResolverMiddleware`, `decideBrickPermission`, `brickGrant` and
  `RbacService.memberGrants`. `requirePermission(resource, action)` is unchanged.
- Manifest `permissions`.

## 2.0.0 — conformance kit (story 3.2)

### Breaking

- Every error answer has the shared shape `{ error: { code, message } }`, with detail fields beside `error`.
  `requirePermission` answers 403 `{ error: { code: "PERMISSION_DENIED", message: "Permission denied" }, required }`;
  `GRANT_EXCEEDS_CALLER` keeps `missing`, `INVALID_PERMISSION` / `UNKNOWN_PERMISSION` keep `invalid`. New codes:
  `UNAUTHORIZED`, `MISSING_WORKSPACE_CONTEXT`, `CUSTOM_ROLES_DISABLED`, `INVALID_JSON`, `VALIDATION_ERROR`,
  `ROLE_NOT_FOUND`, `MEMBERSHIP_UNAVAILABLE`, `INTERNAL_ERROR`. Before, `error` was a plain string and `code` sat
  beside it. Clients: read `body.error.code` (and `body.error.message`) instead of a string `body.error` or a top-level `code`.
- `POST /roles/revoke` for a role that does not exist in the caller's workspace answers 404 `ROLE_NOT_FOUND`, as assign
  does. Before, it answered 200 `{ success: false }` (nothing of the other workspace changed).
- `RbacService.createRole` writes `rbac_roles.idempotency_key`, so migration 0002 must be applied before this version
  runs (an assembled app applies it with the rest).

### Added

- `POST /roles` honours an `Idempotency-Key` header (1 to 200 characters): the role is stored once per key in the
  caller's workspace. A retry with the same role answers 200 with the stored role (`replayed: true`); the same key for a
  different role answers 409 `IDEMPOTENCY_KEY_REUSED`. Racing retries store one role. New `RbacService.createRoleOnce`.
- Migration 0002: `rbac_roles.idempotency_key` and a unique index on `(workspace_id, idempotency_key)`. Additive. The
  key is never returned by `GET /roles`.
- Runs the shared brick conformance kit (`test/conformance.workerd.test.ts`).

### Fixed

- Two racing assigns of the same role to the same user failed the second with a 500 (check, then insert).
  `assignRole` now inserts with `INSERT OR IGNORE` on the primary key: both succeed and one row is stored.
- `createRole` writes the role and its permissions in one batch, so a failed permission insert no longer leaves a role
  without its permissions.

## 1.0.1 — packable (story 2.8)

- The package can be packed and installed outside the monorepo: a `files` list, `license` Apache-2.0 with `LICENSE` and
  `NOTICE`, and a README with a "Using outside the monorepo" section. No behaviour change.

## 1.0.0 — initial versioned release
