# Writing a brick

A brick is one package under `bricks/<id>/`: a manifest that says what it provides, Hono routes, D1 migrations and
tests. The assembler (`packages/assembler`) reads the manifest to wire the brick into an app. This guide walks through
`bricks/audit-trail`, a small production-tier brick, and points to the document that owns each rule. It does not repeat
those documents: when the two differ, the linked document and the code are right.

Set up the repository first ([CONTRIBUTING.md](../CONTRIBUTING.md#set-up)).

## The folder

The main files in `bricks/audit-trail` (`git ls-files bricks/audit-trail` lists them all):

| Path | What it is |
| :-- | :-- |
| `brick.manifest.json` | What the brick provides and requires, its migrations, routes, permissions, privacy rules and tier. |
| `package.json` | `@tangebricks/audit-trail`. Its `version` must equal the manifest's. |
| `CHANGELOG.md` | One `## <x.y.z> …` section per version; it must mention the current version. |
| `README.md` | What the brick does, for people. The generated reference page links to it. |
| `LICENSE`, `NOTICE` | Apache-2.0, as every brick. |
| `src/index.ts` | The package entry. It exports everything the manifest names (route factories, capability exports). |
| `src/routes.ts` | `createAuditRoutes()`, a Hono app with the brick's routes. |
| `src/permissions.ts` | The permission table the routes check, the same as the manifest's `permissions`. |
| `migrations/0001_audit_trail.sql`, `0002_capability_rows.sql` | D1 migrations, in order. |
| `test/audit.test.ts` | The behaviour test (`ui.behaviourTest`): the routes against a real D1 in workerd. |
| `test/conformance.workerd.test.ts` | The conformance kit, run against the brick. |
| `tsconfig.build.json` | Builds `dist/` for publishing. `dist/` is ignored by git. |

Copy this layout for a new brick. The folder name is the brick's `id`, and `pnpm-workspace.yaml` already includes
`bricks/*`, so `pnpm install` picks the new package up.

## The manifest

`brick.manifest.json` must satisfy `ManifestSchema` in
[`packages/assembler/src/schemas.ts`](../packages/assembler/src/schemas.ts), a strict schema: an unknown field is an
error. The fields audit-trail uses:

- `manifestVersion: 2`, `kind: "brick"`, `id`, and `version` (exact `x.y.z`, never `0.0.0`).
- `trust: "first-party"`. Every brick in this repository declares it; untrusted bricks must run isolated, which is not
  available yet ([trust and isolation](manifest-review.md#trust--isolation-fields-manifestschema-v2--uc65)).
- `provides` and `requires`: capabilities, optionally versioned (`cap@^1.0.0`). audit-trail provides `audit-logging` and
  requires `workspace-context` ([versioning](manifest-review.md#semantic-versioning-and-capability-ranges-uc82)).
- `migrations`: the SQL files, in the order they run.
- `routePrefixes`: the first path segment of every route (`audit` for `/api/audit/...`).
- `npmDependencies`: exact versions of what the brick's code needs at run time.
- `settings`: options an app sets per brick (audit-trail has none; feature-flags has `allowWorkspaceOverrides`).
- `ui`: `displayName`, `category`, `summary`, `maturity`, `behaviourTest`, and `maturityReason` for any tier below
  production (see [Tiers](#tiers)).
- `workspaceData.tables`, `privacy.tables`: every table with a `workspace_id` column needs a privacy rule (erase and
  export), or conformance fails ([privacy coverage](manifest-review.md#mandatory-privacy--gdpr-coverage-uc92)).
- `permissions`: the permissions the routes check, with their default roles.
- `worker`: the package name, `capabilityExports`, and `routes`, each with the `factory` the package exports, where it is
  mounted (`mountAt`), and the guard in front of it (`guardWith: "workspace-context"` on `guardPaths`).

Fields audit-trail does not need are described in [the manifest review](manifest-review.md): `globalTables` (a table
that is all-tenant by design, with a reason), `secrets` and `bindings`, `triggers.schedules`, `conflicts`,
`permissionExempt` and `httpRoutes` (routes declared one by one; `pnpm routes:schemas` writes their body schemas).
Use only fields the schema defines.

A route in `httpRoutes` can also say what it answers when it succeeds, and then the app's [typed client](typed-client.md) knows
it: `"answers": { "201": { "schema": { ... } }, "204": {} }`, one entry for each success status, with the answer's JSON Schema
or, for no body, nothing. A route with `answers` and no `body` says that it takes no body. Put a field in `required` only when it
is always there, and give one that can be null the type `["string", "null"]`. Refusals are not declared. Nothing at run time
compares an answer with its schema, so test it: `test/support/declared-routes.ts` sends real requests to the routes and fails for
every field, type and status that the manifest has and the answers do not, or the other way round. It does not notice an `enum`
value that never comes, or a wrong `format`. See `bricks/rbac-policy/test/declared-routes.test.ts`.

The `operationId` must be free in every app. A table takes `list_<table>`, `get_<table>`, `create_<table>`, `update_<table>` and
`delete_<table>`, and an app with the same id twice does not assemble, so start a new one with another verb: `read_invoices`.

## Routes

`createAuditRoutes()` returns a Hono app. The rules every route follows, and the gate that checks each:

- **The workspace comes from the verified context, never from the client.** A handler reads
  `c.get("ctx").workspaceId`, which the app's workspace middleware sets from the `x-workspace-id` header after checking
  that the caller is a member. Reading `workspaceId` from the query string or the body, or putting it in a zod schema, is
  refused by `pnpm lint:workspace-id` (`scripts/lint-workspace-id-source.ts`).
- **Every mutating route checks a permission** with `requirePermission` from `@tangebricks/sdk`, before it reads the body
  or writes anything, and returns its refusal (see the `POST /audit/events` handler). A route that cannot check one is
  listed in the manifest's `permissionExempt` with a reason and the guard that protects it instead.
  `pnpm lint:route-permissions` fails a production brick that breaks this, and reports it for the others.
- **Every query on a tenant table is bound to the workspace.** Use `scoped(db, workspaceId)` from `@tangebricks/sdk`,
  or bind `workspace_id = ?` in raw SQL. The tenant-query linter runs inside `pnpm catalog:conformance`
  ([the tenant query rule](manifest-review.md#tenant-queries--isolation-uc63)).
- **Errors have one shape**: `{ "error": { "code": "…", "message": "…" } }` with a 4xx status.

```sh
pnpm lint:workspace-id
pnpm lint:route-permissions
```

## Migrations

Migrations are D1 (SQLite) SQL files under `migrations/`, listed in the manifest. KV and R2 bindings have no
migrations.

- Prefix table names with the brick's own prefix (`audit_events`) so bricks never collide.
- Give every tenant table a `workspace_id` column, unless it is declared in `globalTables` with a reason.
- Add, do not change: a new migration file for each change. A destructive statement (`DROP`, a `NOT NULL` column without
  a default, a narrowed type and the like) fails conformance unless it is the contract half of an expand/contract pair
  ([the migration linter](manifest-review.md#migration-linter--expandcontract-safety-gates-uc84)).
- Never edit a migration that has shipped; a deployed app refuses an edited one.

A brick's tables share the app's one D1 database, so they share its limits: see
[D1 limits and temporary errors](d1-limits.md) for the limits, `withD1Retry` for reads that may meet a temporary D1
error, and why a write is wrapped only when replaying it changes nothing.

## Tests and the conformance kit

The behaviour test runs the routes against a real D1 in workerd (see `test/audit.test.ts`: it applies the migration,
mounts the routes behind `stubWorkspaceContext`, and calls them as two workspaces). Name it in `ui.behaviourTest`; its
assertion count decides the highest tier the brick can reach.

The conformance kit (`@tangebricks/harness/conformance`) checks migrations, tenant isolation, idempotent writes, the
error shape and secret scope in one short file. audit-trail's `test/conformance.workerd.test.ts` is the example to copy;
a check is skipped only with a written reason. What each check proves, and what it does not:
[the brick conformance kit](brick-conformance-kit.md).

`pnpm catalog:conformance` (`scripts/check-manifests.ts`) checks every manifest against its package, source and
migrations: schema, versions and changelog, privacy coverage, migrations, tenant queries and the declared tier.

```sh
pnpm vitest run bricks/audit-trail
pnpm catalog:conformance
```

## The cross-tenant attack suite

`packages/assembler/test/cross-tenant.fuzz.test.ts` assembles one app from every brick that is not quarantined
(`max-compatible`), seeds two workspaces, and attacks every route: the other workspace's id in the header, query and
body, guessed ids in the path, a plain member on admin routes, and no user at all. A new brick is attacked as soon as it
assembles. A violation fails the test unless it is in `packages/assembler/test/attack-suite.known-failures.json`, which
is empty today; fix the route instead of adding an entry. The attack classes and the oracle:
[the attack suite](brick-audit.md#cross-tenant-attack-suite-and-known-failures-registry-story-05).

```sh
pnpm vitest run packages/assembler/test/cross-tenant.fuzz.test.ts
```

## Tiers

`ui.maturity` is `production`, `beta` or `experimental`, and it may not claim more than the evidence shows: a passing
behaviour test with enough assertions, the conformance kit, no fake adapter by default, and every mutating route
checking a permission. A new brick usually starts below production, with a `ui.maturityReason` saying why. The rules
and the blocker codes: [maturity tiers](maturity-tiers.md).

`pnpm catalog:tiers` runs the behaviour and conformance tests, derives each tier and fails when a manifest claims more.
It only checks; CI runs it in the `gates` job.

```sh
pnpm catalog:tiers
```

## Generated pages

Each published brick (production or beta) has a reference page in `docs/bricks/`, generated from its manifest and the
evidence. Do not edit those pages: regenerate them.

```sh
pnpm docs:bricks
pnpm docs:bricks:check
```

`pnpm evidence:refresh` regenerates the catalog, the evidence and these pages in one pass on a clean tree. On a pull
request from a branch of this repository CI runs it and commits the result. Pull requests from forks are skipped, so
from a fork, run `pnpm evidence:refresh` yourself and commit what it writes.

## Import boundaries

A brick imports its own files by relative path and everything else as a package: `@tangebricks/sdk`, node built-ins,
`cloudflare:*`, and packages its own `package.json` declares. It never reaches into another brick's folder. To use
another brick's code, declare the package and import its entry point. `pnpm lint:deps` checks this; the rules and the
listed exceptions are in [import boundaries](import-boundaries.md).

One exception matters when you copy audit-trail's tests: they import multi-workspace's test stubs
(`bricks/multi-workspace/test/support/`), which `.dependency-cruiser.cjs` allows file by file for the bricks listed in
[import boundaries](import-boundaries.md#brick-no-path-into-other-brick-37-files). A new brick's copies are not on that
list, so `pnpm lint:deps` fails them. Either write the small stub your tests need in your brick's own `test/support/`,
or propose the exception in your pull request with its reason; do not add one just to get a change through.

```sh
pnpm lint:deps
```

## Before the pull request

```sh
pnpm check:changed
```

Then follow [CONTRIBUTING.md](../CONTRIBUTING.md#before-you-open-a-pull-request): signed-off commits, and the pull
request template. Add a `CHANGELOG.md` section for the brick's new version, and keep the manifest and `package.json`
versions equal.
