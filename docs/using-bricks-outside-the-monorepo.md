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
    "hono": "4.13.28"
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
`runtime`, `core-nodes` and `gateway-adapters`): 45 packages today. Experimental bricks, the apps, and the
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
npmjs) in dependency order, and in folders outside the repository installs four apps with plain `npm install`:

- a small Worker on sdk, telemetry and credit-wallet, type-checked with `tsc --strict` (the installed `.d.ts` files
  included), built with `wrangler deploy --dry-run` and run locally on a D1 migrated with the migrations the installed
  credit-wallet ships. With `--live` (the owner's test account) the same Worker is deployed to a workers.dev preview
  behind a random bearer secret, checked and torn down (`evidence/deployed/registry-tracer-result.json`);
- an app importing every export subpath of every listed package, type-checked with `tsc --strict`, where
  `npx tangebricks --help` from the installed cli exits 0;
- the app the assembler makes from every production-tier brick, type-checked with `tsc --strict` and built with
  `wrangler deploy --dry-run`;
- an app with the two examples of [Using part of a brick](#using-part-of-a-brick), which imports bricks by sub-path only:
  type-checked with `tsc --strict` and built once per example. No route file is in either build, and no Hono in the ledger's.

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

## Using part of a brick

Four bricks have a part you can import without the rest. The import is the package name and the part:

| Import | What it exports | Without |
|---|---|---|
| `@tangebricks/credit-wallet/service` | `createWallet`, `walletCharger` and their types: the ledger | the routes, setting and listing prices, balance import and workflow nodes |
| `@tangebricks/multi-workspace/middleware` | `workspaceMiddleware`, `requireNotSuspended`, `requireWorkspaceId`, `getRequestContext`, `isAdminOrOwner` and their types | the workspace, invite and member routes |
| `@tangebricks/audit-trail/service` | `AuditTrailService` and its types: record, list and export events | the routes, the middleware and the recorder other bricks use |
| `@tangebricks/edge-traffic-armor/middleware` | `trafficArmorMiddleware` and its types | the routes for IP rules and incidents |

- They are the same functions as in the main import, which stays as it is. You can use both in one app.
- The names are stable: taking one away, or a name out of one, is a breaking change and needs a new major version of the brick.
- A part imports no route module and no Hono at run time. `workspaceMiddleware` and `trafficArmorMiddleware` are Hono middleware, so your
  app brings Hono itself.
- TypeScript finds them with `"moduleResolution": "bundler"`, `"node16"` or `"nodenext"`.
- `@tangebricks/integration-connections/client` is a browser client, not a part in this sense. Other bricks have the main import
  only. If you need a part of one, open an issue and say what for.

### Example: the wallet's ledger only

An app that charges for work in a queue consumer needs no wallet routes:

```ts
// src/wallet-ledger.ts
import { createWallet, walletCharger } from "@tangebricks/credit-wallet/service";
import type { D1Like } from "@tangebricks/sdk";

// Amounts are whole thousandths of a credit: 1000 is one credit.

/** Call it when your app makes a workspace: the wallet starts with 10 credits. A second call changes nothing. */
export async function openWallet(db: D1Like, workspaceId: string): Promise<void> {
  await createWallet(db, undefined).openWallet(workspaceId, 10_000);
}

/**
 * Called by your queue consumer when a render is finished. The message names only the job. Whose credits to take comes
 * from your own row, written when a member you had checked started the job.
 */
export async function chargeRender(db: D1Like, jobId: string): Promise<"charged" | "no_job" | "no_credits"> {
  const job = await db.prepare("SELECT workspace_id, user_id FROM render_jobs WHERE id = ?").bind(jobId).first<{ workspace_id: string; user_id: string }>();
  if (!job) return "no_job";
  // The key makes a retried message take the credits once.
  const result = await walletCharger.debit(db, job.workspace_id, 1_500, `render:${jobId}`, "Render", job.user_id);
  if (result.ok) return "charged";
  if (result.code === "INSUFFICIENT_CREDITS") return "no_credits";
  throw new Error(`render ${jobId} was not charged: ${result.code}`);
}
```

### Example: the workspace middleware only

An app with its own pages for workspaces and members still wants the check in front of its own routes:

```ts
// src/workspace-guard.ts
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { requireNotSuspended, requireWorkspaceId, workspaceMiddleware } from "@tangebricks/multi-workspace/middleware";
import type { WorkspaceEnv } from "@tangebricks/multi-workspace/middleware";

/** `identity` is yours: it verifies the session or token and sets `user` to `{ uid }`. */
export function createApp(identity: MiddlewareHandler<WorkspaceEnv>): Hono<WorkspaceEnv> {
  const app = new Hono<WorkspaceEnv>();
  // The order matters: who is calling, then whether they are a member, then whether the workspace may work.
  app.use("/v1/notes", identity, workspaceMiddleware, requireNotSuspended);

  app.get("/v1/notes", async (c) => {
    const workspace = requireWorkspaceId(c);
    if ("failure" in workspace) return workspace.failure;
    const { results } = await c.env.DB.prepare("SELECT id, text FROM notes WHERE workspace_id = ? ORDER BY id")
      .bind(workspace.workspaceId)
      .all<{ id: string; text: string }>();
    return c.json({ notes: results });
  });
  return app;
}
```

You write the rows the check reads: `mw_workspaces` (`id`, `name`, `owner_id`, `suspended`) and `mw_members` (`workspace_id`, `user_id`,
`role`: `owner`, `admin` or `member`). Whoever can write `mw_members` decides who gets in: see "Members" below.

### What you now do yourself

The routes you leave out also hold checks. With a part, they are yours:

- **The workspace.** The ledger and the audit service believe the workspace id you pass. Take it from `requireWorkspaceId(c)`
  behind `workspaceMiddleware`, or from a row of your own as above. Never take it from a query, a body or a queue message that a
  caller can write.
- **Who may do it.** `createWallet`, `walletCharger` and `AuditTrailService` check no role and no suspension. By default the routes let
  every member spend and read the audit log, and only owners and admins transfer credits or read the whole credit history. For your
  own routes, `requirePermission` from `@tangebricks/sdk` also counts custom roles; `isAdminOrOwner` looks at the workspace role only.
- **API keys.** `workspaceMiddleware` lets an API key in with the key's role. The routes refuse every key for transfers and for
  managing workspaces, members and invites. Do the same with `refuseApiKeyCaller(c)` from `@tangebricks/sdk`.
- **Idempotency keys.** Do not pass a key from a caller to the ledger as it is. Put a prefix of your own in front, as `render:` above.
  Keys that start with `order:` or `plan-credits:` belong to payments: the routes refuse them, the ledger does not. A caller who takes
  one can stop a paid order from being credited, or make a workspace count as one that has paid.
- **Retries by another person.** A key answers whoever sends it again with the same amount: they get `ok` with `duplicate: true`, and
  nothing is taken. When the key comes from a caller, use `deduct` or `transfer` of `createWallet` with `onlyOwnRetry: true`, as the routes
  do. `walletCharger` has no such option: give it only keys your app makes, or put the verified user's id in the key.
- **Prices.** `walletCharger.chargeAction` needs a price: pass `defaultCosts`, or set prices with `setActionCost` from the main import.
- **Orders.** `getOrder` and `confirmOrder` find an order by its id alone, whatever its workspace. Call `getOrder` first, compare its
  `userId` with your verified caller, and answer 404 when it differs. Only then call `confirmOrder`.
- **Audit events.** `record` stores what you give it. Take `workspaceId`, `actorId`, `actorType` and `actorEmail` from the verified caller
  and never spread a request body into it, or a member can write events in another person's name. Choose the `action` in your code:
  the route refuses the reserved names (`platform.*`, `audit.*`, `mcp.*`), the service does not.
- **Members.** If you write routes that change members, the caller's role alone is not enough. Keep the brick's rules: an
  invite is for the caller's own role or a lower one, a caller changes or removes only people below their own role and gives them only
  roles below it, and the last owner stays. They are under
  [Routes](../bricks/multi-workspace/README.md#routes) in the brick's README. Or mount `createWorkspaceRoutes` from the main import.
- **IP rules.** `trafficArmorMiddleware` reads the rules of the `workspace` variable, so mount it after `workspaceMiddleware`.
  Before it, or without it, only the rate limit works.

### What a part cannot do yet

- **Tables.** Each brick's migrations still create all of its tables. The ledger alone also gets the tables for orders and
  prices, and the middleware alone the one for invites. Apply all of the brick's migrations, now and after an update: the parts
  are tested only with all of them.
- **Size.** A part is smaller than its brick by what it leaves out (24 to 55 KB minified, 9 to 18 KB with gzip). The rest is
  mostly zod, about 450 KB minified, which comes with `@tangebricks/sdk` and stays in the bundle.
- **Install.** npm still installs the whole package, with Hono and zod.

## The proof

`fixtures/external-app/` is a project that does all of the above with a stub identity (and oidc-verify on one path).
`test/external-app.node.test.ts` packs the eight packages, copies the fixture to a temp directory outside the repo,
installs the tarballs with `pnpm install --ignore-workspace`, bundles the entry with esbuild, runs it in workerd
through Miniflare with a D1 binding, applies the shipped migrations, and checks that one user's wallet and audit log
work, that a user in another workspace cannot see them, that the rate limits count, that armor's user-keyed bucket
answers 429 per user and logs an incident, that a suspended workspace cannot spend, that oidc-verify sets the user
from an HS256 token, that emailed invites, the member list, role changes and rename work, that rbac-policy answers
behind the guard, and that platform-admin refuses a non-operator. It also typechecks the fixture against what it installed. It runs in CI with the node test project.
