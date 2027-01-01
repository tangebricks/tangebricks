# Quick start: a new app with `npm create @tangebricks`

You need Node.js 22.12 or later (what wrangler needs) and a Cloudflare account. Nothing from this repository is needed.

```sh
npm create @tangebricks@latest my-app
cd my-app
npm run dev
```

`npm create` writes the app into `my-app/`, installs its packages with `npm install`, and prints the next steps. The
folder must not exist yet, or must be empty. Its name becomes the Worker's name and the D1 database's name, lowercased,
with anything but letters, digits and dashes turned into dashes (the name it uses is shown when it differs).

npm 11 may warn during the install that `esbuild` and `workerd` have install scripts not covered by `allowScripts`
(or that their install scripts were skipped). The warning is safe to ignore: both get their program from a
platform-specific package that npm installs as an optional dependency, and their install script only checks that it is
there (and fetches it if it is missing, which happens only when optional dependencies are turned off). To approve them anyway, run `npm approve-scripts esbuild workerd` in the app's folder (it records them under
`allowScripts` in `package.json`), then `npm rebuild esbuild workerd`.

The app pins the exact `@tangebricks/*` versions it was made with.

## What you get

The default app is `reference-ai-saas`: an AI SaaS on credits, with sign-in, workspaces, an LLM gateway billed in
credits, plans, usage metering, API keys and an audit trail, plus a landing page. Pick another with `--preset` (after `--`, so npm
passes it on):

```sh
npm create @tangebricks@latest my-app -- --preset b2b-workspace-app
```

| Preset | What it is |
|---|---|
| `reference-ai-saas` (default) | AI SaaS on credits: sign-in, workspaces, LLM gateway billed in credits, plans, usage metering, API keys, audit trail |
| `b2b-workspace-app` | B2B workspace app: sign-in, workspaces, roles, API keys, audit trail, feature flags, in-app notifications, outbound webhooks |

`reference-ai-saas` also has one sample table, `sample_usage_entries` (a title and a status), and a sample workflow,
`usage_entry_flow`, that writes a row to it. They show how a table and a workflow fit together. The
workflow, in `src/workflows.json`, is a record: nothing in an app made this way runs it. The table is only an example:
the real credit ledger and usage meters belong to the `credit-wallet` and `metered-usage` bricks. Keep them, or replace them with your own tables
(see [Add a table](#add-a-table)).

### Agents can use it from day one

Both presets include API keys (`public-api-keys`) and the audit trail (`audit-trail`), so the app serves its own MCP
server at `/mcp`. A signed-in workspace owner or admin mints a key with `POST /api/api-keys`
(`{"name": "my agent", "scopes": ["*"]}`, or `["read"]` for a read-only key). An agent then connects to
`http://localhost:8787/mcp` (or your deployed address) with `Authorization: Bearer sk_live_...`. Each MCP tool is one of
the app's routes, called with the key, so the key's workspace and scopes apply. Every tool call is written to the audit
log as an `mcp.tool_call` row whose actor is `apikey:<key id>`. Read the key's own rows back with
`GET /api/audit/events?actor=self` and the same key, or with `APP_API_KEY=sk_live_... pnpm app:audit <app address>`
from this repository.

To turn agent access off in an app you already created, delete the `app.all("/mcp", ...)` line in `src/index.ts`. To
drop API keys entirely, also delete the `public-api-keys` import, its `app.use(..., apiKeyIdentity)` lines and its
`createApiKeyRoutes()` block, and remove `@tangebricks/public-api-keys` from `package.json` (the `key_api_keys` table
stays in the database until you drop it with a migration of your own). To start without them instead, copy the preset's blueprint from this repository
(`presets/<preset>.blueprint.json`), take `public-api-keys` (and, if you want, `audit-trail`) out of its `bricks`, and
run `pnpm tangebricks eject <your blueprint> --out <dir>` (see [eject.md](eject.md)). `/mcp` is only mounted when both
bricks are there.

With a terminal, `npm create` asks for the folder and the preset when you leave them out. With no terminal, or with
`--yes`, it uses the defaults (and a folder must be named). `--no-install` writes the files and skips `npm install`.
Like `--preset`, both go after `--`, or npm keeps them for itself:

```sh
npm create @tangebricks@latest my-app -- --preset b2b-workspace-app --yes --no-install
```

The app is an ordinary Cloudflare Workers project: `src/` (a Hono app), `migrations/` (D1), `public/` (the landing page, in `reference-ai-saas`),
`wrangler.jsonc`, and a `package.json` that depends on the published `@tangebricks/*` packages at exact versions. It is
what [`tangebricks eject`](eject.md) writes for the preset, with `npm run dev` and `npm run deploy` added; the app's own
`README.md` covers the rest (upgrades, settings, the GitHub Actions deploy workflow).

## Run it locally

```sh
npm run dev
```

This applies the migrations to a local D1 database, then starts `wrangler dev --local` on <http://localhost:8787>.
`http://localhost:8787/readyz` answers 200 once every migration has run.

`npm run dev` needs no Cloudflare login: it runs with remote bindings off. The one thing that needs `npx wrangler login`
in dev is Workers AI, which has no local version: in `reference-ai-saas` the LLM gateway's calls fail under
`npm run dev`. To try them, log in and run `npx wrangler dev` instead; the AI calls then run on your account and are
billed to it.

Locally, nothing is emailed: the app prints each sign-in code in the terminal running `npm run dev`
(`Sign-in code for you@example.com: 123456`), and core-auth's own sign-in limits are raised for local use (Better
Auth's short burst limits still apply). See
[Where is my sign-in code?](troubleshooting.md#where-is-my-sign-in-code). On Windows, if a new `npm run dev` starts on
port 8788 instead of 8787, an old one is still running: see
[`npm run dev` starts on 8788](troubleshooting.md#npm-run-dev-starts-on-8788-with-old-settings).

`.dev.vars` holds the local secrets. `npm create` gave each secret the app makes for itself (the session secret,
`BETTER_AUTH_SECRET`) a random value. `.gitignore` lists `.dev.vars`: never commit it. `.dev.vars.example` lists every
setting the app reads.

`reference-ai-saas` has a page at <http://localhost:8787>: sign in with any email address, and it lets you create a workspace,
ask the AI (see above for what that needs locally) and create a one-day API key with a `curl` command to try it.
The page is yours to change: the files are in `public/`, and `public/workspace.js` is what a signed-in person sees.

## Add a table

`npm run add-entity notes title:text! done:boolean` adds a table named `notes` to the app: its declaration in
`src/entities.json`, its migration, the migration's entry in the readiness check, its routes in `openapi.json` and its
privacy rule. Its routes (`/api/notes`) and its MCP tools come with it, bound to the caller's workspace like every
other table. Run `npm run dev` again to apply the migration locally, and `npm run deploy` to apply it to your database.
See [Add a table](add-a-table.md) for the field types and the same steps by hand. To call the new routes from a page or
a script, use the app's [typed client](typed-client.md).

To give people pages to sign up, sign in and manage their account, run `npx @tangebricks/cli@latest account` in the app's
folder: [account screens](account-screens.md).

## Test it

`npm test` runs the app's tests in the Workers runtime, on a local D1 database with the migrations applied; no login is
needed. The app comes with one example test (`test/app.test.ts`) to copy. Its GitHub deploy workflow runs the tests
before it deploys; `npm run deploy` (below) does not, so run `npm test` first. See [Test your app](test-your-app.md).

## Deploy it

The app has two environments, each with its own Worker, D1 database and secrets: staging (`<app>-staging`) and
production (`<app>`). `npm run deploy` deploys staging; production needs `--env production` written out. So your first
deploy lands on staging:

```sh
npx wrangler login                   # once
npm run deploy                       # staging: <app>-staging
npm run deploy -- --env production   # production, once staging looks right
```

`npm run deploy` deploys to the Cloudflare account wrangler is logged in to (or the one `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` name). If your login reaches several Cloudflare accounts, set `CLOUDFLARE_ACCOUNT_ID` to the
one to deploy to: wrangler cannot ask which one while `npm run deploy` runs. The first time for an env it:

1. creates that env's D1 database named in `wrangler.jsonc` (or finds it, if the account already has one by that name)
   and writes its id into that env's block of `wrangler.jsonc`;
2. applies the migrations to it (`wrangler d1 migrations apply DB --remote --env <env>`);
3. gives each secret the app makes for itself a new random value on that env's Worker (never the one in `.dev.vars`);
4. runs `wrangler deploy --env <env>` and prints the `workers.dev` address.

Run it again to deploy changes: it reuses the database, takes a restore point first (a D1 Time Travel bookmark, printed
with the command that restores it), applies only new migrations and keeps the secrets. Commit `wrangler.jsonc` after
each env's first deploy, since it now names the database. Any other secret is yours to set per env with
`npx wrangler secret put <NAME> --env <env>`; the printed next steps name the ones an app needs. How a change goes
from staging to production, and how to go back, is in [How changes go live](how-changes-go-live.md#an-app-made-with-npm-create-or-ejected).

After the first deploy, open `<your workers.dev address>/readyz` and read its `email` field. A new app has no email
provider, so it says `"provider": "outbox"` with a warning: sign-in codes and links are stored in the app's database
and delivered to nobody, and nobody can sign in by emailed code. Set up a provider (Cloudflare Email Sending needs no
API key) as [Email](email.md) explains, deploy again, and check that `email` says `"delivered": true`.

Real apps with sign-up belong on Workers Paid: password hashing takes more CPU per sign-up and sign-in than the free
plan's limit allows, and the passwordless sign-in the templates start with runs close to that limit. See
[Workers Free vs Paid](workers-free-vs-paid.md).

## The bricks in it

Each published brick has a reference page: what it does, its tier, routes, settings, secrets, and how it fared in
conformance and attack testing. Start at the [brick reference](bricks/README.md).

## Payments are in beta

The credit wallet and plans are in the app, and they work without a payment provider: purchases answer that payments
are not configured. Connecting a provider (the `PX_PAYMENT_*` settings in `.dev.vars.example`) is in beta and tested in
test mode only: see [Payments (beta)](payments-beta.md).

## How it is checked

`pnpm create:check` (CI's `create` job) publishes every package to a local registry and, outside the repository with no
terminal, runs each `npm create` line of this page as written (only the folder differs). It fails on any line in the
command blocks here that it neither runs nor accounts for, and on any command in [start.txt](start.txt) (the same steps
for an AI coding agent) that this page does not have. It checks that each app installs from that registry, takes a
table from `npm run add-entity` (and refuses the same name a second time, changing nothing), type-checks, builds, and
answers `/readyz` under `npm run dev`; the `--no-install` line must write the app and install
nothing. `npx wrangler login` and `npm run deploy` need an account and a person, so they are not run there; instead each app's
`npx wrangler deploy --dry-run --env staging` and `--env production` must list every binding the top level declares. On that same local app it
then checks agent access: a user signs in by emailed code, creates a workspace and mints an API key; the added table
refuses a request with no credential; an outside agent with only the key creates a row of the added table through
`/mcp`; the row is listed over REST with the key
(`GET /api/<entity>`); and the key's own audit (`GET /api/audit/events?actor=self`) has the `mcp.tool_call` row of
that create. `scripts/create-live.ts`
runs the same app's `npm run deploy` on a test account, staging then production, each twice (the second prints a
restore point), and tears it down.

## Next

- [How changes go live](how-changes-go-live.md): edit, run, migrate and redeploy, for an app made here and for one built
  in Studio.
- [Upgrading an app](upgrading-an-app.md): `npm run upgrade` takes newer Tangebricks releases.
- [MCP setup for Claude Code and Cursor](mcp-setup.md): point an agent at your app's `/mcp`, or at Studio's.
- [Troubleshooting](troubleshooting.md): what an error means and what to do about it.
- [Email](email.md): sign-in mail that reaches real inboxes (Cloudflare Email Sending or ZeptoMail).
- [Workers Free vs Paid](workers-free-vs-paid.md): what the app uses on Cloudflare and which limits matter.
- [Payments (beta)](payments-beta.md): what works without a provider, and test mode.
- [Eject](eject.md) and the [brick reference](bricks/README.md).
