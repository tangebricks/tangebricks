# Changelog

`@tangebricks/create` has the version of the tangebricks release it came with. Changes are listed here by story, the newest first; the
[changelog of the releases](https://github.com/tangebricks/tangebricks/blob/main/CHANGELOG.md) says what each release brought.

## Story 14.2 — no unsigned webhooks on staging or production

- `npm run deploy` refuses an env whose `vars` set `PX_WEBHOOK_ALLOW_UNSIGNED` to `dev`, before any wrangler call. In an app
  that reads that setting it also refuses a Worker with a secret of that name, before the migrations. `npm run dev` keeps
  the flag (`.dev.vars`). Apps already created keep their script.

## Story 4.31 — an upgrade command

- A created app has `npm run upgrade` (`npx --yes @tangebricks/cli@latest upgrade`): a dry run of the newer
  `@tangebricks/*` releases; `npm run upgrade -- --apply` takes them. AGENTS.md names it, and the README's Upgrades
  paragraph names the command. Apps created before can run `npx @tangebricks/cli@latest upgrade` themselves.

## Story 4.30 — staging and production, with a restore point

- A created app has two environments in `wrangler.jsonc`: `env.staging` (Worker and D1 database `<app>-staging`) and
  `env.production` (`<app>`, the Worker and database a single-environment app deployed to). Each repeats every binding,
  with its own database and its own generated secrets; the top level stays for `npm run dev`.
- `npm run deploy` deploys staging; production only with `npm run deploy -- --env production`. Every wrangler call names
  the env. An unknown env, or a `wrangler.jsonc` with no env blocks, is refused before any wrangler call, and so is a
  staging that shares production's database id, database name or Worker name.
- Before it migrates a database that already existed, the deploy checks that no hand-over is due, takes a D1 Time Travel
  bookmark and prints it with the restore command; if the bookmark cannot be read, nothing is migrated or deployed.
- The deploy workflow deploys staging on a push to main and production only from a manual run that chooses it
  (`npm run deploy -- --ci --env <env>`: it never creates a database or edits `wrangler.jsonc`).
- App names are cut to 55 characters, so `<app>-staging` stays a valid Worker name. Apps created before this keep one
  environment: docs/how-changes-go-live.md has the upgrade steps.

## Story 4.20 — a clearer sample table

- `reference-ai-saas`'s sample table is now `sample_usage_entries`, so it no longer reads like the
  credit wallet's real ledger. Its sample workflow, `credit_grant_flow`, writes to it as before; its routes and MCP tools
  are renamed with it (`/api/sample_usage_entries`, `create_sample_usage_entries`, ...). Apps already created keep
  their table.

## Story 4.18 — add a table with one command

- Every template has `npm run add-entity <name> [field:type ...]` (from eject): one command adds a table's declaration,
  migration, readiness entry, OpenAPI description and privacy rule. See docs/add-a-table.md.

## Story 1.34 — agent access in every template

- `b2b-workspace-app` now includes `public-api-keys`, so both templates ship API keys and the audit trail and serve
  their own MCP server at `/mcp`: an agent with an API key calls the app's routes as tools, and each call is an
  `mcp.tool_call` audit row. The template build refuses an offered preset without `public-api-keys` and `audit-trail`.

## Story 4.4 — npm create @tangebricks

- `npm create @tangebricks@latest <dir>` writes a new app from a preset (default `reference-ai-saas`, the AI-credits
  SaaS; also `b2b-workspace-app`), names its Worker and D1 database after the folder, generates `.dev.vars`, runs
  `npm install` and prints the next steps. Flags: `--preset <name>`, `--yes`, `--no-install`, `--help`.
- The templates are `projectx eject`'s registry-mode output, baked at build time: the app depends on the published
  `@tangebricks/*` packages. `npm run dev` applies the local migrations first; `npm run deploy` creates the database
  once, applies the migrations remotely, sets the generated secrets and deploys, and is safe to run again.
