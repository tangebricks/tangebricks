# Using bricks outside the monorepo

A project that is not part of this repository can install bricks, mount their routers on its own Hono app, and run
their migrations on its own D1 database. No assembler, Studio or generated code is involved. Eight packages support
this today:

| Package | What it gives you | README |
|---|---|---|
| `@tangebricks/sdk` | Tenant-scoped queries, `applyMigration`, shared types. Every brick depends on it. | [packages/sdk](../packages/sdk/README.md#using-outside-the-monorepo) |
| `@tangebricks/multi-workspace` | Workspaces, memberships, invites, and `workspaceMiddleware`, the guard the other bricks sit behind. | [bricks/multi-workspace](../bricks/multi-workspace/README.md#using-outside-the-monorepo) |
| `@tangebricks/credit-wallet` | Per-workspace credit ledger and payment routes. | [bricks/credit-wallet](../bricks/credit-wallet/README.md#using-outside-the-monorepo) |
| `@tangebricks/audit-trail` | Per-workspace audit log and CSV export. | [bricks/audit-trail](../bricks/audit-trail/README.md#using-outside-the-monorepo) |
| `@tangebricks/edge-traffic-armor` | A rate-limit and IP-rule middleware for any route, with a log of refused requests. | [bricks/edge-traffic-armor](../bricks/edge-traffic-armor/README.md#using-outside-the-monorepo) |
| `@tangebricks/oidc-verify` | Bearer-token verification for any OIDC provider (JWKS or HS256), setting `user` with id and email. | [bricks/oidc-verify](../bricks/oidc-verify/README.md#using-outside-the-monorepo) |
| `@tangebricks/rbac-policy` | Custom roles and permissions inside a workspace, and `requirePermission`. | [bricks/rbac-policy](../bricks/rbac-policy/README.md#using-outside-the-monorepo) |
| `@tangebricks/platform-admin` | Operator routes across workspaces: credit grants, suspension, flag overrides, user approvals. | [bricks/platform-admin](../bricks/platform-admin/README.md#using-outside-the-monorepo) |

An app that already has its own workspace tables can keep them: see [Adopting existing tables](adopting-existing-tables.md).
An app already in production can move onto bricks one route group at a time: see
[Migrating an existing app](migrating-an-existing-app.md).

## 1. Pack and install

Nothing is published to the public npm registry yet; the packages stay `"private": true` in this repository and keep their
`@tangebricks/*` names. In this repo:

```sh
pnpm --dir packages/sdk pack --pack-destination /path/to/my-app/vendor
pnpm --dir bricks/multi-workspace pack --pack-destination /path/to/my-app/vendor
pnpm --dir bricks/credit-wallet pack --pack-destination /path/to/my-app/vendor
pnpm --dir bricks/audit-trail pack --pack-destination /path/to/my-app/vendor
pnpm --dir bricks/edge-traffic-armor pack --pack-destination /path/to/my-app/vendor
pnpm --dir bricks/oidc-verify pack --pack-destination /path/to/my-app/vendor
pnpm --dir bricks/rbac-policy pack --pack-destination /path/to/my-app/vendor
pnpm --dir bricks/platform-admin pack --pack-destination /path/to/my-app/vendor
```

Each brick's tarball holds `dist/` (built by pack), `src/`, `migrations/` (none for oidc-verify, which owns no tables),
`brick.manifest.json`, the README, CHANGELOG, `LICENSE` and `NOTICE`. The `@tangebricks/sdk` tarball holds `dist/`,
`src/`, the README, CHANGELOG, `LICENSE` and `NOTICE`: no migrations and no manifest (see
[Built tarballs](#built-tarballs-from-a-registry)). Every tarball's `package.json` has its `workspace:*` dependencies
rewritten to versions by pack. All eight are Apache-2.0.
In your project:

```json
{
  "dependencies": {
    "@tangebricks/sdk": "file:./vendor/poc-sdk-0.0.0.tgz",
    "@tangebricks/multi-workspace": "file:./vendor/poc-multi-workspace-1.1.0.tgz",
    "@tangebricks/credit-wallet": "file:./vendor/poc-credit-wallet-1.0.0.tgz",
    "@tangebricks/audit-trail": "file:./vendor/poc-audit-trail-1.0.0.tgz",
    "@tangebricks/edge-traffic-armor": "file:./vendor/poc-edge-traffic-armor-1.1.0.tgz",
    "@tangebricks/oidc-verify": "file:./vendor/poc-oidc-verify-2.1.0.tgz",
    "hono": "4.13.20"
  },
  "pnpm": { "overrides": { "@tangebricks/sdk": "file:./vendor/poc-sdk-0.0.0.tgz" } }
}
```

The override matters: each brick depends on `@tangebricks/sdk` by version, and that version exists only as your tarball. With
npm, use the top-level `"overrides"` field instead. Use the same `hono` version as the bricks so there is one copy.

## 2. Bundle

Every packed package's `exports` point at built JavaScript and `.d.ts` files in `dist/`, so wrangler, esbuild and Node
read plain JavaScript from `node_modules`; nothing has to be compiled from TypeScript first.

### Built tarballs from a registry

Every package on the publish list is built when packed. The list is computed by `packages/cli/src/publish-list.ts`: every
production- and beta-tier brick (`evidence/brick-tiers.json`), `@tangebricks/sdk`, `@tangebricks/telemetry`,
`@tangebricks/cli`, `@tangebricks/mcp-server` and `@tangebricks/create` (`npm create @tangebricks`, see
[quick-start.md](quick-start.md)), and the packages those need at run time (`@tangebricks/assembler`, `blueprint`,
`runtime`, `core-nodes` and `gateway-adapters`): 44 packages today. Experimental bricks, the apps, and the
`deploy`, `harness` and `integrations` packages are never on it, and a listed package that depends on one of them fails
the check, naming both.

`pnpm pack` runs each one's `prepack` (`pnpm run build`: `tsc -p tsconfig.build.json`, JavaScript and `.d.ts` in
`dist/`), and the tarball's `exports` (every subpath), `types` and, for the cli, `bin` point at `dist/` (the
`publishConfig` fields, which pnpm applies on pack). In this repository their `exports` still point at their TypeScript
sources and they stay `"private": true`, so the workspace, the tests and the root `tsc` read the sources. `src/` ships in
the tarball too, for reading; only the cli reads from it (the eject's database hand-over script is generated from
`src/adopt-database.ts`).

`pnpm registry:check` (the `registry` job in CI) proves they install from a registry: it packs every listed package and
checks each tarball (every export subpath and bin is built output under `dist/` with its `.d.ts`; no test folders or
files, fixtures, source maps, `.env` files or token-shaped strings; `publishConfig.access` public, repository, the
Apache-2.0 licence, README, LICENSE and NOTICE), publishes a copy with `"private": false` (the only change) to a local
Verdaccio in a temp folder (`@tangebricks/*` served only from what is published there, everything else proxied to
npmjs) in dependency order, and in folders outside the repository installs three apps with plain `npm install`:

- a small Worker on sdk, telemetry and credit-wallet, type-checked with `tsc --strict` (the installed `.d.ts` files
  included), built with `wrangler deploy --dry-run` and run locally on a D1 migrated with the migrations the installed
  credit-wallet ships. With `--live` (the owner's test account) the same Worker is deployed to a workers.dev preview
  behind a random bearer secret, checked and torn down (`evidence/deployed/registry-tracer-result.json`);
- an app importing every export subpath of every listed package, type-checked with `tsc --strict`, where
  `npx tangebricks --help` from the installed cli exits 0;
- the app the assembler makes from every production-tier brick, type-checked with `tsc --strict` and built with
  `wrangler deploy --dry-run`.

Every `@tangebricks` file wrangler bundles must be under `node_modules/@tangebricks/<name>/dist/`. The cli installs and
runs, but `tangebricks eject` still needs a checkout of this repository (it assembles the blueprint there; by default the
ejected app then installs these published packages, and `--vendor` copies their sources instead).

`pnpm release -- <version> --publish-dry-run` runs the same pack, checks and publish against a throwaway local registry
and writes, commits and tags nothing. Nothing is published to the public npm registry.

## 3. Mount

```ts
import { Hono } from "hono";
import { createWorkspaceRoutes, requireNotSuspended, workspaceMiddleware } from "@tangebricks/multi-workspace";
import { createWalletRoutes } from "@tangebricks/credit-wallet";
import { createAuditRoutes } from "@tangebricks/audit-trail";
import { trafficArmorMiddleware } from "@tangebricks/edge-traffic-armor";
import { rateLimit } from "@tangebricks/sdk";

const app = new Hono();
app.use("*", identity); // yours: verifies the caller and sets c.set("user", { uid, email? })
for (const path of ["/wallet", "/wallet/*", "/payments/create-order", "/audit", "/audit/*"]) {
  app.use(`/v1${path}`, workspaceMiddleware);
  app.use(`/v1${path}`, requireNotSuspended); // refuses a suspended workspace (403 WORKSPACE_SUSPENDED)
}
// credit-wallet's manifest `rateLimits`, with the SDK's D1 limiter
app.on("POST", "/v1/wallet/deduct", rateLimit({ bucket: "wallet-deduct", limit: 60, windowSeconds: 60, key: "workspace" }));
app.on("POST", "/v1/payments/create-order", rateLimit({ bucket: "wallet-create-order", limit: 60, windowSeconds: 60, key: "workspace" }));
app.on("POST", "/v1/payments/verify", rateLimit({ bucket: "wallet-verify", limit: 60, windowSeconds: 60, key: "ip" }));
// edge-traffic-armor on one of your own paths: its own bucket, counted per signed-in user, refusals logged as incidents
app.use("/v1/search", trafficArmorMiddleware({ enforceIpRules: false, rateLimit: { bucket: "search", limit: 30, windowSeconds: 60, key: "user" } }));
app.route("/v1", createWorkspaceRoutes());
app.route("/v1", createWalletRoutes({ gateway: yourPaymentGateway }));
app.route("/v1", createAuditRoutes());
export default app;
```

No casts are needed: `fixtures/external-app/src/index.ts` mounts the bricks the same way, and the test typechecks it
against the installed packages.

- **Guarded paths.** They are the ones each brick's manifest lists under `worker.routes[].guardPaths`. The manifests
  write them with the assembler's `/api` prefix (`/api/wallet`, `/api/audit/*`); swap in your own prefix (`/v1`
  here, your choice).
- **Suspension.** multi-workspace's manifest names `requireNotSuspended` as its guard's `suspension`. The assembler
  mounts it right after `workspaceMiddleware` on every guarded path; do the same, or a suspended workspace can still
  spend credits.
- **Rate limits.** credit-wallet's manifest lists `rateLimits` (method, path, bucket, limit, window, key). Mount each
  with `rateLimit` from `@tangebricks/sdk`, prefix swapped in as above, before the routes. `/payments/verify` sits outside the
  workspace guard, so its IP limit is the only thing in front of it. The limiter counts in a `px_rate_limits` table:
  add a migration with the SDK's `PX_RATE_LIMITS_DDL`. Without the table the limiter logs an error and lets requests
  through.
- **edge-traffic-armor.** `trafficArmorMiddleware(options)` takes `enforceIpRules` (default on; it checks the
  verified workspace's IP rules, so turn it off on a path with no workspace guard) and `rateLimit`:
  `{ limit, windowSeconds, bucket?, key? }`. `bucket` (default `armor`) names the counter, so mounting the middleware
  on several paths with different buckets keeps separate counts, and `PX_RATE_LIMITS` overrides by bucket. `key` is
  `ip` (default), `workspace` or `user` (the `user` variable's `uid` or `id`); `workspace` and `user` fall back to the
  IP. Past the limit it answers 429 `RATE_LIMITED` and adds a `rate_limit` row to `arm_blocked_requests`; if D1 fails
  it lets the request through. Its `/armor/*` routes need the workspace guard like the other bricks' routes.

## 4. Migrate

Each brick lists its migration files, in order, under `migrations` in `brick.manifest.json`. Apply multi-workspace's
first, then the bricks that require `workspace-context`, then the `px_rate_limits` table, to the D1 database bound as
`DB`. edge-traffic-armor ships that table as its own `0002_px_rate_limits.sql` (the same `CREATE TABLE IF NOT
EXISTS`), so with armor installed the separate step is a no-op.

- **With wrangler.** Copy the files into your migrations folder, but rename them in that order. Wrangler applies a
  folder in filename order, and the bricks' own names (`0001_credit_wallet.sql`, `0001_audit_trail.sql`, ...) neither
  sort in manifest order nor are unique across bricks, so a flat copy can reorder them or overwrite one with another.
  For example: `0001_multi_workspace__0001_multi_workspace.sql`, `0002_credit_wallet__0001_credit_wallet.sql`,
  `0003_credit_wallet__0002_workspace_scoped_idempotency.sql`, `0004_audit_trail__0001_audit_trail.sql`,
  `0005_px_rate_limits.sql`.
- **With `applyMigration(db, sql)` from `@tangebricks/sdk`.** Call it from your bundled worker code (an admin route or a
  setup step), or from a plain Node script: the installed `@tangebricks/sdk` exports built JavaScript from `dist/`.

## 5. Identity

No brick authenticates anyone on its own. Your app verifies the caller (session, JWT, API key) and sets `user` on the
Hono context before any brick route runs, or mounts oidc-verify's `createOidcMiddleware({ issuer, audience, jwksUri,
algorithms })` to do it from a bearer token. `workspaceMiddleware` then resolves the workspace from the
`x-workspace-id` header and refuses callers who are not members. Emailed invites trust `user.email`, so set it only from
a verified source.

## The proof

`fixtures/external-app/` is a project that does all of the above with a stub identity (and oidc-verify on one path).
`test/external-app.node.test.ts` packs the eight packages, copies the fixture to a temp directory outside the repo,
installs the tarballs with `pnpm install --ignore-workspace`, bundles the entry with esbuild, runs it in workerd
through Miniflare with a D1 binding, applies the shipped migrations, and checks that one user's wallet and audit log
work, that a user in another workspace cannot see them, that the rate limits count, that armor's user-keyed bucket
answers 429 per user and logs an incident, that a suspended workspace cannot spend, that oidc-verify sets the user
from an HS256 token, that emailed invites, the member list, role changes and rename work, that rbac-policy answers
behind the guard, and that platform-admin refuses a non-operator. It also typechecks the fixture against what it installed. It runs in CI with the node test project.
