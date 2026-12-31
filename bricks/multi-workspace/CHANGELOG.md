# Changelog

## 3.1.0 — the middleware without the routes (story 15.8)

### Added

- `@tangebricks/multi-workspace/middleware` exports `workspaceMiddleware`, `requireNotSuspended`, `requireWorkspaceId`,
  `getRequestContext`, `isAdminOrOwner` and their types, without the workspace routes. They are the same functions as in the main
  import. Nothing else changes: no migration, and the main import is as it was.

## 3.0.0 — an invite's token is for people at or above its role (story 14.46)

### Breaking

- `GET /workspaces/:id/invites` gives `token: null` for an invite above the caller's own role: an admin still sees that an
  `owner` invite is open, with its role, email and dates, and no longer gets its token. Owners get every token as before, and
  admins get those of `admin` and `member` invites. No permission or custom role changes this.
  - What to change: where your app shows an invite link or a revoke button from this list, expect `token` to be `null`. Leave
    the link out then, and revoke with the entry's `id`.
  - Invites that are open when you upgrade stay valid, for everybody who has their token. An owner can look through the list,
    revoke an `owner` invite that should only be known to owners, and make a new one.

- A privacy export no longer has the `token` of an invite, and says that it is left out (`exportOmit` in the manifest). `upgrade`
  rewrites the app's `src/privacy.generated.ts` when the app moves to this version.

### Added

- Accepting an invite sent to your own address before that address is proven still answers 403 `INVITE_EMAIL_MISMATCH`; the
  message now says that the address has to be proven, where it said that the invite was for somebody else.
- `id` on each invite in that list. `DELETE /workspaces/:id/invites/<id>` revokes the invite and answers
  `{ revoked: true, id }`. Revoking with the token works as before. The `id` cannot be used to join. No migration.
- The manifest says what each route takes and what it answers (`httpRoutes`, with the new `answers`), so the app's [typed
  client](../../docs/typed-client.md) covers them. No route behaves differently. The package exports the
  schemas of the bodies (story 15.12).

## 2.2.0 — a workspace can require two-factor sign-in (story 14.8)

### Added

- `PUT /workspaces/:id/two-factor` `{ rule }` (`off`, `admins` or `everyone`; the owner only, permission
  `workspace.set_two_factor`) and `GET /workspaces/:id/two-factor`. A member the rule covers who has no second factor gets
  403 `TWO_FACTOR_SETUP_REQUIRED` from the workspace middleware and from the routes under `/workspaces/:id`. Needs
  core-auth 3.0.0. The rule holds for API keys too with public-api-keys 4.0.0. A change that would stop keys answers 409
  `API_KEYS_WOULD_STOP` with `apiKeys` (id, name, creator) and changes nothing until the request adds `stopApiKeys: true`
  (option `twoFactorRuleImpact`, wired when a brick provides `two-factor-rule-impact`).
- Migration `0003_two_factor_rule.sql`: the column `mw_workspaces.two_factor_rule`, `off` by default, so existing
  workspaces behave as before.
- `deletionGuard` on `createWorkspaceRoutes` (story 14.12), wired when a brick provides `workspace-deletion-guard`: `DELETE
  /workspaces/:id` answers 409 with its reason, and deletes nothing, while something outside the app depends on the
  workspace. subscription-plans refuses while a payment provider still charges for a subscription.
- `revoked` on each invite of `GET /workspaces/:id/invites` (story 14.22): true when accepting it would answer 403
  `INVITE_REVOKED`.

### Changed

- An invite belongs to its maker's current membership (story 14.22), and accepting it checks that together with the claim.
  Nothing changes for an invite whose maker has stayed a member.
  - What you may notice: an open invite made before its maker left and joined again answers 403 `INVITE_REVOKED`. It is
    `revoked: true` in the list; make a new one. No migration, and no invite is deleted.
  - `GET /workspaces/invites/mine` leaves out invites that can no longer be accepted.
  - An app that keeps its members or invites behind SQL views: `joined_at` and `created_at` are compared, so check that both
    are as [the guide](../../docs/adopting-existing-tables.md) asks. Local time without an
    offset ends invites that should go on. Where one is null or cannot be read, invites go on as before.

## 2.1.0 — a guard for account deletion (story 14.7)

### Added

- `accountDeletionGuard` (capability `account-deletion-guard`), which core-auth 2.8.0 takes: when a user deletes their
  account, their memberships go in the same batch, and the last owner of a workspace is refused with `LAST_OWNER`.

## 2.0.2 — hono 4.13.28

### Security

- hono 4.13.28 (from 4.13.20), with Hono's security fixes up to that version (AWS Lambda adapters, `app.mount()`,
  `validator()`, patterns in route parameters, JSX streaming). This brick uses none of these; no code change. A `HEAD`
  request to a route that streams its answer now ends the stream at once. In an existing app, `npx @tangebricks/cli@latest upgrade --apply` raises
  the app's own `hono` in `package.json` with it.

## 2.0.1 — source comment tidied (story 4.12)

### Changed

- The `requireNotSuspended` comment in `src/middleware.ts` no longer refers to another product; no behaviour change.
- NOTICE names the current copyright holders.

## Unreleased — story 3.8

- Manifest only: each `permissionExempt` entry names its `kind` (`"self"`), so the app's MCP tools exclude routes by type
  rather than by reading the guard's text. No route or behaviour change; the version is unchanged.

## 2.0.0 — permissions (story 3.4: rbac-policy on every mutating route)

### Breaking

- A caller refused by a workspace write now gets 403 `{ error: { code: "FORBIDDEN_PERMISSION", message }, permission }`
  (for example `"multi-workspace/workspace.delete"`). Before: `FORBIDDEN` with a route-specific message. The rank
  refusals (`Cannot invite at a role above your own`, and so on) keep `FORBIDDEN`. Clients: match both codes.
- Rename, invite and set-role check the permission before reading the body: a caller without it now gets 403 rather
  than 400 for a malformed body.
- New memberships record `joined_at` to the millisecond (`2026-11-29 06:00:00.123`; before, to the second). The
  layout is otherwise the same, and older rows are unchanged.

### Added

- Every workspace write checks a declared permission with the sdk's `requirePermission`, from the caller's membership
  row: `multi-workspace/workspace.delete` (owner), `workspace.rename`, `invites.create`, `invites.revoke`,
  `members.remove` (removing someone else; leaving is always allowed) and `members.set_role` (owner or admin, not
  delegable). The defaults are the roles that were allowed before, and the role-rank rules still apply on top.
  With rbac-policy installed, a custom role passes only through an exact grant of the qualified permission (resource `<brick>/<resource>`, action `<action>`); wildcard and unqualified grants never count, and an owner-only permission is never delegated.
- Manifest `permissions`, `permissionHelpers` (`checkPermission`) and `permissionExempt` (`POST /workspaces` and invite
  acceptance, with their reasons and guards).

## 1.1.0 — emailed and expiring invites, members, roles, rename, invite list and revoke (story 2.8)

- Migration `0002_invite_email_expiry.sql`: `mw_invites` gains nullable `email` (stored lower-cased) and `expires_at`
  (ISO-8601, UTC). Existing invites stay open and never expire.
- `POST /workspaces/:id/invites` takes an optional `email` and an optional `expiresInSeconds` (60 seconds to 90 days;
  no expiry by default), and answers them back as `email` and `expiresAt`.
- Accept refuses an expired invite (410 `INVITE_EXPIRED`) and an emailed invite whose address is not the caller's
  email, ignoring case, or whose identity step marked the email unverified (`emailVerified: false`) (403
  `INVITE_EMAIL_MISMATCH`); `/workspaces/invites/mine` lists nothing for such a caller. It still never changes an existing member's role
  (409 `ALREADY_MEMBER`).
- New routes, with the same auth (API keys refused) and rank rules: `GET /workspaces/:id/members`, `PATCH
  /workspaces/:id` (rename; admin or owner), `PATCH /workspaces/:id/members/:userId` (set a role; the caller must rank
  strictly above the old and the new role, so no owner is made or unmade), `GET /workspaces/:id/invites` (unused
  invites, expired ones flagged; admin or owner), `DELETE /workspaces/:id/invites/:token` (admin or owner) and
  `GET /workspaces/invites/mine` (pending, unexpired invites addressed to the caller's email). Writes on a suspended
  workspace are refused.
- Every route takes the caller from `user.uid`, or `user.id` when there is no `uid`.
- The routes no longer read change counts: accept, member removal and the delete fence read their outcome back. The
  same SQL then works when `mw_*` are views over an app's own tables (docs/adopting-existing-tables.md).

## 1.0.0 — initial versioned release
