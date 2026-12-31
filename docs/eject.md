# Eject: take your app with you

`tangebricks eject` writes an app as a self-contained folder. The folder builds and deploys with plain `npm` and `wrangler`
and needs nothing from this repository. The code is yours to edit. An app that already runs on Tangebricks can be
ejected and take over its own database: the ejected Worker deploys over the same D1, no migration runs twice and no data
is lost.

To start a new app from a preset without a checkout of this repository, use `npm create @tangebricks` instead: see
[quick-start.md](quick-start.md).

The command was called `projectx` before the rename, and `projectx eject ...` still works the same way.

```sh
pnpm tangebricks eject <blueprint-file | studio-export | preset> --out <dir> [--vendor] [--registry <url>] [--force] [--no-lockfile] [--date YYYY-MM-DD] [--allow-stub-identity]
```

## Two modes: packages from npm, or copies you own

By default the ejected app is an ordinary npm app. Its `package.json` names the published `@tangebricks/*` packages its
generated code imports directly, each at the exact version it was ejected with, and npm installs them (and the
`@tangebricks/*` packages they need) from the registry as built JavaScript. There is no `vendor/` folder. This is the
mode to choose when you want to keep taking Tangebricks releases.

With `--vendor`, eject copies every `@tangebricks/*` package the app's code reaches into `vendor/` as TypeScript source
and points `package.json` at the copies (`file:./vendor/...`). Nothing first-party comes from a registry. This is the
mode to choose when you want to own and edit that code; the copies no longer follow releases.

| | Default (registry) | `--vendor` |
|---|---|---|
| `@tangebricks/*` in `package.json` | the packages the code imports directly, exact versions | every package reached, `file:./vendor/<package>` |
| `vendor/` | none | the reached files of each package, with its README, CHANGELOG, `LICENSE` and `NOTICE` |
| Installed as | built `dist/` JavaScript from npm | the vendored TypeScript, bundled by wrangler |
| Upgrades | raise the versions in `package.json` | eject again and compare |
| Experimental bricks | refused (they are never published) | copied like any other package |

Everything else (the app's own files, third-party pins, the deploy workflow, the hand-over) is the same in both modes.
`--vendor` writes exactly what eject wrote before the default changed.

The input is one of:

- a blueprint JSON file;
- a Studio export: the JSON Studio's export gives for a project (`GET /api/projects/<id>/export`). Eject reads it as the
  blueprint Studio itself assembles and deploys, so the ejected migrations are the ones that ran on the app's database;
- the name of a preset in `presets/` (`reference-ai-saas` reads `presets/reference-ai-saas.blueprint.json`).

Relative paths (the input and `--out`) are read from the folder you ran the command in (pnpm passes it as `INIT_CWD`),
not from the repository root. `--out` must be outside the repository.

### Without a checkout: `@tangebricks/cli` from npm

Eject also runs from an npm install, with no checkout of this repository:

```sh
npm install @tangebricks/cli
npx tangebricks eject my-blueprint.json --out ../my-app
npx tangebricks eject reference-ai-saas --out ../my-app   # a preset by name
```

The published command line carries what eject needs: the list of published `@tangebricks/*` packages at the versions
its release pins, what each of their files imports, the third-party versions they were tested with, and the preset
blueprints (`ai-credits-saas`, `b2b-workspace-app`, `reference-ai-saas`, ...). The app it writes is the app a checkout of
the same release writes in the default mode. `--vendor` needs the packages' TypeScript sources, which the published
command line does not carry, so it is refused there: run it from a checkout.

## What eject gives you

1. The assembled app, as `assemble` writes it, with each generated file's "Do not edit" header replaced by
   `// Ejected from Tangebricks <catalog version> on <date>. This code is yours to edit.`
2. In both modes eject follows every first-party `@tangebricks/*` package the app's code reaches, import by import
   (type-only imports included) from the generated sources, to check it can be ejected and to pin the third-party
   packages it uses. With `--vendor` only, `vendor/<package>/` gets the files reached, with the package's README,
   CHANGELOG, `LICENSE` and `NOTICE` (the repository's own `LICENSE` and `NOTICE` when the package has none). No tests or
   fixtures. Relative links in a copied README that point at files not copied become plain text. Each vendored
   `package.json` keeps only the `exports` whose files were copied, and points its `@tangebricks/*` dependencies at
   `file:../<package>`.
3. `package.json`: the `@tangebricks/*` packages the generated code imports, each at its version in this repository
   (default), or each vendored package as `file:./vendor/<package>` (`--vendor`); and every third-party package at the
   exact version in this repository's `pnpm-lock.yaml`. Dev dependencies: `wrangler`, `typescript` and
   `@cloudflare/workers-types` (and `@types/node` when the code, the packages' included, imports `node:*`), pinned.
   Scripts: `dev`, `build` (`wrangler deploy --dry-run --outdir dist`), `deploy`, `typecheck` and `adopt-database` (the
   hand-over, below). No licence is named for the app itself; that is the owner's choice. The README says where the
   `@tangebricks/*` packages come from: npm, and how to upgrade them (default), or `vendor/`, so the `file:`
   dependencies must not become registry versions (`--vendor`).
4. `package-lock.json`, from `npm install --package-lock-only --ignore-scripts` (it resolves and locks; it installs and
   runs nothing). Install with `npm ci` (the workflow adds `--ignore-scripts`). It is resolved against the npm registry
   in effect (`npm_config_registry`, or npm's own configuration); `--registry <url>` names another registry for that
   resolution only. The address is passed to npm in the environment and never written into the folder: there is no
   `.npmrc`, and only `package-lock.json`'s `resolved` URLs name the registry that was used. `--no-lockfile` skips it
   (nothing is resolved, no network); so does a machine without npm, with a warning. In the default mode, when the
   registry does not have the packages, eject exits 1, says so, and suggests `--vendor` or `--no-lockfile`; the folder
   is left written, without a lockfile.
5. `scripts/adopt-database.mjs` and `scripts/adopt-database.lib.mjs`: the database hand-over (below). The command calls
   the library's `main` unconditionally (a "was I run directly" check fails through symlinks, junctions and substituted
   drives). The library is this repository's `packages/cli/src/adopt-database.ts` with the types removed; it imports only
   Node's own modules.
6. `.github/workflows/deploy.yml`: the app's own deploy workflow (below). An app ejected with `--allow-stub-identity`
   gets a workflow that only fails, saying why.
7. `src/ejected-assets.ts`, when the app has `public/` files: the ejected Worker serves them itself (below). It is wired
   in right after `const app = new Hono();`, so it works for both entry shapes the assembler writes (`export default
   app;` when the app has no cron or queue, `export default { fetch: app.fetch, ... }` when it has).
8. `tsconfig.json` for `npm run typecheck`; `project.json`, kept as a record and marked `ejected`; `LICENSE` and
   `NOTICE` (Apache-2.0, for the Tangebricks code); a `README.md` covering install, `wrangler dev`, deploy, the hand-over,
   the workflow and `/readyz`; a `.gitignore`; a `.gitattributes` that keeps `migrations/*.sql` byte for byte; and
   `.dev.vars.example`, with an empty placeholder for every secret the app's bricks declare and a commented line for
   every other setting the code reads (`PX_ALLOWED_ORIGINS`, `PX_APP_BASE_URL`, ...). No secret or `.env` value is
   copied. `AGENTS.md` is the guide for a coding agent working in the app (its layout, its npm scripts, each brick
   with its version, settings and docs, how to add a table and a route, its MCP server and the rules), written from
   what was assembled; `CLAUDE.md` only imports it.
9. `.tangebricks-eject.json`, the marker: who wrote the folder, and every file it wrote with its sha256.

The same input gives the same files; only the date lines change with `--date`.

## Upgrades

Default mode: the `@tangebricks/*` packages are pinned to exact versions. `npx @tangebricks/cli@latest upgrade` in the
app's folder lists the newer releases, and `--apply` raises the pins, copies the new migrations and registers them
([Upgrading an app](upgrading-an-app.md)). New wiring in `src/` is merged into your code, and your changes stay. A release
that needs more than that is held back, and ejecting the newer release to another folder shows what it would generate.
Commit the lockfile.

`--vendor`: the copies no longer follow releases. To take a newer release, eject it again to another folder and compare
the two yourself; then hand-edit what you want to keep. To move from the default to owning the code, eject again with
`--vendor`.

## Taking over the database of an app deployed with Tangebricks

A database a Tangebricks deploy migrated records each migration it ran in `_projectx_migrations` (its name and sha256).
Wrangler's own table, `d1_migrations` (named by `migrations_table` in the ejected `wrangler.jsonc`), is empty or
missing. Run `wrangler d1 migrations apply` on it as it is and wrangler would run every migration again. The hand-over
closes that gap, once:

```sh
pnpm tangebricks eject studio-export.json --out ../my-app      # the export of the project that runs now
cd ../my-app && npm ci --ignore-scripts
# wrangler.jsonc: database_id = the id of the D1 database the app runs on, database_name = its name
npm run adopt-database -- --remote --dry-run   # what it would record; writes nothing
npm run adopt-database -- --remote             # records the migrations that ran in wrangler's table
npx wrangler d1 migrations list <database> --remote   # nothing pending (or only migrations newer than the app)
npx wrangler secret put <NAME>                 # each secret in .dev.vars.example the app needs
npx wrangler deploy
```

What the hand-over does:

- With `--remote`, it first prints the database's id and checks, with `wrangler d1 list` (a read), that the
  `database_id` in `wrangler.jsonc` is a database of the account under the `database_name` written there. Otherwise it
  refuses with nothing read or written (a copied id of another database is caught here); `--force-database` goes ahead
  anyway.
- It reads `_projectx_migrations` and wrangler's table, and hashes each file in `migrations/`. A migration that ran is
  matched to its file without the leading counter (the same rule the Tangebricks pipeline and `/readyz` use, so a
  migration a later brick renumbered still counts as run).
- It refuses, and writes nothing, when a migration that ran is not in `migrations/` (the folder is older than the
  database: eject again from the release the app was deployed with, or a newer one) or when its sha256 differs from the
  file (the SQL that ran is not the SQL in the folder).
- Your own tables (`src/entities.json`) are judged by their columns instead. If you changed a field in Studio, the text of
  the table's migration differs from what ran, and the database has migrations such as `9004_add_column__notes_body.sql`
  that are not in the folder. When the table has every column it needs, its migration is handed over and those others are
  skipped. When it does not, the script refuses: deploy the change in Studio first.
- A table you removed in Studio may still be in the database. When its own migrations ran there and the table is there (or a
  deploy dropped it), the hand-over goes on, leaves the table and its rows as they are, and names it. If you did not remove
  it, the folder is older than the database: eject again.
- It also refuses when a migration file was renumbered after wrangler recorded it under its old name: wrangler compares
  file names and would run it again. The message says how to fix it (rename the file back, or rename the row).
- Otherwise it creates wrangler's table if missing, with wrangler's own columns, and writes one row per migration that
  ran, under the folder's file name, with the time it ran. It writes only rows that are not there yet, so a second run
  writes nothing. Migrations that never ran stay pending for `wrangler d1 migrations apply`. It changes nothing else.
- `--check` writes nothing and fails while a hand-over is due or a file was renumbered; a database no Tangebricks
  deploy migrated passes otherwise. The deploy workflow runs it on the same database it migrates before applying
  migrations, so a forgotten hand-over stops the deploy instead of running the migrations again.
- `--local` does the same on the database `wrangler dev` uses (no id check). `--database <name or binding>` picks
  another database than the first one in `wrangler.jsonc`.

The app's data stays where it is. Accounts and passwords keep working. A session secret set to a new value (the
Tangebricks deploy generated its own and never shows it) signs everyone out once; they sign in again.

## The deploy workflow

`.github/workflows/deploy.yml` runs on every push to `main` and from the Actions tab; the job runs only on `main`, so a
run started by hand on another branch deploys nothing. It:

1. checks out the repository and sets up Node.js 24 (with npm's cache);
2. installs with `npm ci --ignore-scripts` (no install scripts run; wrangler, workerd and esbuild work without them, and
   `pnpm eject:check` installs the same way), type-checks (`npm run typecheck`) and builds (`npm run build`);
3. stops if `wrangler.jsonc` still has no `database_id`;
4. stops if a hand-over is due (`npm run adopt-database -- --remote --check --database DB`, the database it migrates);
5. applies the migrations (`npx wrangler d1 migrations apply DB --remote`, by binding) and then deploys
   (`npx wrangler deploy`).

The migrations are applied before the new code is deployed, so for a moment the old code runs on the new schema. Write
migrations that only add (new tables, new nullable columns) and remove or rename in a later release, once no deployed
code uses the old shape.

The actions are pinned to the commits of their releases (`actions/checkout` v7.0.1, `actions/setup-node` v7.1.0), with
the version in a comment. It needs two repository secrets: `CLOUDFLARE_API_TOKEN` (a scoped API token that can edit
Workers scripts and D1) and `CLOUDFLARE_ACCOUNT_ID`. Only the three wrangler steps see them; installing and building run
without them. The workflow reads the repository only (`permissions: contents: read`). The Worker's own secrets are set
once with `npx wrangler secret put`; the workflow never handles them. With `--no-lockfile` there is no
`package-lock.json`, so the workflow installs with `npm install --ignore-scripts` and no npm cache, and its comments and
the README say how to switch back to `npm ci`. It is checked offline in this repository (its YAML and its steps); it has
never run on GitHub from here.

## Migrations and readiness

`wrangler.jsonc` names wrangler's migrations table (`"migrations_table": "d1_migrations"`). The generated `/readyz` reads
only the table a Tangebricks deploy fills (`_projectx_migrations`, with each migration's sha256). The ejected `/readyz`
reads whichever of the two tables exist, so a database migrated with `wrangler d1 migrations apply` reports ready, a
database a Tangebricks deploy migrated still has its sha256 compared, and a handed-over database (both tables) is ready
too. Tangebricks-deployed apps are unchanged: only the ejected copy of the query differs. In both, a table of
`src/entities.json` is judged by its columns, not by a sha256: `/readyz` answers 503 while one is missing.

The SQL migration files are copied byte for byte, header included, so they stay identical to what ran on a database that a
Tangebricks deploy migrated, and its recorded sha256 still matches. The "do not edit" in them stays true: a migration that
has run must not change. To change the schema, add a new migration file, and add its name to `MIGRATIONS` in
`src/index.ts`, or `/readyz` will not wait for it.

## What an ejected app does not have, and what it has instead

| On Tangebricks | Ejected |
|---|---|
| The deploy's access-key gate in front of the Worker. | No gate. The app is public, behind its own identity guard; eject refuses the header-trusting `stub` identity for that reason. `/readyz` and `/openapi.json` answer without a key. `POC_ACCESS_KEY` stays an optional secret: the code still reads it where a route opens to the key (the outbox read, in the `x-poc-key` header); unset, those routes are closed to everyone but platform operators. |
| The graph Workflow runner (a Cloudflare Workflow plus a signed trigger route). | Not ejected: the workflows in `src/workflows.json` do not run. The runner lives in the deploy tool and reaches the assembler at run time (through `@tangebricks/runtime`), which cannot be vendored on its own (below). The file is kept as a record. |
| The deploy wrapper serves `public/` with security headers. | `src/ejected-assets.ts` does the same as the app's not-found handler: a GET or HEAD no route answers is looked up in the `ASSETS` binding and served with the same headers (no framing, no sniffing, a same-origin CSP). |
| The deploy binds the database, the Workers AI binding, `PX_ENVIRONMENT` and `PX_APP_BASE_URL`, and stores the secrets. | `wrangler.jsonc` declares the bindings (`DB` with `database_id` to fill in, `ASSETS`, `AI`, the cron trigger). Set `PX_APP_BASE_URL` (the public origin, for links in emails) and `PX_ENVIRONMENT` (`production` for the live app) under `vars`, and each secret in `.dev.vars.example` with `npx wrangler secret put`. The README lists them. |
| Studio asks before the timed jobs of a live app run for the first time (0.7). | Nobody asks: the jobs run from the first `wrangler deploy`, without making up for missed times. If Studio deployed the app with 0.6 or older, [read what each does first](upgrading-an-app.md#timed-jobs-in-an-app-that-studio-deployed). |
| Upgrades from new Tangebricks releases. | Default: raise the `@tangebricks/*` versions in `package.json` (above). `--vendor`: none; the vendored packages no longer follow releases. Eject the newer release to another folder and compare. |

Workers AI calls made by an ejected app are billed to the owner's account like any other. The llm-gateway caps the
blueprint set (daily call and spend caps, max tokens) are baked into `src/index.ts` and keep working.

Real apps with sign-up belong on Workers Paid: password hashing (scrypt) takes more CPU per sign-up and sign-in than the
free plan's limit allows under load.

## Bricks that cannot be ejected yet

Bricks that import `@tangebricks/assembler` at run time (`webhook-gateway` and `integration-connections` directly,
`identity-federation` through `@tangebricks/runtime`) used to be refused here: the assembler's source imported files of
`packages/deploy` by relative path. Since story 4.2 the migration lint and the static-assets rules live in the assembler,
so eject plans these bricks: by default npm installs the published assembler with them, and `--vendor` copies it (its
sources and the generated catalog among them). `pnpm eject:check` installs, type-checks and builds the
`stripe-discord-ops` preset (webhook-gateway and integration-connections) from a registry.

In the default mode, a package that is not published is refused by name: experimental bricks and repository-only
packages are never on the publish list (`packages/cli/src/publish-list.ts`). Eject with `--vendor` to copy it instead.

A brick that runs isolated (`isolation: "dispatch"` in its manifest) is refused too, by name. Tangebricks builds and
deploys such a brick as a Worker of its own beside the app, bound to it as a service; eject writes only the app's
Worker, so the ejected folder would bind to a Worker it does not have. No brick in the catalog runs isolated today.

## Refusals

- An output folder inside the repository, the repository itself, or a folder above it.
- A non-empty output folder, unless `--force` is passed. Even then, `--force` replaces only an earlier eject:
  - it refuses a folder with a `.git` folder;
  - it refuses a missing or invalid marker (not JSON, no file list, or a listed path that is absolute, has `..` or a
    drive letter);
  - it refuses, and lists, any file the marker does not list or whose sha256 changed since (a `.dev.vars` counts: move it
    away first).
  Only then does it remove the files it wrote. `node_modules/`, `dist/` and `.wrangler/` (install output, build output and
  local state) are left as they are. Every path is checked before anything is removed or written.
- A blueprint that does not assemble (an unknown brick, a bad setting): the assembler's errors are printed.
- The `stub` identity, which trusts a request header: an ejected app has no access-key gate in front of it.
  `--allow-stub-identity` ejects it anyway, for a local experiment.
- A brick that cannot be ejected yet (above). The error names the brick and the import chain, or that it runs isolated.
- Default mode: a package the app needs that is not published (an experimental brick, say). The error names it and
  suggests `--vendor`; nothing is written.
- Default mode, with the lockfile: a registry that does not have the packages (exit 1, above).
- The self-check. Before writing, and again on the written folder, eject fails if:
  - any `package.json` still has a `workspace:` dependency;
  - a `file:` dependency points outside the folder or outside `vendor/`;
  - a relative import climbs out of the folder;
  - default mode: a `@tangebricks/*` dependency is not one exact version, or a file is under `vendor/`;
  - `--vendor`: a `@tangebricks/*` import does not resolve to a vendored package's exports;
  - a third-party import is undeclared or not pinned to one exact version;
  - a generated "Do not edit" header is left (migrations excepted);
  - a file names the repository's location or this machine's home folder. Every spelling counts, compared without case:
    as written, with forward slashes, JSON-escaped, URL-encoded, or as a `file://` URL.

## The CI check

`pnpm eject:check` (the `eject` job in `.github/workflows/ci.yml`) works in new folders outside the repository and
deploys nothing. It first packs every package on the publish list and publishes it to a local Verdaccio (the same path as
`pnpm registry:check`: `@tangebricks/*` only from what was published there, every other package proxied to npmjs;
nothing goes to the real npm registry). Then it runs these ejects:

1. The reference preset, default mode, with `--registry`'s environment pointing at the local registry. No file but
   `package-lock.json` may name that registry, and there must be no `.npmrc`.
2. The `stripe-discord-ops` preset (webhook-gateway, integration-connections), default mode, with its `core-auth` brick
   as the identity (the preset names none, and eject refuses the `stub` identity): installed from the local registry,
   type-checked and built with wrangler.
3. `@tangebricks/cli` installed from the local registry into a new folder, with no checkout around it: its own
   `tangebricks eject` writes a hand-written blueprint with two tables and the `reference-ai-saas` preset by name. Each app
   installs with `npm ci`, type-checks under its strict `tsconfig.json`, builds with wrangler and passes the same
   registry-address and folder checks as run 1.
4. The reference preset with `--vendor`, installed from public packages only.

Every npm and npx child uses a throwaway cache inside the run's folder, removed at the end, so the check never grows
your own npm cache. `--out <empty folder>` runs it there instead of a temp folder; each app folder is deleted once its
run has passed unless `--keep` is given (a failed run's folder is left for inspection).

For each of the two reference apps it:

1. writes its `package-lock.json` and installs with `npm ci --ignore-scripts`, as the deploy workflow does;
2. runs `npm run typecheck`, which must pass;
3. runs `npx wrangler deploy --dry-run --outdir dist`;
4. runs `npx wrangler d1 migrations apply --local`;
5. runs the built Worker on that local D1 with the folder's own Miniflare;
6. serves the landing page through the ejected asset handler;
7. migrates a fresh local D1 the way a Tangebricks deploy does (every migration, its sha256 in `_projectx_migrations`, one
   of them under an older counter, and a row of data) and hands it over with the folder's own script and wrangler.

It fails if:

- default mode: the folder has a `vendor/` folder; any installed `@tangebricks/*` package is a link, not a real copy under
  `node_modules`, is not on the publish list, is installed twice, or has entry points on TypeScript source; one the app
  names is not installed; or wrangler bundles a `@tangebricks` file that is not `node_modules/@tangebricks/<name>/dist/`;
- `--vendor`: any installed `@tangebricks/*` package, at any depth of `node_modules`, is not the folder's own `vendor/`
  copy, or wrangler reads a `@tangebricks` file from `node_modules`;
- any installed package resolves into the repository;
- wrangler's build metafile shows a file read from outside the folder;
- `/readyz` does not answer 503 before the migrations and 200 after them;
- `GET /` does not answer 200 with the security headers, or a path with no file does not answer 404;
- on the Tangebricks-migrated database: wrangler does not first list every migration as pending; the hand-over check
  passes before the hand-over; the dry run writes anything; the hand-over does not record every migration; a second run
  writes anything; `wrangler d1 migrations list` or `apply` then finds anything to apply; the data row is gone;
  `/readyz` is not 200; or a hand-over over a migration whose recorded sha256 differs is not refused with nothing
  written.

## The live drill

`--eject-check` of `scripts/live-studio-deploy.ts` runs the whole path on the owner's test account, with
`px-tangebricks-test-<suffix>-*` resources only, ledgered and torn down:

```sh
node --env-file=<path-outside-repo>/.env scripts/live-studio-deploy.ts --state-dir <path-outside-repo>/studio-state --blueprint reference-ai-saas --eject-check
```

1. The reference app is deployed to preview through Studio (llm-gateway with `dailyCallCap` 0, checked in the deployed
   build). A user signs up and creates a workspace.
2. The project is exported from Studio and ejected with `--vendor` (the packages are not on the public npm registry
   yet) to a temporary folder outside the repository; its migrations must be
   byte for byte the ones the preview deploy ran. `npm ci --ignore-scripts` installs it.
3. Its `wrangler.jsonc` is pointed at the preview's D1. Wrangler first lists every migration as pending and the hand-over
   check fails; the hand-over records the migrations; a second run writes nothing; the check passes; wrangler lists
   nothing pending.
4. The ejected Worker (`px-tangebricks-test-<suffix>-ejected`) is deployed with the folder's own `wrangler deploy
   --secrets-file`, with a generated value for each required secret, on the same D1.
5. On the ejected Worker: `/readyz` answers 200, the landing page is served, the earlier user signs in and their
   workspace is listed, and a new user signs up and creates a workspace that the Tangebricks deploy also sees.
   `wrangler d1 migrations list` and `apply` find nothing to apply, and both migration tables list each migration once.
6. Everything is torn down from the ledger.

Wrangler reaches Cloudflare only through a local proxy into the run's guard (`scripts/lib/wrangler-proxy.ts`): it holds
a one-run proxy token, never the API token, and can write only this run's own resources. npm and wrangler get only an
allowlisted environment (PATH, HOME, USERPROFILE, SystemRoot, TEMP, TMP, APPDATA, LOCALAPPDATA, plus the proxy's
settings): nothing else from the env file reaches them. No model call, no payment, no
R2; one D1 database. The evidence is `evidence/deployed/studio-eject-drill-result.json` and its calls file, with the
account id and the workers.dev subdomain redacted.
