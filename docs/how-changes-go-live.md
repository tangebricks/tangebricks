# How changes go live

There are two ways an app is built, and each has its own path from a change to the deployed app:

- [An app made with `npm create` (or ejected)](#an-app-made-with-npm-create-or-ejected): its code is yours. You edit it,
  run it, and deploy it with wrangler.
- [An app built in Studio or over MCP](#an-app-built-in-studio-or-over-mcp): the blueprint is the source. An agent
  proposes changes, a person accepts them and approves deploys, and Studio deploys to preview, then production.

Both deploy into your own Cloudflare account. There is no hosted service.

## An app made with `npm create` (or ejected)

This is an ordinary Cloudflare Workers project: `src/` (a Hono app), `migrations/` (D1), `wrangler.jsonc`, and `public/` (the landing page) in `reference-ai-saas`.
See the [quick start](quick-start.md) to make one, and [eject.md](eject.md) for what eject writes.

### 1. Edit and run locally

Edit the code in `src/`, then:

```sh
npm run dev
```

It applies the migrations to a local D1 database, then starts `wrangler dev --local` on <http://localhost:8787>.
`npm run typecheck` type-checks the app, and `npm run build` bundles it into `dist/` without deploying.

### 2. Change the database with a new migration

Add a new file to `migrations/`, numbered after the last one. Never edit a migration that has already run.

- Add its file name to `MIGRATIONS` in `src/index.ts` too. `/readyz` answers 200 only once every migration listed there
  has run, so it then waits for the new one.
- Write migrations that only add: new tables, new nullable columns. Remove or rename in a later release, once no
  deployed code uses the old shape. The migrations are applied before the new code is deployed, so for a moment the
  old code runs on the new schema.

### 3. Deploy to staging, check it, then deploy production

An app made with `npm create` has two environments in `wrangler.jsonc`, each with its own Worker, D1 database and
secrets:

| Environment | Worker and D1 database | Deployed by |
|-------------|------------------------|-------------|
| staging | `<app>-staging` | `npm run deploy` |
| production | `<app>` | `npm run deploy -- --env production` |

The top level of `wrangler.jsonc` is for `npm run dev` only. A deploy with no `--env` goes to staging; production only
when you write `--env production`. So a change goes live like this:

```sh
npm run deploy                       # staging
# open https://<app>-staging.<your subdomain>.workers.dev and check the change
npm run deploy -- --env production   # production
```

Every run, for the env it deploys:

1. refuses to start when staging shares production's database id, database name, Worker name or routes (a route at
   the top level is inherited by both envs, so give each env its own), and when
   `wrangler.jsonc` has no env blocks: see [below](#an-app-created-before-staging). It also refuses an env whose `vars`
   set `PX_WEBHOOK_ALLOW_UNSIGNED` to `dev`, or, in an app that reads that setting, whose Worker has a secret of that
   name: the flag is for `npm run dev` only;
2. on the env's first deploy, creates its D1 database (or finds the one named there) and writes its id into that env's
   block of `wrangler.jsonc` only;
3. before it migrates a database that already existed, takes a restore point: a D1 Time Travel bookmark
   (`wrangler d1 time-travel info <database> --env <env> --json`), printed with the command that restores the database
   to it. If the bookmark cannot be read, it stops: nothing is migrated or deployed. A database this run just created
   has nothing to go back to, and the run says so;
4. applies only the new migrations (`wrangler d1 migrations apply DB --remote --env <env>`);
5. gives each secret the app makes for itself a random value when that env's Worker does not have it yet (staging and
   production never share a session secret), and keeps the ones it has;
6. runs `wrangler deploy --env <env>`.

Commit `wrangler.jsonc` after each env's first deploy: it names the env's database. Set any other secret per env with
`npx wrangler secret put <NAME> --env <env>`.

An app made with plain `tangebricks eject` has one environment: `wrangler d1 migrations apply` and `wrangler deploy`, as
[eject.md](eject.md) describes.

### Or deploy from GitHub Actions

The app ships `.github/workflows/deploy.yml`. A push to main deploys staging. Production deploys only when you run the
workflow by hand from the Actions tab (Run workflow, on main) and choose `production`. It installs with
`npm ci --ignore-scripts`, type-checks, builds and runs `npm test` without the Cloudflare secrets, then runs
`npm run deploy -- --ci --env <env>`: the same guard, hand-over check, restore point and migrations as above. The bookmark
is in the run's log.

The workflow never creates a database or edits `wrangler.jsonc`: it stops while the chosen env's `database_id` is still
`REPLACE_AT_DEPLOY`. So run `npm run deploy` (and `npm run deploy -- --env production`) once by hand first, and commit
`wrangler.jsonc`. Add two repository secrets: `CLOUDFLARE_API_TOKEN` (a scoped API token that can edit Workers scripts
and D1) and `CLOUDFLARE_ACCOUNT_ID`.

### Taking a newer Tangebricks release

The `@tangebricks/*` packages are pinned to exact versions. `npx @tangebricks/cli@latest upgrade` (or
`npm run upgrade` in a newer app) lists the newer releases with their notes and new migrations, and `--apply` takes
them: the pins, `project.json`, the new migrations and their entries in `src/index.ts`. Then deploy staging and
production as above, which applies the migrations remotely. See [Upgrading an app](upgrading-an-app.md).

### Going back

The code is yours: revert it in git and deploy that env again. The database keeps every migration that ran, so the code
you go back to runs on the newer schema: another reason to write migrations that only add.

When the data has to go back too, restore the env's database with the command the deploy printed:

```sh
npx wrangler d1 time-travel restore <database> --env <env> --bookmark=<bookmark>
```

To go back to another moment, find its bookmark first with
`npx wrangler d1 time-travel info <database> --env <env> --timestamp=<when>` (a Unix timestamp or an RFC 3339 time).

- A restore is destructive: it overwrites the database in place, and every write after that point is gone. It prints a
  bookmark of the state it replaced; restoring to that one undoes it.
- Pair it with a code revert: restored data with the newer code (or the reverse) can fail on a schema the code does not
  expect. Revert the code, deploy, then restore, or restore and deploy straight after.
- Time Travel keeps 7 days on Workers Free and 30 days on Workers Paid; a point older than that is gone.

Cloudflare's [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) page (read 2026-12-21) has the
details.

### An app created before staging

An app made with `npm create` before staging and production came in (its `wrangler.jsonc` has no `env` key) has one
environment, and
`npm run deploy` refuses it until it has env blocks. The upgrade by hand moves nothing: production keeps the Worker and
database the app has today, and staging gets new ones on its first deploy.

1. In `wrangler.jsonc`, add an `env` key after the top-level keys, with a `staging` and a `production` block. Each
   repeats every binding the top level has (`d1_databases`, `ai`, `assets`, `send_email`, `vars`, and any other):
   wrangler does not pass bindings down to an env.
   - `production`: `"name"` is the app's Worker name, and its `d1_databases` entry copies the top level's
     `database_name` and `database_id` (the database the app already uses).
   - `staging`: `"name"` is `<app>-staging`, and its `d1_databases` entry has `"database_name": "<app>-staging"` and
     `"database_id": "REPLACE_AT_DEPLOY"`.
2. Take the new deploy script and workflow from a fresh app (`npm create @tangebricks@latest scratch -- --no-install`):
   copy `scripts/deploy.mjs`, `scripts/deploy-env.mjs` and `.github/workflows/deploy.yml` over the old ones.
3. Run `npm run deploy` (it creates staging's database), check staging, then `npm run deploy -- --env production`.
   Commit `wrangler.jsonc`.

The upgrade command ([Upgrading an app](upgrading-an-app.md)) does not add the env blocks: it notices an app without
them, points here, and still upgrades the bricks.

## An app built in Studio or over MCP

Studio holds the app as a **blueprint**: its bricks, entities, settings and workflows. People edit it in Studio, and
agents edit it through Studio's MCP server ([MCP setup](mcp-setup.md)). Studio assembles the Worker from the blueprint
and deploys it through the Cloudflare REST API ([live-deploy.md](live-deploy.md)).

### 1. Every change is a revision

Each change to the blueprint makes a new revision. `revert_to_revision` reverts a project to an earlier revision by
applying the stored inverse operations.

### 2. Risky changes are proposals the owner accepts

An agent's change (`apply_ops`) is a **proposal** by default. It may apply a change directly only when the change is
safe for preview. These always need a proposal that an editor accepts in Studio, and a direct attempt answers
`PROPOSAL_REQUIRED`:

- a change to a money brick or a money setting;
- a destructive change (a removal, for example);
- a brick upgrade;
- any change to a project that has a live production deployment.

An API imported with `import_api` is always a proposal too. Nothing changes until a person accepts it.

### 3. Plan, approve, deploy to preview

- `deploy_plan` shows what would change: the diff, brick upgrades with their notes, migrations and settings. It changes
  nothing.
- `deploy_apply` deploys the plan. A deploy by an MCP token answers `APPROVAL_REQUIRED` and waits until a person
  approves it in Studio. The agent then retries with the approval.
- Secrets: a secret a brick generates is created by Studio on an approved preview deploy, and never shown. A required
  secret only a person has (an API key of another service) is added by the owner in Studio. An optional one never
  blocks.
- A major brick upgrade is refused (`UPGRADE_MAJOR_REQUIRES_ACK`) until it is acknowledged, and the owner approves it.
- When an app that is live already would run its timed jobs for the first time, the plan lists them with what each does. The
  deploy needs their ids in `confirmTimedJobs` (`TIMED_JOBS_CONFIRMATION_REQUIRED`), and the approval shows the list. A promotion
  and a rollback do the same.

### 4. Promote to production

Production is reached by promoting what runs on preview. An MCP token's promotion also needs a Studio approval, bound
to the environment, the revision and the plan, including each migration's SQL. Production never generates secrets: it
needs the owner to add them, or takes them from preview when promoted. The plan and the approval request name the ones
taken from preview. Over MCP, `deploy_apply` with `env: "production"` is this promotion; only while nothing is on preview
does it deploy the draft directly.

### 5. Roll back

A rollback puts an earlier deployment of the same environment back. By default it rolls back the code only, and the
database keeps every migration and every row. A data restore (D1 Time Travel) is opt-in, states how much data it would
lose, and needs the owner's confirmation. Over MCP, `deploy_plan` with `rollbackTo` reviews a rollback and `deploy_apply`
with `rollbackTo` runs it, with the owner's approval. See [live-deploy.md](live-deploy.md#rollback-code-by-default-data-on-request).

### What a full run looks like

The [real-model benchmark](benchmark.md#what-one-run-does) drives this whole path with a real agent: the owner issues
an MCP token with the `read`, `edit` and `deploy` scopes, the agent builds and deploys to preview, and a scripted owner
reviews proposals and approves preview deploys in Studio.

Sources: [live-deploy.md](live-deploy.md), [eject.md](eject.md), [benchmark.md](benchmark.md#what-one-run-does), the
MCP tool descriptions in `packages/mcp-server/src/tools.ts`, and the template README that `npm create` writes into each
app.
