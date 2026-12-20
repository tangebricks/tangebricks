# @tangebricks/create

Starts a new Tangebricks app: a Cloudflare Workers project you own, depending on the published `@tangebricks/*`
packages.

```sh
npm create @tangebricks@latest my-app
cd my-app
npm run dev        # local, no login: migrations on a local D1, then wrangler dev --local
npx wrangler login # once
npm run deploy     # staging (<app>-staging): its own D1 database and secrets, a restore point, migrations, deploy
npm run deploy -- --env production   # production (<app>), only when you name it
```

Options (after `--` when run through `npm create`):

- `--preset <name>`: the app to start from. `reference-ai-saas` (the default: an AI SaaS on credits) or
  `b2b-workspace-app`.
- `--yes`: ask nothing, use the defaults. With no terminal the defaults are used too.
- `--no-install`: write the files only; run `npm install` yourself.
- `--help`: the usage.

Both presets include API keys and the audit trail, so the app serves its own MCP server at `/mcp`: an agent connects with
`Authorization: Bearer sk_live_...` (a key a workspace owner or admin mints with `POST /api/api-keys`), and each tool
call it makes is an `mcp.tool_call` row in the audit log, actor `apikey:<key id>`. The quick start in the Tangebricks
repository (`docs/quick-start.md`) says how to turn this off.

Every app comes with tests (`npm test`: an example test in `test/`, run in the Workers runtime on a local D1 with no
login), and its deploy workflow runs them before it deploys.

Disk: the app's `npm install` writes about 430 MB of `node_modules` (`reference-ai-saas`, measured 2026-12-20). About
190 MB of that is the test runner (vitest and `@cloudflare/vitest-plugin`, which brings its own copy of `workerd`).

The folder must not exist or must be empty. Its name becomes the Worker's and the database's name (lowercased, with
anything but letters, digits and dashes turned into dashes).

Each template is the output of `tangebricks eject <preset>` from the Tangebricks repository, baked into this package when
it is built, with `npm run dev` and `npm run deploy` wired in. The package has no dependencies. Apache-2.0: see
`LICENSE` and `NOTICE`.
