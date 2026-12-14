# Changelog

`@tangebricks/create` stays at 0.0.0 until the first release. Notable changes are listed here.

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
