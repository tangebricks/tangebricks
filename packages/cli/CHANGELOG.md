# Changelog

`@tangebricks/cli` stays at 0.0.0. Notable changes are listed here.

## Story 4.30 — staging and production for created apps

- New `withEnvironments`, `withStagedDeploy` and `stagedDeployWorkflow` (`src/app-environments.ts`), used by
  `npm create`'s template build: the env blocks of a created app's `wrangler.jsonc` (a key the module does not know
  fails the build), the AGENTS.md lines for a staged deploy, and the workflow that deploys staging on push and
  production by hand. Plain `tangebricks eject` output does not change.

## Story 4.28 — request IDs

- The ejected app's example test checks that `/readyz` answers with an `x-request-id`.
- The generated AGENTS.md says, under "When something fails", that every response carries `x-request-id` to look up in
  Workers Logs, and that secrets, tokens, codes, emails and bodies are never logged.

## Story 4.18 — add a table with one command

- A registry-mode eject of an app with entity routes writes `scripts/add-entity.mjs` (its code, `src/add-entity.ts` as
  JavaScript, in `scripts/add-entity.lib.mjs`) and `npm run add-entity <name> [field:type ...]`. It checks everything
  first, then writes the table's declaration, migration (registered in `MIGRATIONS` with its sha256), OpenAPI
  description and privacy rule; a refusal changes no file. A `--vendor` eject has no such command (its SDK is source).
- The package now depends on `@tangebricks/sdk` (the entity rules the command uses).

## Story 4.2 — built tarball

- The packed tarball carries `dist/` (JavaScript and `.d.ts`, built by `pnpm pack`'s `prepack`) and its `exports`
  point there (`publishConfig`); `src/` still ships alongside. In this repository the package keeps resolving its
  TypeScript sources.
- The tarball carries the README, this changelog, `LICENSE` and `NOTICE`; the package is Apache-2.0.
- `projectx --help` (also `-h` and `help`) prints the usage and exits 0. The installed `bin` runs through a
  `node_modules/.bin` link.
