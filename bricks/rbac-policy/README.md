# @tangebricks/rbac-policy

Custom roles and permissions inside a workspace. A role is a named set of `resource:action` permissions (`*` allowed on
either side); roles are assigned to members. `requirePermission(resource, action)` guards a route: the workspace owner
always passes, anyone else needs a role that grants the permission, or gets 403 `{ error: { code: "PERMISSION_DENIED",
message: "Permission denied" }, required: "resource:action" }`. `rbacMiddleware` puts `c.get("rbac").can(resource,
action)` on the request for checks inside a handler. A role counts while the person is a member, in the membership it was
assigned in: someone who leaves and joins again needs it assigned again. Every error answer is `{ error: { code, message } }`,
with any detail (`required`, `missing`, `invalid`) beside `error`.

Exports: `createRbacRoutes`, `rbacMiddleware`, `requirePermission`, `RbacService` and the types. The routes manage roles
and assignments under `/roles` and `/policies`; `createRbacRoutes({ customRoles, knownPermissions })` turns custom roles
off or restricts permissions to a known list. Tables: `rbac_roles`, `rbac_permissions`, `rbac_role_assignments`.

## Using it

Mounted at `/api` behind the workspace guard (the manifest's `guardPaths`), with an identity brick and multi-workspace
in front. Every request acts in the workspace its `x-workspace-id` header names.

Every cookie-authenticated `POST`, `PUT`, `PATCH` or `DELETE` below sends `Origin: $APP`: the app's CSRF guard refuses
a cookie-authenticated write from any other origin (403 `CSRF_ORIGIN_MISMATCH`), and curl sends no `Origin` by itself.
Reads and API-key (bearer) calls need none.

```sh
# Create a role (roles:write; the owner always may). With an Idempotency-Key a retry stores nothing new and answers
# 200 with the stored role; the same key for a different role answers 409 IDEMPOTENCY_KEY_REUSED.
curl -X POST "$APP/api/roles" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS" -H "Content-Type: application/json" \
  -H "Idempotency-Key: create-editor-role" \
  -d '{"name":"Editor","description":"Edits documents","permissions":[{"resource":"docs","action":"read"},{"resource":"docs","action":"write"}]}'

# Assign it to a member (roles:assign). Assigning twice changes nothing; a role of another workspace is 404 ROLE_NOT_FOUND.
curl -X POST "$APP/api/roles/assign" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS" -H "Content-Type: application/json" \
  -d '{"userId":"usr_123","roleId":"role_..."}'

curl "$APP/api/policies/check?resource=docs&action=write" -b cookies.txt -H "x-workspace-id: $WS"   # { "allowed": true }
curl "$APP/api/roles" -b cookies.txt -H "x-workspace-id: $WS"                                      # the workspace's roles
curl -X POST "$APP/api/roles/revoke" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS" -H "Content-Type: application/json" \
  -d '{"userId":"usr_123","roleId":"role_..."}'
```

Guard your own routes with it:

```ts
import { requirePermission } from "@tangebricks/rbac-policy";

app.post("/api/invoices/:id/refund", requirePermission("billing", "refund"), async (c) => {
  /* only the owner, or a member holding billing:refund, billing:*, *:refund or *:* */
});
```

The brick is not part of the Reference AI SaaS template; add it to a blueprint after `multi-workspace`.
`test/conformance.workerd.test.ts` runs the shared brick conformance kit plus racing-write tests.

## Permissions

Each write checks one permission with the sdk's `requirePermission` (story 3.4). The ids are stable and listed in the
catalog; across an app a permission is named `<brick>/<resource>.<action>`. Without rbac-policy the default roles
decide. With it, a custom role also passes only through an exact grant of that name (resource `<brick>/<resource>`,
action `<action>`), and only for a delegable permission: never for an owner-only one, nor one marked not delegable.

| Permission | What it allows | Default roles | Delegable |
| --- | --- | --- | --- |
| `rbac-policy/roles.read` | List the workspace custom roles | owner | no |
| `rbac-policy/roles.write` | Create a custom role | owner | no |
| `rbac-policy/roles.assign` | Assign a custom role to a member, or revoke it | owner | no |

### The permission resolver (every brick's permissions)

This brick provides the `permission-resolver` capability. In an assembled app, `permissionResolverMiddleware` is
mounted on every API route, and every brick's `requirePermission(c, table, "<resource>.<action>")` asks it
(`decideBrickPermission`). It allows the permission when the caller's workspace role is one of the permission's declared
default roles, or when all of these hold:

- the permission is delegable: not owner-only, and not declared `delegable: false`;
- the request was not made with an API key;
- a custom role assigned to the caller grants exactly `<brick>/<resource>:<action>` (for example resource
  `subscription-plans/subscriptions`, action `change`). Wildcards (`*:*`, `x:*`, `*:x`) and grants without the brick's
  name never count for a brick's permission; they keep working for your own `requirePermission(resource, action)`;
- the caller is still a member, in the membership the role was assigned in. Removing a member and inviting them again
  drops every grant they had, until a role is assigned again. Your own `requirePermission` and `can` follow this rule too.

So a "billing" role granting `subscription-plans/subscriptions:change` lets a plain member switch the plan; revoking it
takes that away again. The grants are read once per request; if they cannot be read the request is refused with 503
`PERMISSION_CHECK_FAILED`, never allowed. `GET /policies/check?permission=subscription-plans/subscriptions.change` answers
with the same decision. Other bricks never import this one. Each brick's permission ids are in its README and in the
catalog (`permissions` in its manifest).

## Using outside the monorepo

See [Using bricks outside the monorepo](../../docs/using-bricks-outside-the-monorepo.md) for the whole flow.

- **Install from a tarball.** Nothing is published to a registry. Run `pnpm pack` here and in `packages/sdk`, then
  depend on both tarballs (`file:` paths) and override `@tangebricks/sdk` to the sdk tarball. Runtime dependencies: `@tangebricks/sdk`,
  `hono` and `zod`.
- **TypeScript sources.** `exports` point at `src/index.ts`; bundle with wrangler or esbuild.
- **Mount.** The routes and `requirePermission` need the verified workspace: put multi-workspace's
  `workspaceMiddleware` (and `requireNotSuspended`) in front of `/roles`, `/roles/*`, `/policies` and `/policies/*`
  under your prefix, as the manifest's `guardPaths` say, then `app.route("/v1", createRbacRoutes())`.
- **Migrate.** Apply the files listed under `migrations` in `brick.manifest.json`, in that order, to the D1 database
  bound as `DB`, after multi-workspace's.
- **Identity.** The brick authenticates no one. Your identity middleware sets `user` (`{ uid, email? }`).
