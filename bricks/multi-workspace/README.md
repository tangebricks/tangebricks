# @tangebricks/multi-workspace

Workspaces, memberships with roles, single-use invites, and the workspace guard every workspace-scoped brick sits
behind. `workspaceMiddleware` resolves the caller's workspace from the `x-workspace-id` header, refuses anyone who is
not a member, and sets the verified `ctx` (`{ userId, workspaceId, role }`) and `workspace` variables for the routes
after it.

Exports: `createWorkspaceRoutes`, `workspaceMiddleware`, `requireNotSuspended`, `requireWorkspaceId`,
`getRequestContext`, `rejectForeignWorkspace` and the `WorkspaceEnv` types.

## Routes

Every route needs a signed-in `user` (401 otherwise) and refuses API keys. A caller who is not a member of the workspace
named in the path gets 404, so a workspace's existence never leaks. Writes on a suspended workspace answer 403
`WORKSPACE_SUSPENDED`. Roles rank `owner` > `admin` > `member`.

| Route | Who | What |
|---|---|---|
| `GET /workspaces` | anyone | The caller's workspaces, with their role in each. |
| `POST /workspaces` `{ name }` | anyone | Creates a workspace with the caller as owner. |
| `GET /workspaces/:id` | member | One workspace. |
| `PATCH /workspaces/:id` `{ name }` | admin, owner | Renames it. |
| `DELETE /workspaces/:id` | owner | Deletes it, with the other bricks' data (see `workspaceDataPurge`). 409 with a reason while a brick's `workspace-deletion-guard` refuses. |
| `GET /workspaces/:id/two-factor` | member | `{ rule }`: `off`, `admins` or `everyone`. |
| `PUT /workspaces/:id/two-factor` `{ rule }` | owner | Requires two-factor sign-in of the members (below). |
| `GET /workspaces/:id/members` | member | `{ members: [{ userId, role, joinedAt }] }`. |
| `PATCH /workspaces/:id/members/:userId` `{ role }` | see below | Sets a member's role. |
| `DELETE /workspaces/:id/members/:userId` | strictly higher rank, or self | Removes a member; never the last owner (409 `LAST_OWNER`). |
| `POST /workspaces/:id/invites` `{ role?, email?, expiresInSeconds? }` | admin, owner | A single-use invite at or below the caller's role. |
| `GET /workspaces/:id/invites` | admin, owner | Unused invites, each with `id`, `token`, `expiresAt`, `expired` and `revoked`. `token` is `null` for an invite above the caller's role. |
| `DELETE /workspaces/:id/invites/:token` | admin, owner | Revokes an unused invite, named by its token or its `id` (404 if there is none). |
| `GET /workspaces/invites/mine` | anyone | Unused invites addressed to the caller's email that can still be accepted, with the workspace name. |
| `POST /workspaces/invites/:token/accept` | anyone | Joins the workspace with the invite's role. |

- **Invites.** `email` (optional) is stored lower-cased; only a caller whose `user.email` matches it, ignoring
  case, and is proven to be theirs, can accept (403 `INVITE_EMAIL_MISMATCH`; the message says which of the two it is), and it shows in that caller's `/workspaces/invites/mine`.
  `expiresInSeconds` (optional, 60 seconds to 90 days) sets `expiresAt` (ISO-8601, UTC); past it, accept answers 410
  `INVITE_EXPIRED`. Without them an invite is open to anyone with the token and never expires. An invite whose inviter
  is no longer a member at or above its role is revoked (403 `INVITE_REVOKED`). So when an admin becomes a member, their
  open `admin` invites are revoked and their `member` ones go on; delete those with the route above if they should not. An
  invite also belongs to the membership it was made in: when the inviter leaves and joins again, they make a new one.
  `GET /workspaces/:id/invites` marks such invites `revoked: true`. Accept never changes an existing member's role (409
  `ALREADY_MEMBER`).
- **Who sees a token.** The token is what lets somebody join, so the list gives it only for invites at or below the
  caller's own role; a permission or a custom role does not change that. For one above it the entry is there with its role,
  email and dates and `token: null`. Its `id` is no secret and cannot be used to join. An admin can still revoke an `owner`
  invite, with that `id`. Two invites made by one person in the same second with the same role, email and expiry have the
  same `id`, and each revoke takes one. `GET /workspaces/invites/mine` gives the token to the person an invite is addressed
  to, whatever their role is now: it is meant for them.
- **Roles.** `PATCH /workspaces/:id/members/:userId` needs a caller ranking strictly above both the member's current
  role and the new one. So an owner moves members and admins between `member` and `admin`, and an admin cannot promote
  anyone. Nobody makes or unmakes an owner here, so the last owner is always kept, and nobody changes their own role.

## Requiring two-factor sign-in (story 14.8)

An owner can require [two-factor sign-in](../core-auth/README.md#two-factor-sign-in-story-148): of owners and admins
(`admins`) or of every member (`everyone`). A member the rule covers who has not turned it on gets 403
`TWO_FACTOR_SETUP_REQUIRED` on every route behind the workspace middleware and on the routes above, until they turn it on.
They can still see the workspace and the rule, and leave.

- Setting the rule, to any value, needs an owner who has two-factor on themselves and signed in within the last 10 minutes.
- It asks core-auth 3.0.0, through the sdk's `secondFactorOf`. A caller from an identity brick that cannot say counts as not
  having it, so do not set a rule in an app that also signs people in another way.
- **API keys** follow the rule (public-api-keys 4.0.0): a key whose creator does not meet it answers 403 until they do. If a
  change would stop keys that work now, it answers 409 `API_KEYS_WOULD_STOP` with `apiKeys: [{ id, name, createdBy }]` and
  changes nothing. Send `{ rule, stopApiKeys: true }` to go on. Keys whose creators turn on two-factor first never stop.
  Making someone without two-factor an admin under the `admins` rule stops their keys too, without a warning.
- An app that keeps its own workspace tables behind views has nowhere to store the rule: setting it answers 409
  `NOT_SUPPORTED`.

## Account deletion (story 14.7)

The brick provides `account-deletion-guard` (export `accountDeletionGuard`). core-auth takes it when both are enabled: a
user who deletes their account leaves every workspace in the same batch, and the last owner of one is refused (409
`LAST_OWNER`), the rule that already applies to leaving a workspace.

## Adopting existing tables

An app that already keeps workspaces, members and invites in its own tables can expose them to this brick as `mw_*`
views with `INSTEAD OF` triggers instead of applying the migrations, so nothing is copied. See
[Adopting existing tables](../../docs/adopting-existing-tables.md) and `fixtures/adopt-existing-tables/`.

## Permissions

Each write checks one permission with the sdk's `requirePermission` (story 3.4). The ids are stable and listed in the
catalog; across an app a permission is named `<brick>/<resource>.<action>`. Without rbac-policy the default roles
decide. With it, a custom role also passes only through an exact grant of that name (resource `<brick>/<resource>`,
action `<action>`), and only for a delegable permission: never for an owner-only one, nor one marked not delegable.

| Permission | What it allows | Default roles | Delegable |
| --- | --- | --- | --- |
| `multi-workspace/workspace.delete` | Delete the workspace and all its data | owner | no |
| `multi-workspace/workspace.rename` | Rename the workspace | owner, admin | yes |
| `multi-workspace/workspace.set_two_factor` | Require two-factor sign-in of the members | owner | no |
| `multi-workspace/invites.create` | Invite someone to the workspace | owner, admin | yes |
| `multi-workspace/invites.revoke` | Revoke a pending invite | owner, admin | yes |
| `multi-workspace/members.remove` | Remove another member from the workspace | owner, admin | yes |
| `multi-workspace/members.set_role` | Change the role of a member | owner, admin | no |

These writes check no permission, each for its reason (manifest `permissionExempt`):

| Route | Why | Guarded by |
| --- | --- | --- |
| `POST /workspaces` | creates a new workspace owned by the caller; there is no workspace yet to hold a role in | `callerId(user)` |
| `POST /workspaces/invites/:token/accept` | self-scoped: joins the caller through a single-use invite token (and email match); the caller is not a member yet | `isExpired(invite.expires_at)` |

## Using outside the monorepo

See [Using bricks outside the monorepo](../../docs/using-bricks-outside-the-monorepo.md) for the whole flow, and
`fixtures/external-app/` for a working project.

- **Install from a tarball.** Nothing is published to a registry. Run `pnpm pack` here and in `packages/sdk`, then
  depend on both tarballs (`file:` paths) and override `@tangebricks/sdk` to the sdk tarball, so this brick's `@tangebricks/sdk`
  dependency resolves to it. Runtime dependencies: `@tangebricks/sdk`, `hono` and `zod`.
- **TypeScript sources.** `exports` point at `src/index.ts`; bundle with wrangler or esbuild.
- **Only the middleware.** `@tangebricks/multi-workspace/middleware` has `workspaceMiddleware`, `requireNotSuspended` and their
  helpers without the routes. See
  [Using part of a brick](../../docs/using-bricks-outside-the-monorepo.md#using-part-of-a-brick) for what you then check yourself.
- **Mount.** Mount the routes and put the guard in front of every workspace-scoped path of the other bricks:

  ```ts
  import { Hono } from "hono";
  import { createWorkspaceRoutes, requireNotSuspended, workspaceMiddleware } from "@tangebricks/multi-workspace";

  const app = new Hono();
  app.use("*", yourIdentityMiddleware); // sets c.set("user", { uid, email? })
  for (const path of ["/wallet", "/wallet/*", "/payments/create-order", "/audit", "/audit/*"]) {
    app.use(`/v1${path}`, workspaceMiddleware);
    app.use(`/v1${path}`, requireNotSuspended);
  }
  app.route("/v1", createWorkspaceRoutes());
  ```

  The guarded paths are the other bricks' manifest `guardPaths`, which carry the assembler's `/api` prefix: swap in
  your own. This manifest names `requireNotSuspended` as the guard's `suspension`; the assembler mounts it right after
  `workspaceMiddleware` on every guarded path, and so should you, or a suspended workspace keeps working (for example,
  it can still spend credits).

  The routes (listed above) are relative to wherever you mount them. `createWorkspaceRoutes({ workspaceDataPurge })` takes an
  optional hook that deletes other bricks' rows when a workspace is deleted; without it a delete removes only this
  brick's rows.
- **Migrate.** Apply the files listed under `migrations` in `brick.manifest.json`, in that order, to the D1 database
  bound as `DB` (with wrangler, after renaming the copies so they sort in manifest order across bricks; or with
  `applyMigration` from `@tangebricks/sdk`, called from bundled worker code). Apply this brick's migrations before the bricks that require
  `workspace-context`.
- **Identity.** The brick authenticates no one. An earlier middleware of yours must verify the caller and set
  `user` to `{ uid, email?, emailVerified? }` (`id` is taken when there is no `uid`); without it every route answers
  401. Set `email` only from a verified source: emailed invites trust it. A caller with `emailVerified: false` cannot
  accept an emailed invite and lists no invites under `/workspaces/invites/mine`. oidc-verify sets `email` only for a
  verified address unless told otherwise (`trustUnverifiedEmail`).
