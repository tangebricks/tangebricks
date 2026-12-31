# @tangebricks/edge-traffic-armor

Per-workspace IP allow and block rules, a rate limiter in front of any route, and a log of refused requests
(incidents).

Exports: `trafficArmorMiddleware`, `createTrafficArmorRoutes`, `TrafficArmorService` and the `ArmorEnv` types.

## The middleware

`trafficArmorMiddleware(options)` runs two checks, in order:

1. **IP rules** (on unless `enforceIpRules: false`). With a verified workspace on the context, a request from an IP the
   workspace blocks gets 403 and an `ip_block` incident.
2. **Rate limit** (only when `rateLimit` is given). It uses the SDK's `rateLimit` and counts in the `px_rate_limits`
   table. Past the limit it answers 429 `RATE_LIMITED` with `Retry-After` and `RateLimit-*` headers, and logs a
   `rate_limit` incident in `arm_blocked_requests`. If the database fails, the limiter lets the request through:
   armor is a traffic shield, not an auth control.

`rateLimit` options:

| Option | Default | Meaning |
|---|---|---|
| `limit` | (required) | Requests allowed per window. |
| `windowSeconds` | (required) | Window length, 1 to 86400 seconds. |
| `bucket` | `armor` | The counter's name. Each bucket counts separately, so you can mount the middleware several times with different numbers. `PX_RATE_LIMITS` overrides the numbers by bucket name. |
| `key` | `ip` | What a request is counted by: `ip`, `workspace` (the verified workspace) or `user` (the signed-in user's `uid` or `id`). `workspace` and `user` fall back to the IP when there is none. |

```ts
// Two limits with separate counts, each per signed-in user.
app.use("/v1/search", trafficArmorMiddleware({ enforceIpRules: false, rateLimit: { bucket: "search", limit: 30, windowSeconds: 60, key: "user" } }));
app.use("/v1/export", trafficArmorMiddleware({ enforceIpRules: false, rateLimit: { bucket: "export", limit: 5, windowSeconds: 3600, key: "user" } }));
```

## The routes

`createTrafficArmorRoutes()` mounts `GET /armor/rules`, `POST /armor/rules`, `DELETE /armor/rules` and
`GET /armor/incidents`, relative to your prefix. They read the workspace from the verified `ctx` only; without it they
answer 400. Changing rules is for the workspace's owner or admin (403 `FORBIDDEN` otherwise). Adding an IP that already
has a rule changes that rule, so a retried `POST` never makes a second one. Errors are `{ error: { code, message } }`.

## Using it

The brick is part of the Reference AI SaaS template (`presets/reference-ai-saas`), which mounts the routes at `/api`
behind core-auth and the workspace guard. Signed in (the session cookie from `POST /api/auth/login`) and with a
workspace from `POST /api/workspaces`, as its owner or admin.

Every cookie-authenticated `POST`, `PUT`, `PATCH` or `DELETE` below sends `Origin: $APP`: the app's CSRF guard refuses
a cookie-authenticated write from any other origin (403 `CSRF_ORIGIN_MISMATCH`), and curl sends no `Origin` by itself.
Reads and API-key (bearer) calls need none.

```sh
# Block a scanner for this workspace; send it again and the same rule is updated, not duplicated.
curl -X POST "$APP/api/armor/rules" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS" -H "Content-Type: application/json" -d '{"ipOrCidr":"203.0.113.7","action":"block","reason":"scanner"}'

curl "$APP/api/armor/rules" -b cookies.txt -H "x-workspace-id: $WS"        # { "rules": [ ... ] }
curl "$APP/api/armor/incidents" -b cookies.txt -H "x-workspace-id: $WS"    # refused requests, newest first

curl -X DELETE "$APP/api/armor/rules" -b cookies.txt -H "Origin: $APP" -H "x-workspace-id: $WS" -H "Content-Type: application/json" -d '{"ipOrCidr":"203.0.113.7"}'
```

To rate-limit your own routes in that app, mount the middleware in front of them, as in the example above.

`test/conformance.workerd.test.ts` runs the shared brick conformance kit plus racing-write tests.

## Permissions

Each write checks one permission with the sdk's `requirePermission` (story 3.4). The ids are stable and listed in the
catalog; across an app a permission is named `<brick>/<resource>.<action>`. Without rbac-policy the default roles
decide. With it, a custom role also passes only through an exact grant of that name (resource `<brick>/<resource>`,
action `<action>`), and only for a delegable permission: never for an owner-only one, nor one marked not delegable.

| Permission | What it allows | Default roles | Delegable |
| --- | --- | --- | --- |
| `edge-traffic-armor/ip_rules.write` | Add or remove an IP rule of the workspace | owner, admin | yes |

## Using outside the monorepo

See [Using bricks outside the monorepo](../../docs/using-bricks-outside-the-monorepo.md) for the whole flow, and
`fixtures/external-app/` for a working project.

- **Install from a tarball.** Nothing is published to a registry. Run `pnpm pack` here and in `packages/sdk`, then
  depend on both tarballs (`file:` paths) and override `@tangebricks/sdk` to the sdk tarball. Runtime dependencies:
  `@tangebricks/sdk`, `hono` and `zod`.
- **TypeScript sources.** `exports` point at `src/index.ts`; bundle with wrangler or esbuild.
- **Only the middleware.** `@tangebricks/edge-traffic-armor/middleware` has `trafficArmorMiddleware` without the routes. See
  [Using part of a brick](../../docs/using-bricks-outside-the-monorepo.md#using-part-of-a-brick) for what you then check yourself.
- **Mount.** The middleware alone needs no workspace guard; with `key: "user"` put it after your identity middleware.
  The `/armor/*` routes need multi-workspace's `workspaceMiddleware` (and `requireNotSuspended`) in front of them, as
  in audit-trail's README.
- **Migrate.** Apply the files listed under `migrations` in `brick.manifest.json`, in that order, to the D1 database
  bound as `DB`. `0002_px_rate_limits.sql` is the SDK's `PX_RATE_LIMITS_DDL`, so you need no separate migration for
  the limiter's table. With wrangler, rename the copies so they sort in order across bricks (every brick's files start
  at `0001_`).
- **Identity.** The brick authenticates no one. Your identity middleware sets `user` (`{ uid, email? }`), which
  `key: "user"` counts by.
